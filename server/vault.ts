import { createHash } from "node:crypto";
import { Conflict, StoreError, type Change, type Snapshot, type Store } from "./store";

/** `extra` is returned to the AI next to the code: which field, which options, what to ask. */
export class VaultError extends Error {
  constructor(code: string, readonly extra: Record<string, unknown> = {}) { super(code); }
}
const fail = (code: string, extra?: Record<string, unknown>): never => { throw new VaultError(code, extra); };
export const MAX_NOTE = 100_000;
const WRITABLE = ["inbox/", "projects/", "people/", "memory/", "topics/"];
/** Handoff, log and topics have their own tools, so notes are never moved into or out of them. */
const MOVABLE = ["inbox/", "projects/", "people/", "memory/"];
/** Root files the owner edits by hand. Compared without case: on a Mac readme.md is README.md. */
const PROTECTED = ["README.md", "START-HERE.md"].map(p => p.toLowerCase());
const STATES = ["open", "in-progress", "done"] as const;

export function safePath(p: unknown): string {
  if (typeof p !== "string" || p.length > 200 || !p.endsWith(".md")) return fail("INVALID_PATH");
  if (p.split("/").some(s => !s || s.startsWith(".") || /[\\\0-\x1f]/.test(s))) return fail("INVALID_PATH");
  return p;
}
/** A note path inside `folders` or directly in the root, except the protected root files. */
function notePath(value: unknown, folders: string[], message?: string): string {
  const p = safePath(value);
  if (PROTECTED.includes(p.normalize("NFKC").toLowerCase())) return fail("PROTECTED_PATH", { path: p });
  if (p.includes("/") && !folders.some(d => p.startsWith(d))) return fail("FOLDER_NOT_WRITABLE", { path: p, ...(message ? { message } : {}) });
  return p;
}
export function agentName(a: unknown): string {
  return typeof a === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(a) ? a : fail("INVALID_AGENT");
}
function str(v: unknown, max: number, code: string): string {
  if (typeof v !== "string" || !v.trim() || v.length > max) return fail(code);
  // Cheap guard against the obvious secrets. It is not a full scanner.
  if (/-----BEGIN [A-Z ]*PRIVATE KEY|\b(ghp|github_pat|sk|rnd)[_-][A-Za-z0-9_-]{20,}|\b(?:\d[ -]?){15,18}\d\b/.test(v)) return fail("LOOKS_LIKE_SECRET");
  return v;
}
const line = (v: unknown, max: number, code: string) => { const s = str(v, max, code); return /[\r\n]/.test(s) ? fail(code) : s.trim(); };
const slug = (s: string) => s.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "task";

const key = (s: string) => s.normalize("NFKC").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, "");
const words = (s: string) => s.normalize("NFKC").toLowerCase().replace(/ё/g, "е").match(/[\p{L}\p{N}]+/gu) ?? [];
/** Same word, allowing for different endings (компания / компании). */
const alike = (a: string, b: string) => {
  if (a === b) return true;
  const n = Math.max(4, Math.min(a.length, b.length) - 2);
  return a.length >= 4 && b.length >= 4 && a.slice(0, n) === b.slice(0, n);
};
export type Topic = { topic: string; name: string; aliases: string[]; about: string };
type Plan<T> = { changes: Change[]; result: T };
const LOG = /^log\/\d{4}-\d{2}-\d{2}\//, TASK = /^handoff\/(open|in-progress|done)\//;
/** An identical call without a requestId within this time is taken for a retry. */
const RETRY_WINDOW = 15 * 60_000;

export class Vault {
  constructor(private store: Store, private now: () => Date = () => new Date()) {}

  private queue: Promise<unknown> = Promise.resolve();

  /** Recompute the change on a fresh head if someone else committed first, or if GitHub
   *  failed midway: the plan then sees whether the first attempt was saved after all. */
  private async change<T>(message: string, plan: (s: Snapshot) => Promise<Plan<T>>): Promise<T> {
    const run = async () => {
      for (let i = 0; ; i++) {
        const s = await this.store.snapshot(), { changes, result } = await plan(s);
        if (!changes.length) return result;
        try { await this.store.commit(s.head, changes, message); return result; }
        catch (e) {
          const again = e instanceof Conflict || (e instanceof StoreError && e.retryable && e.message !== "GITHUB_RATE_LIMIT");
          if (!again) throw e;
          if (i === 3) { if (e instanceof Conflict) return fail("BUSY_TRY_AGAIN"); throw e; }
        }
      }
    };
    // One write at a time: assistants wait for each other instead of colliding.
    const mine = this.queue.then(run, run);
    this.queue = mine.catch(() => {});
    return mine;
  }

  /** Read several notes at once, but not so many that GitHub objects. */
  private async texts(s: Snapshot, paths: string[]) {
    const out: string[] = new Array(paths.length); let next = 0;
    await Promise.all(Array.from({ length: Math.min(8, paths.length) }, async () => {
      while (next < paths.length) { const i = next++; out[i] = await this.store.read(s.files.get(paths[i])!); }
    }));
    return paths.map((path, i) => ({ path, text: out[i] }));
  }

  async list(prefix = "") {
    const s = await this.store.snapshot();
    return [...s.files.keys()].filter(p => p.endsWith(".md") && !p.startsWith(".") && p.startsWith(prefix)).sort();
  }

  async read(path: unknown) {
    const p = safePath(path), s = await this.store.snapshot(), sha = s.files.get(p) ?? fail("NOT_FOUND");
    return { path: p, version: sha, content: await this.store.read(sha) };
  }

  /** Every word must occur, in any order, in the full text or the file name. */
  async search(query: unknown) {
    const norm = (t: string) => t.toLowerCase().replace(/ё/g, "е");
    const raw = norm(line(query, 200, "INVALID_QUERY")), wanted = raw.split(/\s+/).filter(Boolean), s = await this.store.snapshot();
    const paths = [...s.files.keys()].filter(p => p.endsWith(".md") && !p.startsWith(".")).sort().reverse();
    const hits: { path: string; snippet: string; exact: boolean }[] = [];
    for (const { path, text } of await this.texts(s, paths)) {
      const body = norm(text), all = `${norm(path)}\n${body}`;
      if (!wanted.every(w => all.includes(w))) continue;
      const exact = all.includes(raw), i = Math.max(0, body.indexOf(exact ? raw : wanted[0]));
      hits.push({ path, snippet: text.slice(Math.max(0, i - 80), i + 160), exact });
    }
    return hits.sort((a, b) => Number(b.exact) - Number(a.exact)).slice(0, 20);
  }

  private async topicsIn(s: Snapshot): Promise<Topic[]> {
    const paths = [...s.files.keys()].filter(p => /^topics\/[^/]+\.md$/.test(p)).sort();
    return (await this.texts(s, paths)).map(({ path, text }) => {
      const topic = path.slice(7, -3);
      const meta = (k: string) => text.match(new RegExp(`^${k}: (.*)$`, "m"))?.[1]?.trim() ?? "";
      const about = text.replace(/^---\n[\s\S]*?\n---\n/, "").split("\n").find(l => l.trim() && !l.startsWith("#")) ?? "";
      return { topic, name: meta("name") || topic, aliases: meta("aliases").split(",").map(a => a.trim()).filter(Boolean), about: about.slice(0, 200) };
    });
  }

  private match(topics: Topic[], wanted: string[]) {
    const keys = new Set(wanted.map(key).filter(Boolean));
    return topics.find(t => [t.topic, t.name, ...t.aliases].some(n => keys.has(key(n))));
  }

  private similar(topics: Topic[], wanted: string) {
    const query = words(wanted).filter(w => w.length > 2);
    return topics.map(t => {
      const names = words([t.topic, t.name, ...t.aliases].join(" ")), about = words(t.about);
      const score = query.reduce((n, w) => n + (names.some(x => alike(x, w)) ? 3 : about.some(x => alike(x, w)) ? 1 : 0), 0);
      return { topic: t.topic, name: t.name, about: t.about, score };
    }).filter(t => t.score).sort((a, b) => b.score - a.score).slice(0, 3).map(({ score, ...t }) => t);
  }

  /** Never guesses: anything but an exact name or alias goes back with options and a question. */
  private async resolve(s: Snapshot, topic: unknown): Promise<Topic> {
    const name = line(topic, 120, "TOPIC_REQUIRED"), topics = await this.topicsIn(s), exact = this.match(topics, [name]);
    return exact ?? fail("UNKNOWN_TOPIC", this.options(topics, name));
  }

  private options(topics: Topic[], wanted: string) {
    const suggestions = this.similar(topics, wanted), names = suggestions.map(t => `«${t.name}»`).join(", ");
    return { suggestions, askOwner: names ? `К какой теме отнести «${wanted}»: ${names} или создать новую?` : `Для «${wanted}» темы нет. Создать новую?` };
  }

  /** Without a query: all topics. With one: the exact topic, or the closest ones and a question for the owner. */
  async topics(query?: unknown) {
    const topics = await this.topicsIn(await this.store.snapshot());
    if (query === undefined || query === "") return topics;
    const wanted = line(query, 120, "INVALID_QUERY"), exact = this.match(topics, [wanted]);
    return exact ? { exact } : { exact: null, ...this.options(topics, wanted) };
  }

  async createTopic(agent: unknown, name: unknown, aliases: unknown, summary: unknown) {
    const who = agentName(agent), title = line(name, 80, "INVALID_NAME"), about = str(summary, 2000, "INVALID_SUMMARY");
    const list = aliases === undefined || aliases === "" ? [] : line(aliases, 300, "INVALID_ALIASES").split(",").map(a => a.trim()).filter(Boolean);
    const topic = slug(title);
    return this.change(`${who}: topic ${topic}`, async s => {
      const existing = this.match(await this.topicsIn(s), [title, topic, ...list]);
      if (existing) return fail("TOPIC_EXISTS", { topic: existing.topic });
      const content = `---\nname: ${title}\naliases: ${list.join(", ")}\n---\n\n# ${title}\n\n${about}\n`;
      return { changes: [{ path: `topics/${topic}.md`, content }], result: { topic } };
    });
  }

  /** Everything already known on one topic: read before starting work. */
  async context(topic: unknown) {
    const s = await this.store.snapshot(), t = await this.resolve(s, topic);
    const tag = `topic: "[[${t.topic}]]"`;
    const tagged = async (re: RegExp, limit: number) => {
      const paths = [...s.files.keys()].filter(p => re.test(p)).sort().reverse(), out: { path: string; content: string }[] = [];
      for (let i = 0; i < paths.length && out.length < limit; i += 40)
        for (const { path, text } of await this.texts(s, paths.slice(i, i + 40)))
          if (text.includes(tag) && out.length < limit) out.push({ path, content: text.slice(0, 2000) });
      return out;
    };
    return { ...t, note: (await this.store.read(s.files.get(`topics/${t.topic}.md`)!)).slice(0, 20_000),
      actions: await tagged(/^log\/\d{4}-\d{2}-\d{2}\//, 20),
      tasks: await tagged(/^handoff\/(open|in-progress)\//, 20),
      finishedTasks: await tagged(/^handoff\/done\//, 10) };
  }

  /** New notes need no version; overwriting needs the version returned by read. */
  async write(agent: unknown, path: unknown, content: unknown, version?: unknown) {
    const who = agentName(agent), p = notePath(path, WRITABLE), body = str(content, MAX_NOTE, "INVALID_CONTENT");
    return this.change(`${who}: write ${p}`, async s => {
      const current = s.files.get(p);
      if (current && await this.store.read(current) === body) return { changes: [], result: { path: p, repeated: true } };
      if (current && version !== current) return fail("VERSION_CONFLICT", { path: p });
      if (!current && version !== undefined) return fail("NOT_FOUND");
      if (!current && p.startsWith("topics/")) return fail("USE_VAULT_CREATE_TOPIC");
      return { changes: [{ path: p, content: body }], result: { path: p, repeated: false } };
    });
  }

  /** One commit removes the note from `from` and puts the same blob at `to`, so nobody sees two copies or none.
   *  A repeat needs no stored id: the source is gone and the destination holds exactly the version that was moved. */
  async move(agent: unknown, from: unknown, to: unknown, version: unknown, requestId?: unknown) {
    const who = agentName(agent), only = "Only notes in inbox/, projects/, people/, memory/ or the vault root can be moved, and only there.";
    const source = notePath(from, MOVABLE, only), target = notePath(to, MOVABLE, only);
    const wanted = typeof version === "string" && version ? version : fail("INVALID_VERSION");
    if (requestId !== undefined && requestId !== "") line(requestId, 100, "INVALID_REQUEST_ID");
    return this.change(`${who}: move ${source} to ${target}`, async s => {
      const current = s.files.get(source), taken = s.files.get(target), result = { from: source, to: target, version: wanted };
      if (!current) return taken === wanted ? { changes: [], result: { ...result, repeated: true } } : fail("NOT_FOUND", { path: source });
      if (current !== wanted) return fail("VERSION_CONFLICT", { path: source });
      if (taken) return fail("DESTINATION_EXISTS", { path: target });
      return { changes: [{ path: source, content: null }, { path: target, sha: current }], result: { ...result, repeated: false } };
    });
  }

  /** The id in a file name comes from the caller's requestId or, without one, from the content,
   *  so a repeated call finds the note its first attempt has saved. */
  private stamp(who: string, kind: string, requestId: unknown, content: string[]) {
    const explicit = requestId !== undefined && requestId !== "", own = explicit ? [line(requestId, 100, "INVALID_REQUEST_ID")] : content;
    const hash = createHash("sha256").update([who.toLowerCase(), kind, explicit ? "id" : "content", ...own].join("\0")).digest("hex").slice(0, 12);
    const iso = this.now().toISOString();
    return { iso, day: iso.slice(0, 10), id: `${iso.slice(11, 19).replace(/:/g, "")}-${hash}`, hash, explicit };
  }

  private saved(s: Snapshot, folder: RegExp, t: ReturnType<Vault["stamp"]>) {
    return [...s.files.keys()].find(p => {
      if (!folder.test(p) || !p.includes(`-${t.hash}-`)) return false;
      const m = p.match(/(\d{4}-\d{2}-\d{2})[-/](\d{2})(\d{2})(\d{2})-/);
      return t.explicit || (!!m && Date.parse(t.iso) - Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) < RETRY_WINDOW);
    });
  }

  async log(agent: unknown, topic: unknown, summary: unknown, requestId?: unknown) {
    const who = agentName(agent), text = str(summary, 4000, "INVALID_SUMMARY"), t = this.stamp(who, "log", requestId, [String(topic), text]);
    const path = `log/${t.day}/${t.id}-${slug(who)}.md`;
    return this.change(`${who}: log`, async s => {
      const about = await this.resolve(s, topic), before = this.saved(s, LOG, t);
      if (before) return { changes: [], result: { path: before, topic: about.topic, repeated: true } };
      const content = `---\ntopic: "[[${about.topic}]]"\n---\n\n# ${who} · ${t.iso}\n\n${text}\n`;
      return { changes: [{ path, content }], result: { path, topic: about.topic, repeated: false } };
    });
  }

  async recentLog(limit = 10) {
    const s = await this.store.snapshot();
    const paths = [...s.files.keys()].filter(p => LOG.test(p)).sort().reverse().slice(0, limit);
    return (await this.texts(s, paths)).map(n => n.text.slice(0, 1000));
  }

  async createTask(agent: unknown, to: unknown, topic: unknown, title: unknown, details: unknown, requestId?: unknown) {
    const who = agentName(agent), target = to === undefined ? "any" : agentName(to);
    const name = line(title, 120, "INVALID_TITLE"), body = str(details, 20_000, "INVALID_DETAILS");
    const t = this.stamp(who, "task", requestId, [target, String(topic), name, body]);
    const file = `${t.day}-${t.id}-${slug(name)}.md`;
    return this.change(`${who}: task for ${target}`, async s => {
      const about = await this.resolve(s, topic), before = this.saved(s, TASK, t);
      if (before) return { changes: [], result: { task: before.split("/").pop()!, topic: about.topic, repeated: true } };
      const content = `---\nfrom: ${who}\nto: ${target}\ntopic: "[[${about.topic}]]"\ncreated: ${t.iso}\n---\n\n# ${name}\n\n${body}\n`;
      return { changes: [{ path: `handoff/open/${file}`, content }], result: { task: file, topic: about.topic, repeated: false } };
    });
  }

  async listTasks(state: unknown = "open", forAgent?: unknown) {
    if (!STATES.includes(state as any)) return fail("INVALID_STATE");
    const who = forAgent === undefined ? undefined : agentName(forAgent).toLowerCase();
    const s = await this.store.snapshot(), prefix = `handoff/${state}/`;
    const out = [];
    const paths = [...s.files.keys()].filter(p => p.startsWith(prefix) && p.endsWith(".md")).sort().slice(-50);
    for (const { path: p, text } of await this.texts(s, paths)) {
      const meta = (k: string) => text.match(new RegExp(`^${k}: (.*)$`, "m"))?.[1] ?? "";
      const to = meta("to") || "any";
      if (who && to !== "any" && to.toLowerCase() !== who) continue;
      out.push({ task: p.slice(prefix.length), from: meta("from"), to, claimedBy: meta("claimed_by") || undefined,
        title: text.match(/^# (.*)$/m)?.[1] ?? "" });
    }
    return out;
  }

  /** A task is its file name; the full path from vault_context is accepted too. */
  private taskFile(task: unknown) {
    if (typeof task !== "string" || !task.trim()) return fail("TASK_REQUIRED");
    const f = task.trim().replace(/^handoff\/(open|in-progress|done)\//, "");
    try { if (!f.includes("/")) return safePath(f); } catch { /* explained below */ }
    return fail("INVALID_TASK");
  }

  async claimTask(agent: unknown, task: unknown) {
    const who = agentName(agent), file = this.taskFile(task);
    return this.change(`${who}: claim ${file}`, async s => {
      const taken = s.files.get(`handoff/in-progress/${file}`), mine = taken && await this.store.read(taken);
      if (mine && mine.match(/^claimed_by: (.*)$/m)?.[1]?.toLowerCase() === who.toLowerCase())
        return { changes: [], result: { task: file, content: mine, repeated: true } };
      const sha = s.files.get(`handoff/open/${file}`) ?? fail(taken ? "CLAIMED_BY_ANOTHER_AI" : "NOT_OPEN");
      const text = await this.store.read(sha);
      const to = text.match(/^to: (.*)$/m)?.[1] ?? "any";
      if (to !== "any" && to.toLowerCase() !== who.toLowerCase()) return fail("ASSIGNED_TO_ANOTHER_AI");
      const content = text.replace(/^---\n/, () => `---\nclaimed_by: ${who}\n`);
      return { changes: [{ path: `handoff/open/${file}`, content: null }, { path: `handoff/in-progress/${file}`, content }],
        result: { task: file, content, repeated: false } };
    });
  }

  /** Any work, also self-initiated: announce it first so no other AI does the same. */
  async startWork(agent: unknown, topic: unknown, title: unknown, plan: unknown, initiatedBy: unknown, requestId?: unknown) {
    const who = agentName(agent), name = line(title, 120, "INVALID_TITLE"), body = str(plan, 4000, "INVALID_PLAN");
    if (initiatedBy !== "owner" && initiatedBy !== "self") return fail("INITIATED_BY_OWNER_OR_SELF");
    const t = this.stamp(who, "work", requestId, [name]), file = `${t.day}-${t.id}-${slug(name)}.md`;
    const started = await this.change(`${who}: start ${file}`, async s => {
      const about = await this.resolve(s, topic), tag = `topic: "[[${about.topic}]]"`;
      const before = t.explicit ? this.saved(s, TASK, t) : undefined;
      if (before) return { changes: [], result: { task: before.split("/").pop()!, topic: about.topic, repeated: true } };
      const active = [...s.files.keys()].filter(p => /^handoff\/(open|in-progress)\//.test(p));
      for (const { path, text } of await this.texts(s, active)) {
        if (!text.includes(tag) || key(text.match(/^# (.*)$/m)?.[1] ?? "") !== key(name)) continue;
        const holder = text.match(/^claimed_by: (.*)$/m)?.[1];
        // The same AI again is a retry, or a later run of work it never closed: hand the open task back.
        if (path.startsWith("handoff/in-progress/") && holder?.toLowerCase() === who.toLowerCase())
          return { changes: [], result: { task: path.split("/").pop()!, topic: about.topic, repeated: true } };
        return fail("ALREADY_EXISTS", { task: path, claimedBy: holder ?? null });
      }
      const content = `---\nclaimed_by: ${who}\nfrom: ${who}\nto: ${who}\n${tag}\ninitiated_by: ${initiatedBy}\ncreated: ${t.iso}\n---\n\n# ${name}\n\n${body}\n`;
      return { changes: [{ path: `handoff/in-progress/${file}`, content }], result: { task: file, topic: about.topic, repeated: false } };
    });
    // The announcement is saved. Failing to load the history must not look like a failed announcement.
    try { return { ...started, context: await this.context(started.topic) }; }
    catch (e) {
      if (!(e instanceof StoreError)) throw e;
      return { ...started, context: null, note: "Saved. The topic history could not be loaded: call vault_context before working." };
    }
  }

  /** Which task is meant: by file name, or the only one this AI has open on the topic. */
  private async ownTask(s: Snapshot, who: string, task: unknown, topic: unknown, body: string): Promise<string> {
    if (typeof task === "string" && task.trim()) return this.taskFile(task);
    if (topic === undefined || topic === "") return fail("TASK_REQUIRED");
    const tag = `topic: "[[${(await this.resolve(s, topic)).topic}]]"`;
    const mine = (await this.texts(s, [...s.files.keys()].filter(p => p.startsWith("handoff/in-progress/") && p.endsWith(".md"))))
      .filter(n => n.text.includes(tag) && n.text.match(/^claimed_by: (.*)$/m)?.[1]?.toLowerCase() === who.toLowerCase())
      .map(n => n.path.split("/").pop()!);
    if (!mine.length) {
      // Nothing open: perhaps this is the repeat of a call that did close it.
      const closed = (await this.texts(s, [...s.files.keys()].filter(p => p.startsWith("handoff/done/")).sort().slice(-50)))
        .find(n => n.text.includes(tag) && n.text.includes(`## Result (${who},`) && n.text.includes(body));
      if (closed) return closed.path.split("/").pop()!;
    }
    return mine.length === 1 ? mine[0] : fail(mine.length ? "SEVERAL_TASKS" : "NOT_IN_PROGRESS", { yourTasks: mine });
  }

  async finishTask(agent: unknown, task: unknown, result: unknown, extra: { topic?: unknown; outcome?: unknown; left?: unknown } = {}) {
    const who = agentName(agent), done = str(result, 20_000, "INVALID_RESULT");
    const part = (v: unknown, code: string) => (v === undefined || v === "" ? undefined : str(v, 8000, code));
    const outcome = part(extra.outcome, "INVALID_OUTCOME"), left = part(extra.left, "INVALID_LEFT");
    const body = [done, outcome && `**Outcome:** ${outcome}`, left && `**Left:** ${left}`].filter(Boolean).join("\n\n");
    const t = this.stamp(who, "finish", undefined, [String(task), body]);
    const reminder = left ? undefined : "If `result` does not already say what is left, pass it in `left` next time (\"nothing\" is fine).";
    return this.change(`${who}: finish task`, async s => {
      const file = await this.ownTask(s, who, task, extra.topic, body), sha = s.files.get(`handoff/in-progress/${file}`);
      if (!sha) {
        const closed = s.files.get(`handoff/done/${file}`), text = closed ? await this.store.read(closed) : "";
        if (closed && text.includes(`## Result (${who},`) && text.includes(body)) return { changes: [], result: { task: file, repeated: true } };
        return fail(closed ? "ALREADY_FINISHED" : s.files.has(`handoff/open/${file}`) ? "CLAIM_FIRST" : "NOT_IN_PROGRESS", { task: file });
      }
      const text = await this.store.read(sha);
      if (text.match(/^claimed_by: (.*)$/m)?.[1]?.toLowerCase() !== who.toLowerCase()) return fail("CLAIMED_BY_ANOTHER_AI");
      const tag = text.match(/^topic: .*$/m)?.[0], title = text.match(/^# (.*)$/m)?.[1] ?? file;
      return { changes: [{ path: `handoff/in-progress/${file}`, content: null },
        { path: `handoff/done/${file}`, content: `${text}\n## Result (${who}, ${t.iso})\n\n${body}\n` },
        { path: `log/${t.day}/${t.id}-${slug(who)}.md`, content: `---\n${tag ?? ""}\n---\n\n# ${who} · ${t.iso}\n\nFinished: ${title}\n\n${body}\n` }],
        result: { task: file, repeated: false, ...(reminder ? { reminder } : {}) } };
    });
  }

  async start(agent: unknown) {
    const s = await this.store.snapshot(), sha = s.files.get("START-HERE.md");
    const who = agentName(agent).toLowerCase();
    return { rules: sha ? await this.store.read(sha) : "", openTasksForYou: await this.listTasks("open", agent),
      // Work announced but never closed: an email may have gone out without a record of it.
      yourUnfinishedWork: (await this.listTasks("in-progress")).filter(t => t.claimedBy?.toLowerCase() === who),
      topics: await this.topicsIn(s),
      recentActions: await this.recentLog(10) };
  }
}
