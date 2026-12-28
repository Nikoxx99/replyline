// Run against an empty, disposable Postgres with pgvector after pnpm build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const cli = resolve(import.meta.dirname, "../dist/cli/index.js");
const run = promisify(execFile);

test("the packaged quickstart works from an empty directory, twice, without model keys", { timeout: 60_000 }, async (t) => {
  assert.ok(process.env.DATABASE_URL, "Set DATABASE_URL to a disposable test database");
  const cwd = mkdtempSync(join(tmpdir(), "replyline-init-"));
  let server, mock;
  t.after(async () => {
    mock?.close();
    if (server?.kill()) await once(server, "exit");
    rmSync(cwd, { recursive: true, force: true });
  });
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(REPLYLINE_|OPENAI_|ANTHROPIC_|LLM_|EMBEDDING_|TRANSCRIPTION_|CHATWOOT_|PUBLIC_URL|PORT)/.test(key)) delete env[key];
  }
  const cmd = (...args) => run(process.execPath, [cli, ...args, "--json"], { cwd, env });
  const data = async (...args) => JSON.parse((await cmd(...args)).stdout);
  const failure = async (...args) => {
    const result = await cmd(...args).catch((e) => e);
    assert.equal(result.code, 1);
    return JSON.parse(result.stderr || result.stdout);
  };
  const before = await failure("doctor");
  const offline = await run(process.execPath, [cli, "outcomes", "report", "--tenant", "offline", "--json"],
    { cwd, env: { ...env, DATABASE_URL: "postgres://localhost:1/unreachable" } }).catch(e => e);
  assert.equal(offline.code, 1);
  assert.match(JSON.parse(offline.stderr).error.message, /DATABASE_URL/);
  assert.ok(before.checks.some((c) => c.name === "Migrations" && !c.ok && c.fix.includes("db migrate")));
  assert.match((await failure("tenant", "list")).error.message, /run replyline db migrate/);

  const port = createServer().listen(0, "127.0.0.1");
  await once(port, "listening");
  env.PORT = String(port.address().port);
  port.close();
  const first = await data("init");
  assert.ok(first.created && first.generated_secret && first.created_env);
  assert.equal(first.model, "fake");
  assert.match(first.api_key, /^rlk_/);
  const contents = () => readFileSync(join(cwd, ".env"), "utf8");
  const original = contents();
  assert.match(original, /REPLYLINE_SECRET_KEY=rlsk1_/);
  assert.ok(!JSON.stringify(first).includes("rlsk1_"));
  assert.ok(!original.includes(first.api_key));
  const again = await data("init");
  assert.equal(again.api_key, null);
  assert.equal(again.created, false);
  assert.equal(contents(), original);
  assert.equal((await data("kb", "list")).length, 1);
  assert.equal((await data("tool", "list")).length, 2);
  assert.equal((await data("flow", "list"))[0].version, 1);
  const { checks } = await data("doctor");
  assert.ok(checks.length >= 8 && checks.every((c) => c.ok && c.detail && c.fix === ""));

  mock = createServer((req, res) => {
    if (req.url === "/chat") {
      req.resume();
      return res.end(JSON.stringify({ reply: "What is your order number? Tracking: TRK-4521." }));
    }
    if (req.url.endsWith("/inboxes")) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: req.headers.api_access_token === "bot-token"
        ? "Access to this endpoint is not authorized for bots" : "Invalid Access Token" }));
    }
    res.writeHead(404);
    res.end();
  }).listen(0, "127.0.0.1");
  await once(mock, "listening");
  const url = `http://127.0.0.1:${mock.address().port}`;
  const yaml = resolve(import.meta.dirname, "../site/replyline.check.yaml");
  assert.equal((await data("check", yaml, "--url", url + "/chat")).passed, 1);
  server = spawn(process.execPath, [cli, "serve"], { cwd, env });
  await once(server.stdout, "data");
  // Exercise the exact URL and body printed by init without executing a shell command.
  const [, endpoint, body] = first.curl.match(/^curl -X POST (\S+) .* -d '(.+)'$/);
  const response = await fetch(endpoint, {
    method: "POST", headers: { Authorization: "Bearer " + first.api_key, "Content-Type": "application/json" }, body,
  });
  assert.equal(response.status, 200);
  const answer = await response.json();
  assert.equal(answer.result, "answered");
  assert.match(answer.replies[0].text, /Hi Ana!.*Track my order/s);

  // Use the same generated scenarios against the real engine, with the
  // bundled HTTP adapter and a different workspace than the quickstart.
  const bikes = resolve(import.meta.dirname, "../examples/studio/bikes.md");
  const spec = resolve(import.meta.dirname, "../examples/studio/openapi.json");
  const draft = await data("studio", bikes, "--openapi", spec, "--tests", "bike-tests.json");
  writeFileSync(join(cwd, "bike-bot.json"), JSON.stringify(draft));
  const slug = draft.tenant.slug;
  assert.equal((await data("config", "apply", "bike-bot.json")).applied, true);
  const proposals = await data("-t", slug, "tool", "list");
  assert.ok(proposals.length && proposals.every(tool => tool.active === false));
  const key = await data("tenant", "api-key", slug);
  const report = await run(process.execPath, [cli, "check", "bike-tests.json", "--json",
    "--url", endpoint.replace("/" + first.tenant + "/", "/" + slug + "/")],
    { cwd, env: { ...env, REPLYLINE_CHECK_TOKEN: key.api_key, REPLYLINE_ACTIVITY_FILE: "usage.log" } });
  const results = JSON.parse(report.stdout);
  assert.ok(results.total > 1);
  assert.equal(results.passed, results.total);
  assert.equal((await data("-t", slug, "adoption", "report")).tenant.conversations, results.total);
  assert.match(readFileSync(join(cwd, "usage.log"), "utf8"), / check\n$/);

  mkdirSync(join(cwd, "knowledge"));
  writeFileSync(join(cwd, "knowledge/empty.md"), "");
  writeFileSync(join(cwd, "knowledge/valid.md"), "# A valid file\nSome useful text.");
  const files = await failure("kb", "import", "knowledge");
  assert.equal(files.failed, 1);
  assert.equal(files.processed, 1);
  assert.match((await failure("kb", "crawl", url)).errors[0].message, /404/);
  writeFileSync(join(cwd, "tools.json"), JSON.stringify([{ name: "good", description: "Example", url }, { name: "BAD" }]));
  const tools = await failure("tool", "import", "tools.json");
  assert.equal(tools.processed, 1);
  assert.equal(tools.errors[0].source, "BAD");
  env.EMBEDDING_PROVIDER = "openai";
  env.OPENAI_BASE_URL = url;
  writeFileSync(join(cwd, "knowledge/valid.md"), "# A valid file\nChanged text.");
  assert.ok((await failure("kb", "import", "knowledge")).errors.some((e) => e.message.includes("OPENAI_API_KEY")));
  assert.ok((await failure("doctor")).checks.some((c) => !c.ok && c.name === "OPENAI_API_KEY"));
  delete env.EMBEDDING_PROVIDER;
  await data("tenant", "edit", first.tenant, "--chatwoot-url", url, "--account", "1", "--bot-token", "bot-token");
  const local = await failure("doctor");
  assert.ok(local.checks.some((c) => !c.ok && c.name === "PUBLIC_URL"));
  assert.ok(local.checks.some((c) => c.ok && c.name.includes("Chatwoot")));
  await data("tenant", "edit", first.tenant, "--bot-token", "revoked");
  assert.ok((await failure("doctor")).checks.some((c) => !c.ok && c.name.includes("Chatwoot") && c.fix.includes("connect")));
});
