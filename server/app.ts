// Remote MCP endpoint: stateless Streamable HTTP, x-api-key or Bearer auth.
import express, { type Request, type Response } from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { createHash, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildServer } from "./mcp";
import type { Vault } from "./vault";

const eq = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

export function createApp(env: NodeJS.ProcessEnv, vault: Vault) {
  const token = env.MCP_API_TOKEN || "";
  if (token.length < 32) throw Error("MCP_API_TOKEN must be at least 32 characters");
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  const deny = (res: Response, status: number, message: string) =>
    res.status(status).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
  // Diagnostics without secrets or content.
  app.use(["/mcp", "/.well-known"], (req, res, next) => {
    const t = Date.now();
    const rpc = () => (typeof req.body?.method === "string" ? String(req.body.method).slice(0, 40) : "-");
    const via = [req.headers.authorization ? "authorization" : "", req.headers["x-api-key"] ? "x-api-key" : ""].filter(Boolean).join("+") || "none";
    res.on("finish", () => console.log(`MCP ${req.method} ${req.originalUrl.split("?")[0].slice(0, 80)} rpc=${rpc()} via=${via} -> ${res.statusCode} ${Date.now() - t}ms`));
    next();
  });
  // No OAuth: answer discovery with JSON 404.
  app.use("/.well-known", (_req, res) => res.status(404).json({ error: "NOT_FOUND" }));
  // CORS and preflight come before authentication: a browser sends OPTIONS without
  // any credential, so answering it with 401 breaks registration before it starts.
  app.use("/mcp", (req: Request, res: Response, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers",
      "content-type, accept, authorization, x-api-key, mcp-protocol-version, mcp-session-id, last-event-id");
    res.setHeader("Access-Control-Expose-Headers", "mcp-session-id, mcp-protocol-version");
    res.setHeader("Access-Control-Max-Age", "86400");
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });
  // Registrars probe with different Accept values (some send only one media type,
  // some send */*). The transport rejects anything but the pair, so normalise it.
  app.use("/mcp", (req: Request, _res: Response, next) => {
    const accept = String(req.headers.accept || "");
    if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
      req.headers.accept = "application/json, text/event-stream";
    }
    next();
  });
  // Wrong keys are limited per address, so a stranger cannot use up the assistants' allowance.
  app.use("/mcp", rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false,
    skipSuccessfulRequests: true, requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    message: { jsonrpc: "2.0", error: { code: -32000, message: "RATE_LIMIT" }, id: null } }));
  app.use("/mcp", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const bearer = (req.headers.authorization || "").replace(/^Bearer /, ""), apiKey = req.headers["x-api-key"];
    const keys = [bearer, typeof apiKey === "string" ? apiKey.trim() : ""].filter(Boolean);
    if (!keys.length || !keys.every(k => eq(k, token))) return deny(res, 401, "UNAUTHORIZED");
    next();
  });
  // Parsed only for authenticated callers; notes are small.
  app.use("/mcp", express.json({ limit: "512kb" }));
  // All assistants share one key and each tool call comes with 2-3 service messages
  // (initialize, initialized, ping), so only the tool calls themselves are counted.
  // The refusal is a normal tool answer: clients show an HTTP 429 as a nameless failure.
  const perMinute = Number(env.TOOL_CALLS_PER_MINUTE) || 300;
  app.use("/mcp", rateLimit({ windowMs: 60_000, limit: perMinute, standardHeaders: true, legacyHeaders: false,
    keyGenerator: () => "mcp", skip: req => !Array.isArray(req.body) && req.body?.method !== "tools/call",
    handler: (req, res) => {
      const reset = (req as any).rateLimit?.resetTime as Date | undefined;
      const wait = Math.max(1, Math.ceil(((reset?.getTime() ?? Date.now() + 60_000) - Date.now()) / 1000));
      const body = { error: "RATE_LIMIT", message: `Too many calls from all assistants together. Nothing was saved. Repeat the same call in ${wait} s.`,
        retryable: true, retryAfterSeconds: wait };
      console.log("TOOL refused RATE_LIMIT");
      if (Array.isArray(req.body)) return void deny(res, 429, "RATE_LIMIT");
      res.status(200).json({ jsonrpc: "2.0", id: req.body?.id ?? null, result: { content: [{ type: "text", text: JSON.stringify(body) }], isError: true } });
    } }));
  app.post("/mcp", async (req: Request, res: Response) => {
    const server = buildServer(vault);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
    catch { if (!res.headersSent) deny(res, 500, "INTERNAL_ERROR"); }
  });
  app.get("/mcp", (_req, res) => deny(res.setHeader("Allow", "POST"), 405, "METHOD_NOT_ALLOWED"));
  app.delete("/mcp", (_req, res) => deny(res.setHeader("Allow", "POST"), 405, "METHOD_NOT_ALLOWED"));
  app.use((_req, res) => res.status(404).json({ error: "NOT_FOUND" }));
  return app;
}
