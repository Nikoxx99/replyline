#!/usr/bin/env node
// Smoke test of the built bundle (dist/), not the TypeScript sources the unit tests run.
// The build replaces parts of the AI SDK to keep startup lean, so this checks, with fake models and a real
// Postgres, that the bundle still migrates, runs a menu flow with a tool, lets the agent call a tool
// through the AI SDK, and answers a Chatwoot webhook end to end.
// Usage: pnpm build && DATABASE_URL=postgres://... node scripts/smoke-bundle.mjs
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { resolve } from "node:path";

const run = promisify(execFile);
const cli = resolve(import.meta.dirname, "..", "dist", "cli", "index.js");
const slug = `smoke-${Date.now()}`;

const calls = [];
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
    const order = req.url.match(/^\/orders\/(\d+)/);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(order ? { number: order[1], status: "in transit", tracking: `TRK-${order[1]}` } : { id: calls.length }));
  });
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${mock.address().port}`;

const { stdout: keyOut } = await run(process.execPath, [cli, "secrets", "generate-key"]);
const env = {
  ...process.env,
  REPLYLINE_SECRET_KEY: keyOut.match(/rlsk1_[A-Za-z0-9_-]+/)[0],
  LLM_PROVIDER: "fake", EMBEDDING_PROVIDER: "fake", TRANSCRIPTION_PROVIDER: "fake",
  EMBEDDING_DIM: process.env.EMBEDDING_DIM ?? "256", BURST_SECONDS: "0", REPLYLINE_TENANT: slug,
  DATABASE_URL: process.env.DATABASE_URL ?? "postgres://replyline:replyline@localhost:5432/replyline_test",
};
const cmd = async (...args) => (await run(process.execPath, [cli, ...args], { env })).stdout;
const check = (ok, what) => {
  if (!ok) throw new Error(`smoke failed: ${what}`);
  console.log(`ok  ${what}`);
};

let server;
try {
  await cmd("db", "migrate");
  await cmd("tenant", "create", slug, "-n", "Smoke Shop", "--chatwoot-url", base, "--account", "1", "--bot-token", "tok");
  await cmd("tool", "add", "lookup_order", "-d", "Order status", "--url", `${base}/orders/{number}`, "--param", "number:string:Order number");
  await cmd("flow", "import", "examples/flows/support.json", "--entry");

  const chat = JSON.parse(await cmd("chat", "--say", "hi", "--say", "1", "--say", "it is 4521", "--json"));
  check(/in transit/.test(chat.at(-1).replies.map((r) => r.text).join("\n")), "a menu flow calls a tool");

  await cmd("flow", "entry");
  const ask = await cmd("ask", "where is my order 4521");
  check(/in transit/.test(ask), "the agent calls a tool through the AI SDK");

  const webhook = (await cmd("tenant", "webhook", slug, "--base-url", "http://127.0.0.1:3999")).trim();
  server = spawn(process.execPath, [cli, "serve", "-p", "3999"], { env, stdio: "inherit" });
  for (let i = 0; i < 50; i++) {
    if (await fetch("http://127.0.0.1:3999/ready").then((r) => r.ok, () => false)) break;
    await new Promise((ok) => setTimeout(ok, 100));
  }
  await fetch(webhook, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: "message_created", id: 1, message_type: "incoming", content: "where is my order 4521", conversation: { id: 1, status: "pending" } }),
  });
  for (let i = 0; i < 50 && !calls.some((c) => c.url.includes("/conversations/1/messages")); i++) await new Promise((ok) => setTimeout(ok, 100));
  check(calls.some((c) => c.url.includes("/conversations/1/messages") && /in transit/.test(c.body?.content ?? "")), "serve answers a Chatwoot webhook");
} finally {
  server?.kill("SIGTERM");
  mock.close();
  const { default: pg } = await import("pg");
  const db = new pg.Client({ connectionString: env.DATABASE_URL });
  await db.connect();
  await db.query("DELETE FROM tenants WHERE slug = $1", [slug]);
  await db.end();
}
