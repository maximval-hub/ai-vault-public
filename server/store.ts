// Vault storage on GitHub. Every change is ONE commit on top of the head it was
// computed from; the branch update is never forced, so two AIs cannot overwrite each other.
export type Snapshot = { head: string; files: Map<string, string> }; // path -> blob sha
/** content null = remove; `sha` puts an existing blob at the path, so its bytes stay untouched. */
export type Change = { path: string; content: string | null } | { path: string; sha: string };
export class Conflict extends Error {}
/** GitHub did not do it. `retryable` tells the caller whether repeating can help. */
export class StoreError extends Error {
  constructor(code: string, readonly retryable: boolean, readonly retryAfterSeconds?: number) { super(code); }
}
export interface Store {
  snapshot(): Promise<Snapshot>;
  read(sha: string): Promise<string>;
  commit(head: string, changes: Change[], message: string): Promise<void>;
}

const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

export class GitHubStore implements Store {
  private cache = new Map<string, string>();
  private last?: { etag: string; tree: string; snapshot: Snapshot };
  constructor(private repo: string, private token: string, private branch = "main", private fetcher: typeof fetch = fetch,
    private retryDelay = 500) {}

  private async once(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetcher(`https://api.github.com/repos/${this.repo}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28", "user-agent": "ai-vault-connector", ...headers },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) { throw new StoreError((e as Error)?.name === "TimeoutError" ? "GITHUB_TIMEOUT" : "GITHUB_UNREACHABLE", true, 5); }
    if (res.ok || res.status === 304) return res;
    if (res.status === 422 && method === "PATCH") throw new Conflict("head moved");
    const after = Number(res.headers.get("retry-after")), reset = Number(res.headers.get("x-ratelimit-reset"));
    const empty = res.headers.get("x-ratelimit-remaining") === "0";
    if (res.status === 429 || (res.status === 403 && (after || empty)))
      throw new StoreError("GITHUB_RATE_LIMIT", true, after || (empty && reset ? Math.max(1, Math.ceil(reset - Date.now() / 1000)) : 60));
    if (res.status >= 500) throw new StoreError("GITHUB_UNAVAILABLE", true, 5);
    throw new StoreError(res.status === 401 || res.status === 403 ? "GITHUB_ACCESS_DENIED" : `GITHUB_${res.status}`, false);
  }

  /** Short GitHub hiccups are repeated here. The branch update is not: Vault.change re-checks first. */
  private async request(method: string, path: string, body?: unknown, headers?: Record<string, string>) {
    for (let i = 0; ; i++) {
      try { return await this.once(method, path, body, headers); }
      catch (e) {
        if (method === "PATCH" || i === 2 || !(e instanceof StoreError) || !e.retryable || e.message === "GITHUB_RATE_LIMIT") throw e;
        await pause(this.retryDelay * 2 ** i);
      }
    }
  }
  private async api(method: string, path: string, body?: unknown): Promise<any> { return (await this.request(method, path, body)).json(); }

  async snapshot(): Promise<Snapshot> {
    // An unchanged head answers 304, which does not count against GitHub's hourly limit.
    const res = await this.request("GET", `/git/ref/heads/${this.branch}`, undefined, this.last?.etag ? { "if-none-match": this.last.etag } : {});
    if (res.status === 304) return this.last!.snapshot;
    const ref: any = await res.json(), head: string = ref.object.sha, etag = res.headers.get("etag") ?? "";
    if (this.last?.snapshot.head === head) { this.last = { ...this.last, etag }; return this.last.snapshot; }
    const commit = await this.api("GET", `/git/commits/${head}`);
    const tree = await this.api("GET", `/git/trees/${commit.tree.sha}?recursive=1`);
    if (tree.truncated) throw new StoreError("VAULT_TOO_LARGE", false);
    const snapshot = { head, files: new Map<string, string>(tree.tree.filter((e: any) => e.type === "blob").map((e: any) => [e.path, e.sha])) };
    this.last = { etag, tree: commit.tree.sha, snapshot };
    return snapshot;
  }

  async read(sha: string): Promise<string> {
    const hit = this.cache.get(sha);
    if (hit !== undefined) return hit;
    const blob = await this.api("GET", `/git/blobs/${sha}`);
    const content = Buffer.from(blob.content, "base64").toString("utf8");
    if (this.cache.size >= 5000) this.cache.clear();
    this.cache.set(sha, content);
    return content;
  }

  async commit(head: string, changes: Change[], message: string): Promise<void> {
    const base = this.last?.snapshot.head === head ? this.last.tree : (await this.api("GET", `/git/commits/${head}`)).tree.sha;
    const tree = await this.api("POST", "/git/trees", { base_tree: base,
      tree: changes.map(c => ({ path: c.path, mode: "100644", type: "blob",
        ...("sha" in c ? { sha: c.sha } : c.content === null ? { sha: null } : { content: c.content }) })) });
    const commit = await this.api("POST", "/git/commits", { message, tree: tree.sha, parents: [head] });
    await this.api("PATCH", `/git/refs/heads/${this.branch}`, { sha: commit.sha, force: false });
  }
}
