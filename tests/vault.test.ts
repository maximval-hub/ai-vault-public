import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp } from "../server/app";
import { Conflict, GitHubStore, StoreError, type Change, type Store } from "../server/store";
import { Vault } from "../server/vault";

class Fake implements Store {
  files = new Map<string, string>(); n = 0;
  async snapshot() { return { head: String(this.n), files: new Map([...this.files].map(([p, c]) => [p, `v\0${c}`])) }; }
  async read(sha: string) { return sha.slice(sha.indexOf("\0") + 1); }
  async commit(head: string, changes: Change[]) {
    if (head !== String(this.n)) throw new Conflict();
    for (const c of changes) if ("sha" in c) this.files.set(c.path, await this.read(c.sha)); else c.content === null ? this.files.delete(c.path) : this.files.set(c.path, c.content);
    this.n++;
  }
}

test("handoff goes open -> in progress -> done", async () => {
  const v = new Vault(new Fake());
  await v.createTopic("Claude", "Greenhouse", "garden", "Plants");
  const { task } = await v.createTask("Grok", "Claude", "garden", "Research suppliers", "Find three.");
  await assert.rejects(v.claimTask("Gemini", task), /ASSIGNED_TO_ANOTHER_AI/);
  await v.claimTask("Claude", task);
  await assert.rejects(v.finishTask("Grok", task, "x"), /CLAIMED_BY_ANOTHER_AI/);
  await v.finishTask("Claude", task, "Done: three found.");
  assert.equal((await v.listTasks("done")).length, 1);
  assert.equal((await v.listTasks("open")).length, 0);
});

test("two AIs cannot claim the same task", async () => {
  const v = new Vault(new Fake());
  await v.createTopic("Claude", "Greenhouse", "garden", "Plants");
  const { task } = await v.createTask("Grok", undefined, "garden", "One job", "x");
  const r = await Promise.allSettled([v.claimTask("Claude", task), v.claimTask("Gemini", task)]);
  assert.deepEqual(r.map(x => x.status).sort(), ["fulfilled", "rejected"]);
});

test("notes need a version to overwrite; unsafe writes are refused", async () => {
  const v = new Vault(new Fake());
  await v.createTopic("Claude", "Greenhouse", "garden", "Plants");
  await v.write("Claude", "projects/a.md", "one");
  await assert.rejects(v.write("Grok", "projects/a.md", "two"), /VERSION_CONFLICT/);
  const n = await v.read("projects/a.md");
  await v.write("Grok", n.path, "two", n.version);
  assert.equal((await v.read(n.path)).content, "two");
  await assert.rejects(v.write("Grok", "START-HERE.md", "x"), /PROTECTED_PATH/);
  await assert.rejects(v.write("Grok", "handoff/open/x.md", "x"), /NOT_WRITABLE/);
  await assert.rejects(v.write("Grok", "memory/../x.md", "x"), /INVALID_PATH/);
  await assert.rejects(v.log("Grok", "garden", "card 4111 1111 1111 1111"), /SECRET/);
});

test("log, search and start", async () => {
  const v = new Vault(new Fake());
  await v.createTopic("Claude", "Greenhouse", "garden", "Plants");
  await v.log("Claude", "garden", "Sent the Greenhouse quote");
  assert.equal((await v.search("quote")).length, 1);
  assert.equal((await v.start("Grok")).recentActions.length, 1);
});

test("GitHub branch update is never forced and a race is a Conflict", async () => {
  const sent: any[] = [];
  const f = (async (_u: any, o: any) => {
    if (o.method === "PATCH") { sent.push(JSON.parse(o.body)); return new Response("{}", { status: 422 }); }
    return Response.json({ sha: "s", tree: { sha: "t" } });
  }) as typeof fetch;
  await assert.rejects(new GitHubStore("a/b", "k", "main", f).commit("h", [{ path: "x.md", content: "y" }], "m"), Conflict);
  assert.equal(sent[0].force, false);
});

test("endpoint requires the token and lists the tools", async () => {
  const token = "t".repeat(40);
  const server = createApp({ MCP_API_TOKEN: token } as NodeJS.ProcessEnv, new Vault(new Fake())).listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const rpc = (h: Record<string, string>) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...h },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  try {
    assert.equal((await rpc({})).status, 401);
    const ok = await (await rpc({ "x-api-key": token })).json();
    assert.equal(ok.result.tools.length, 16);
    const move = ok.result.tools.find((t: any) => t.name === "vault_move");
    assert.deepEqual(move.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    assert.deepEqual(move.inputSchema.required, ["agent", "from", "to", "version"]);
  } finally { server.close(); }
});

test("topics group history and are never duplicated", async () => {
  const v = new Vault(new Fake());
  await v.createTopic("Claude", "Берёза Йод", "Iod", "x");
  await assert.rejects(v.createTopic("Grok", "IOD", undefined, "y"), /TOPIC_EXISTS/);
  await assert.rejects(v.log("Grok", "other", "z"), /UNKNOWN_TOPIC/);
  await v.log("Grok", "береза йод", "Did it");
  const c = await v.context("iod");
  assert.equal(c.topic, "берёза-йод");
  assert.equal(c.actions.length, 1);
  await assert.rejects(v.write("Grok", "topics/new.md", "x"), /USE_VAULT_CREATE_TOPIC/);
});

test("self-started work is announced once and lands in the topic history", async () => {
  const v = new Vault(new Fake());
  await v.createTopic("Claude", "Greenhouse", "garden", "Plants");
  const w = await v.startWork("Copilot", "garden", "Check supplier prices", "Compare", "self");
  await assert.rejects(v.startWork("Grok", "greenhouse", "check supplier prices", "x", "self"), /ALREADY_EXISTS/);
  await v.finishTask("Copilot", w.task, "Compared three.");
  const c = await v.context("garden");
  assert.equal(c.finishedTasks.length, 1);
  assert.equal(c.actions.length, 1);
});

const garden = async (store: Store = new Fake(), now?: () => Date) => {
  const v = new Vault(store, now); await v.createTopic("Claude", "Greenhouse", "garden", "Plants and beds"); return v;
};
const count = async (v: Vault, prefix: string) => (await v.list(prefix)).length;

test("a repeated call is not saved twice", async () => {
  let at = Date.parse("2026-12-26T23:55:00Z");
  const v = await garden(new Fake(), () => new Date(at));
  await v.log("ChatGPT", "garden", "Sent the quote");
  at += 10 * 60_000; // past midnight: another day folder
  assert.equal((await v.log("ChatGPT", "garden", "Sent the quote")).repeated, true);
  assert.equal(await count(v, "log/"), 1);
  at += 20 * 60_000; // later the same text is a new action
  assert.equal((await v.log("ChatGPT", "garden", "Sent the quote")).repeated, false);
  const a = await v.log("ChatGPT", "garden", "Paid", "k1"); at += 864e5;
  assert.deepEqual(await v.log("ChatGPT", "garden", "Paid, once", "k1"), { ...a, repeated: true });
  assert.equal((await v.log("Grok", "garden", "Paid", "k1")).repeated, false);
  const t = await v.createTask("ChatGPT", undefined, "garden", "Job", "x");
  assert.equal((await v.createTask("ChatGPT", undefined, "garden", "Job", "x")).task, t.task);
  const w = await v.startWork("ChatGPT", "garden", "Work", "x", "owner", "k2");
  assert.equal((await v.startWork("ChatGPT", "garden", "Work", "x", "owner", "k2")).task, w.task);
  assert.equal((await v.startWork("ChatGPT", "garden", "work", "x", "owner")).task, w.task);
  assert.equal((await v.finishTask("ChatGPT", w.task, "Done")).repeated, false);
  assert.equal((await v.finishTask("ChatGPT", w.task, "Done")).repeated, true);
  await assert.rejects(v.finishTask("ChatGPT", w.task, "Other"), /ALREADY_FINISHED/);
  assert.equal((await v.startWork("ChatGPT", "garden", "Work", "x", "owner", "k2")).repeated, true);
  assert.equal((await v.startWork("ChatGPT", "garden", "Work", "x", "owner")).repeated, false);
});

test("a commit that was saved although GitHub reported a failure is not repeated", async () => {
  class Flaky extends Fake { drop = false;
    async commit(h: string, c: Change[]) { await super.commit(h, c); if (this.drop) { this.drop = false; throw new StoreError("GITHUB_TIMEOUT", true); } } }
  const store = new Flaky(), v = await garden(store);
  store.drop = true; await v.log("ChatGPT", "garden", "Sent");
  assert.equal(await count(v, "log/"), 1);
  store.drop = true; const w = await v.startWork("ChatGPT", "garden", "Work", "x", "owner");
  store.drop = true; await v.finishTask("ChatGPT", w.task, "Done");
  assert.equal(await count(v, "handoff/"), 1);
  assert.equal(await count(v, "log/"), 2);
});

test("parallel writes all get through", async () => {
  const v = await garden();
  await Promise.all(Array.from({ length: 25 }, (_, i) => v.log("ChatGPT", "garden", `Action ${i}`)));
  assert.equal(await count(v, "log/"), 25);
});

test("an inexact topic returns options and a question, never a guess", async () => {
  const v = await garden();
  await v.createTopic("Claude", "Компании в Исландии", "Acme", "Бухгалтерия");
  await assert.rejects(v.startWork("ChatGPT", "бухгалтерия исландских компаний", "x", "y", "owner"), (e: any) =>
    e.message === "UNKNOWN_TOPIC" && e.extra.suggestions[0].topic === "компании-в-исландии" && /К какой теме/.test(e.extra.askOwner));
  const none: any = await v.topics("weather"); assert.equal(none.exact, null); assert.equal(none.suggestions.length, 0);
  assert.equal(((await v.topics("GARDEN")) as any).exact.topic, "greenhouse");
});

test("finishing by topic, by path, and what a wrong field says", async () => {
  const v = await garden();
  const w = await v.startWork("ChatGPT", "garden", "One", "x", "owner");
  assert.equal(((await v.start("chatgpt")).yourUnfinishedWork)[0].task, w.task);
  await assert.rejects(v.finishTask("ChatGPT", undefined, "Done"), /TASK_REQUIRED/);
  await assert.rejects(v.finishTask("ChatGPT", "One", "Done"), /INVALID_TASK/);
  await v.finishTask("ChatGPT", undefined, "Sent", { topic: "garden", outcome: "Agreed", left: "Nothing" });
  assert.equal((await v.finishTask("ChatGPT", undefined, "Sent", { topic: "garden", outcome: "Agreed", left: "Nothing" })).repeated, true);
  const [note] = (await v.context("garden")).finishedTasks;
  assert.match(note.content, /Sent\n\n\*\*Outcome:\*\* Agreed\n\n\*\*Left:\*\* Nothing/);
  const b = await v.startWork("ChatGPT", "garden", "Two", "x", "owner");
  await v.startWork("ChatGPT", "garden", "Three", "x", "owner");
  await assert.rejects(v.finishTask("ChatGPT", undefined, "Done", { topic: "garden" }), /SEVERAL_TASKS/);
  await v.finishTask("ChatGPT", `handoff/in-progress/${b.task}`, "Done");
});

test("search needs every word but not their order", async () => {
  const v = await garden();
  await v.log("ChatGPT", "garden", "Счёт за семена отправлен клиенту");
  assert.equal((await v.search("клиенту счет")).length, 1);
  assert.equal((await v.search("клиенту договор")).length, 0);
});

test("GitHub: hiccups are repeated, limits are explained, an unchanged head is free", async () => {
  let n = 0;
  const flaky = (async () => (++n < 3 ? new Response("", { status: 502 }) : Response.json({ content: "" }))) as typeof fetch;
  await new GitHubStore("a/b", "k", "main", flaky, 1).read("x"); assert.equal(n, 3);
  const limited = (async () => new Response("", { status: 403, headers: { "retry-after": "30" } })) as typeof fetch;
  await assert.rejects(new GitHubStore("a/b", "k", "main", limited, 1).snapshot(), (e: any) =>
    e.message === "GITHUB_RATE_LIMIT" && e.retryable && e.retryAfterSeconds === 30);
  const urls: string[] = [];
  const github = (async (u: any, o: any) => {
    urls.push(String(u));
    if (o.headers["if-none-match"] === "e1") return new Response(null, { status: 304 });
    if (String(u).includes("/ref/")) return Response.json({ object: { sha: "h" } }, { headers: { etag: "e1" } });
    return Response.json(String(u).includes("/trees/") ? { tree: [{ type: "blob", path: "a.md", sha: "b" }] } : { tree: { sha: "t" } });
  }) as typeof fetch;
  const g = new GitHubStore("a/b", "k", "main", github, 1), first = await g.snapshot();
  assert.equal(await g.snapshot(), first); assert.equal(urls.length, 4);
});

test("only tool calls are limited, and the refusal says how long to wait", async () => {
  const token = "t".repeat(40), v = await garden();
  const server = createApp({ MCP_API_TOKEN: token, TOOL_CALLS_PER_MINUTE: "2" } as any, v).listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const rpc = async (method: string, params: unknown = {}, key = token) => (await fetch(url, { method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }) })).json() as any;
  const call = async (name: string, args: unknown) => { const r = await rpc("tools/call", { name, arguments: args }); return { ...JSON.parse(r.result.content[0].text), isError: r.result.isError, id: r.id }; };
  try {
    for (let i = 0; i < 70; i++) await rpc("ping");
    const bad = await call("vault_finish_task", { agent: "ChatGPT", topic: "nope", result: "x" });
    assert.equal(bad.error, "UNKNOWN_TOPIC"); assert.equal(bad.retryable, false); assert.ok(bad.askOwner);
    const none = await call("vault_finish_task", { agent: "ChatGPT", result: "x" });
    assert.match(none.message, /file name ending in \.md/);
    const over = await call("vault_topics", {});
    assert.equal(over.error, "RATE_LIMIT"); assert.equal(over.id, 7); assert.equal(over.isError, true); assert.ok(over.retryAfterSeconds > 0);
    for (let i = 0; i < 65; i++) await rpc("ping", {}, "wrong");
    assert.equal((await rpc("ping", {}, "wrong")).error.message, "RATE_LIMIT");
  } finally { server.close(); }
});

test("root notes can be written; protected files and odd paths cannot", async () => {
  const f = new Fake(), v = new Vault(f), text = "# Карта\r\n\nгде что искать\n";
  f.files.set("README.md", "r"); f.files.set("START-HERE.md", "s");
  await v.write("Copilot", "ГДЕ-ЧТО-ИСКАТЬ.md", text);
  const n = await v.read("ГДЕ-ЧТО-ИСКАТЬ.md");
  assert.equal(n.content, text);
  await assert.rejects(v.write("Copilot", n.path, "new"), /VERSION_CONFLICT$/);
  await assert.rejects(v.write("Copilot", n.path, "new", "stale"), /VERSION_CONFLICT$/);
  assert.equal((await v.read(n.path)).content, text);
  await v.write("Copilot", n.path, "new", n.version);
  for (const p of ["README.md", "START-HERE.md", "readme.md"]) await assert.rejects(v.write("Copilot", p, "x"), /PROTECTED_PATH/);
  for (const p of ["../x.md", "/x.md", ".hidden.md", ".md", "x.txt", "a\\b.md"]) await assert.rejects(v.write("Copilot", p, "x"), /INVALID_PATH/);
  await assert.rejects(v.write("Copilot", "notes/x.md", "x"), /FOLDER_NOT_WRITABLE/);
  assert.deepEqual([...f.files.keys()].sort(), ["README.md", "START-HERE.md", "ГДЕ-ЧТО-ИСКАТЬ.md"]);
  assert.equal(f.files.get("README.md"), "r");
});

test("move is one commit, keeps the bytes and can be repeated", async () => {
  const f = new Fake(), v = new Vault(f), text = "---\r\na: 1\n---\n\nкарта  \n";
  f.files.set("memory/где.md", text);
  const { version } = await v.read("memory/где.md"), go = () => v.move("Copilot", "memory/где.md", "ГДЕ.md", version, "move-1");
  assert.deepEqual(await go(), { from: "memory/где.md", to: "ГДЕ.md", version, repeated: false });
  assert.equal(f.n, 1);
  assert.deepEqual(await v.list(), ["ГДЕ.md"]);
  assert.deepEqual(await v.read("ГДЕ.md"), { path: "ГДЕ.md", version, content: text });
  await assert.rejects(v.read("memory/где.md"), /NOT_FOUND/);
  assert.equal((await go()).repeated, true);
  assert.equal(f.n, 1);
});

test("move refuses to overwrite, stale versions and service folders", async () => {
  const f = new Fake(), v = new Vault(f);
  for (const p of ["memory/a.md", "memory/b.md", "README.md", "handoff/open/t.md", "log/2026-12-27/l.md", "topics/t.md"]) f.files.set(p, p);
  const before = [...f.files], at = async (p: string) => (await v.read(p)).version, a = await at("memory/a.md");
  await assert.rejects(v.move("Copilot", "memory/a.md", "memory/b.md", a), /DESTINATION_EXISTS/);
  await assert.rejects(v.move("Copilot", "memory/a.md", "memory/a.md", a), /DESTINATION_EXISTS/);
  await assert.rejects(v.move("Copilot", "memory/a.md", "c.md", "stale"), /VERSION_CONFLICT/);
  await assert.rejects(v.move("Copilot", "memory/a.md", "c.md", undefined), /INVALID_VERSION/);
  await assert.rejects(v.move("Copilot", "memory/none.md", "c.md", a), /NOT_FOUND/);
  for (const p of ["handoff/open/t.md", "log/2026-12-27/l.md", "topics/t.md"]) {
    await assert.rejects(v.move("Copilot", p, "c.md", await at(p)), /FOLDER_NOT_WRITABLE/);
    await assert.rejects(v.move("Copilot", "memory/a.md", p.replace(".md", "2.md"), a), /FOLDER_NOT_WRITABLE/);
  }
  await assert.rejects(v.move("Copilot", "README.md", "c.md", await at("README.md")), /PROTECTED_PATH/);
  await assert.rejects(v.move("Copilot", "memory/a.md", "START-HERE.md", a), /PROTECTED_PATH/);
  assert.deepEqual([...f.files], before); assert.equal(f.n, 0);
});

test("GitHub move reuses the blob in a single tree", async () => {
  const sent: any[] = [];
  const f = (async (u: any, o: any) => {
    if (o.method !== "GET") sent.push([String(u).split("/git/")[1], JSON.parse(o.body)]);
    return Response.json({ sha: "s", tree: { sha: "t" } });
  }) as typeof fetch;
  await new GitHubStore("a/b", "k", "main", f, 1).commit("h", [{ path: "memory/a.md", content: null }, { path: "A.md", sha: "blob" }], "m");
  assert.deepEqual(sent.map(x => x[0]), ["trees", "commits", "refs/heads/main"]);
  assert.deepEqual(sent[0][1].tree, [{ path: "memory/a.md", mode: "100644", type: "blob", sha: null }, { path: "A.md", mode: "100644", type: "blob", sha: "blob" }]);
});

test("the owner can cancel or take over a stuck task", async () => {
  let time = Date.parse("2026-12-26T10:00:00Z");
  const v = new Vault(new Fake(), () => new Date(time));
  await v.createTopic("Claude", "Vivapadel", "padel", "Rackets");
  const { task: a } = await v.createTask("Genspark", "WABi", "padel", "Create the group", "x");
  const { task: b } = await v.createTask("Genspark", "Grok", "padel", "Count rackets", "x");
  await v.claimTask("Grok", b);
  assert.equal((await v.listTasks("open"))[0].stale, undefined);
  time += 25 * 3600_000;
  assert.equal((await v.start("Claude")).staleTasks.length, 2);
  await assert.rejects(v.releaseTask("Claude", a, "cancel", ""), /OWNER_REQUEST_REQUIRED/);
  await v.releaseTask("Claude", a, "cancel", "Close it");
  assert.equal((await v.listTasks("open")).length, 0);
  await v.releaseTask("Claude", b, "take", "Take it over");
  const [mine] = await v.listTasks("in-progress");
  assert.equal(mine.claimedBy, "Claude");
  assert.equal(mine.stale, undefined);
  await assert.rejects(v.finishTask("Grok", b, "x"), /CLAIMED_BY_ANOTHER_AI/);
  await v.finishTask("Claude", b, "Counted.");
});

test("secrets are refused, ordinary text is not", async () => {
  const v = new Vault(new Fake());
  await v.createTopic("Claude", "Vivapadel", "padel", "Rackets");
  for (const bad of ["AIza" + "a".repeat(35), "AKIA" + "A".repeat(16), "123456789:" + "a".repeat(35),
    "IBAN GB82 WEST 1234 5698 7654 32 SEND TODAY", "PT50000201231234567890154", "password: Qwerty12", "Пароль = x9!kd"])
    await assert.rejects(v.log("Claude", "padel", bad), /LOOKS_LIKE_SECRET/, bad);
  for (const fine of ["Пароль: не храним в vault", "Flight TK1757, ref AB12CDEFGHJKLMNOP", "password reset is done", "PT50 is the country code"])
    await v.log("Claude", "padel", fine);
});
