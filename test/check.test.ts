import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { parseSuite, type Suite } from "../src/check/suite.js";
import { runSuite } from "../src/check/run.js";
import { grade, readReply } from "../src/check/adapter.js";

const booking = "examples/check/booking.yaml";

test("a custom handoff path distinguishes explicit null from missing data", () => {
  const paths = { handoff: "meta.handoff" };
  assert.deepEqual(grade(readReply({ reply: "Hi", meta: { handoff: null } }, paths), { handoff: false }), []);
  assert.equal(grade(readReply({ reply: "Hi" }, paths), { handoff: false }).length, 1);
});
const support = "examples/check/support.json";
const simple = { scenarios: [{ name: "First visit", turns: [{ user: "Hello", expect: { contains: "Hi" } }] }] };

async function bot(t: TestContext, respond: (res: ServerResponse, index: number) => void) {
  const calls: { body: any; token?: string; method?: string }[] = [];
  const server = createServer(async (req, res) => {
    let source = "";
    for await (const chunk of req) source += chunk;
    calls.push({ body: JSON.parse(source), token: req.headers.authorization, method: req.method });
    respond(res, calls.length - 1);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`);
  return { calls, url, timeout: 5_000 };
}

function cli(...args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, ["--import", "tsx", "src/cli/index.ts", "check", ...args], {
      env: { ...process.env, DATABASE_URL: "", REPLYLINE_SECRET_KEY: "", REPLYLINE_CHECK_TOKEN: "mock-token" },
      timeout: 15_000,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: Number(error?.code ?? 0), stdout, stderr });
    });
  });
}

test("Studio's JSON format works, and invalid suites cannot pass by running zero checks", async () => {
  assert.deepEqual(await parseSuite(JSON.stringify(simple), "test.json"), simple);
  for (const invalid of [
    { scenarios: [] },
    { scenarios: [{ name: "no assertions", turns: [{ user: "hi" }] }] },
    { scenarios: [{ name: "typo", turns: [{ user: "hi", expect: { contain: "yes" } }] }] },
    { scenarios: [{ name: "empty", turns: [{ user: "hi", expect: { contains: [] } }] }] },
    { ...simple, url: "https://elsewhere.invalid" },
  ]) await assert.rejects(parseSuite(JSON.stringify(invalid), "test.json"), /Invalid check file/);
  await assert.rejects(parseSuite("scenarios: &x [*x]", "test.yaml"), /Cannot parse/);
  await assert.rejects(parseSuite("scenarios: []", "test.json"), /Cannot parse/);
});

test("Replyline gets one conversation with distinct messages, and the CLI reports every turn", async (t) => {
  const target = await bot(t, (res, i) => {
    const replies = [["¿Cuál es tu peso?"], ["Es OPCIONAL.", "Sirve para el seguimiento."], ["El martes a las 10."]];
    res.end(JSON.stringify({ status: "bot", result: "answer", replies: replies[i].map((text) => ({ text })) }));
  });
  target.url.pathname = "/v1/tenants/sandbox/messages";
  const result = await cli(booking, "--url", String(target.url), "--json");
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, 1);
  assert.equal(report.scenarios[0].turns.length, 3);
  assert.equal(target.calls.length, 3);
  assert.equal(new Set(target.calls.map((c) => c.body.conversation_id)).size, 1);
  assert.equal(new Set(target.calls.map((c) => c.body.message.id)).size, 3);
  assert.equal(target.calls[1].body.message.text, "¿Para qué necesitan el peso?");
  assert.ok(target.calls.every((c) => c.method === "POST" && c.token === "Bearer mock-token" && !("history" in c.body)));
});

test("the CLI distinguishes a failed assertion from bad arguments and redacts echoed credentials", async (t) => {
  const target = await bot(t, (res) => res.end(JSON.stringify({ reply: "mock-token" })));
  const result = await cli(support, "--url", String(target.url));
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stdout, /FAIL.*shipment/);
  assert.match(result.stdout, /Turn 1/);
  assert.match(result.stdout, /Turn 2/);
  assert.doesNotMatch(result.stdout + result.stderr, /mock-token/);
  const invalid = await cli(support, "--url", "file:///test", "--json");
  assert.equal(invalid.code, 2);
  assert.match(JSON.parse(invalid.stderr).error.message, /--url/);
});

test("generic bots receive history within each scenario, including turns without assertions", async (t) => {
  const target = await bot(t, (res, i) => res.end(JSON.stringify([
    { text: "In   transit", context: { order: { id: "DEMO-123" } }, tools: [{ name: "track_order" }] },
    { handoff: { category: "support" } }, { reply: "Welcome" }, { answer: "Hi" },
  ][i])));
  const suite = await parseSuite(readFileSync(support, "utf8"), support);
  suite.scenarios.push({ name: "New chat", turns: [{ user: "start" }, ...simple.scenarios[0].turns] });
  const report = await runSuite(suite, target);
  assert.equal(report.passed, 2, JSON.stringify(report));
  const [one, two, three] = target.calls.map((call) => call.body);
  assert.equal(one.message, suite.scenarios[0].turns[0].user);
  assert.deepEqual(two.history, [{ role: "user", content: one.message }, { role: "assistant", content: "In   transit" }]);
  assert.equal(one.conversation_id, two.conversation_id);
  assert.notEqual(two.conversation_id, three.conversation_id);
  assert.deepEqual(three.history, []);
});

test("custom request values stay JSON, and response paths can address nested arrays", async (t) => {
  const target = await bot(t, (res) => res.end(JSON.stringify({ data: [{ content: "CAFÉ", escalated: false, calls: [] }] })));
  const suite: Suite = {
    request: { messages: "$messages", id: "$conversation_id", query: "$user", stream: false },
    response: { text: "data.0.content", tools: "data.0.calls", handoff: "data.0.escalated" },
    scenarios: [{ name: "literal", turns: [
      { user: "$messages" }, { user: '"\nこんにちは', expect: { contains: "cafe", tools: [], handoff: false } },
    ] }],
  };
  assert.equal((await runSuite(suite, target)).passed, 1);
  const body = target.calls[1].body;
  assert.equal(body.id, target.calls[0].body.id);
  assert.equal(body.messages[0].content, "$messages");
  assert.equal(body.messages[2].content, '"\nこんにちは');
  assert.equal(body.query, body.messages[2].content);
  assert.equal(body.stream, false);
});

test("missing metadata cannot prove a negative, and Replyline attributes are observable", () => {
  const reply = readReply({ replies: [], status: "human", actions: [{ type: "attributes", values: { city: "Cali" } }] });
  assert.deepEqual(grade(reply, { handoff: true, context: { city: "Cali" } }), []);
  assert.equal(grade(readReply("hello"), { tools: [], handoff: false, context: { missing: null } }).length, 3);
  const wrong = readReply({ reply: "CANCELLED", tools: ["cancel"], context: { active: false } });
  assert.equal(grade(wrong, { contains: "ok", notContains: "cancel", tools: ["ship"], notTools: ["cancel"], context: { active: true } }).length, 5);
  const calls = readReply({ choices: [{ message: { content: null, tool_calls: [{ function: { name: "ship" } }] } }] });
  assert.deepEqual(grade(calls, { tools: ["ship"] }), []);
});

test("redirects are not followed, malformed responses stop only their scenario, and plain text works", async (t) => {
  const target = await bot(t, (res, i) => {
    if (i === 0) res.writeHead(307, { location: "/other" }).end("private");
    else if (i === 1) res.writeHead(200, { "Content-Type": "application/json" }).end("bad");
    else if (i === 2) res.end("x".repeat(1_048_577));
    else res.writeHead(200, { "Content-Type": "text/plain" }).end("Hi");
  });
  const scenarios = ["redirect", "malformed", "oversized", "working"].map((name) => ({
    name, turns: [...simple.scenarios[0].turns, ...simple.scenarios[0].turns],
  }));
  const report = await runSuite({ scenarios }, target);
  assert.deepEqual(report.scenarios.map((s) => s.skipped), [1, 1, 1, 0]);
  assert.equal(report.passed, 1);
  assert.equal(target.calls.length, 5);
  assert.deepEqual(report.scenarios[0].turns[0].failures, ["HTTP 307"]);
  assert.match(report.scenarios[2].turns[0].failures[0], /1 MiB/);
});

test("the timeout covers a stalled response body", async (t) => {
  const target = await bot(t, (res) => res.write("{"));
  const report = await runSuite(simple, { ...target, timeout: 75 });
  assert.equal(report.failed, 1);
  assert.match(report.scenarios[0].turns[0].failures[0], /timed out/);
});

test("parallel scenarios keep deterministic report order and bounded concurrency", async (t) => {
  let active = 0, peak = 0;
  const server = createServer(async (req, res) => {
    active++;
    peak = Math.max(peak, active);
    let source = "";
    for await (const chunk of req) source += chunk;
    const { message } = JSON.parse(source);
    await new Promise((r) => setTimeout(r, message === "slow" ? 40 : 10));
    active--;
    res.end(JSON.stringify({ reply: `echo:${message}` }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`);

  const suite: Suite = {
    scenarios: ["slow", "fast-1", "fast-2", "fast-3", "fast-4", "fast-5"].map((label) => ({
      name: label,
      turns: [{ user: label, expect: { contains: `echo:${label}` } }],
    })),
  };
  const report = await runSuite(suite, { url, timeout: 5_000, concurrency: 3 });
  assert.equal(report.passed, 6);
  assert.deepEqual(report.scenarios.map((s) => s.name), ["slow", "fast-1", "fast-2", "fast-3", "fast-4", "fast-5"]);
  assert.ok(peak > 1 && peak <= 3, `expected peak concurrency in 2..3, got ${peak}`);

  const invalid = await cli(support, "--url", String(url), "--concurrency", "0", "--json");
  assert.equal(invalid.code, 2);
  assert.match(JSON.parse(invalid.stderr).error.message, /--concurrency/);
});

test("action runner resolves repository files safely and runs TS source on Node 26 without tsx", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readLockedYaml, resolveCheckFile } = await import("../src/check/action.js");

  // Lockfile parsing verifies sha512 integrity and zero transitive dependencies.
  const locked = readLockedYaml(readFileSync("pnpm-lock.yaml", "utf8"));
  assert.match(locked.version, /^\d+\.\d+\.\d+/);
  assert.match(locked.integrity, /^sha512-[A-Za-z0-9+/=]+$/);
  assert.throws(() => readLockedYaml("packages:\n  yaml@2.9.1:\n    resolution: {integrity: sha512-abc}\nsnapshots:\n  yaml@2.9.1:\n    dependencies:\n      foo: 1.0.0\n"), /transitive/);

  const tmp = mkdtempSync(join(tmpdir(), "rl-action-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  // Workspace containment & auto-discovery.
  const ws = join(tmp, "repo");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(tmp, "outside.json"), JSON.stringify(simple));
  assert.throws(() => resolveCheckFile(ws, "../outside.json"), /inside the repository/);
  assert.throws(() => resolveCheckFile(ws), /inside the repository/);
  writeFileSync(join(ws, "replyline.check.json"), JSON.stringify(simple));
  assert.equal(resolveCheckFile(ws), (await import("node:fs")).realpathSync(join(ws, "replyline.check.json")));

  // End-to-end execution via plain `node src/check/action.ts` (no tsx, NODE_ENV=production) for both JSON and YAML.
  const target = await bot(t, (res) => res.end(JSON.stringify({ reply: "Hi" })));
  const runAction = (env: Record<string, string>) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, ["src/check/action.ts"], {
      env: { ...process.env, NODE_ENV: "production", GITHUB_WORKSPACE: ws, CHECK_URL: String(target.url), CHECK_TIMEOUT: "5000", ...env },
      timeout: 15_000,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: Number(error?.code ?? 0), stdout, stderr });
    });
  });

  const jsonRun = await runAction({ CHECK_FILE: "" });
  assert.equal(jsonRun.code, 0, jsonRun.stderr + jsonRun.stdout);
  assert.match(jsonRun.stdout, /PASS First visit/);

  writeFileSync(join(ws, "replyline.check.yaml"), "scenarios:\n  - name: YAML visit\n    turns:\n      - user: Hello\n        expect:\n          contains: Hi\n");
  const yamlRun = await runAction({ CHECK_FILE: "" });
  assert.equal(yamlRun.code, 0, yamlRun.stderr + yamlRun.stdout);
  assert.match(yamlRun.stdout, /PASS YAML visit/);

  const escapeRun = await runAction({ CHECK_FILE: "../outside.json" });
  assert.equal(escapeRun.code, 2);
  assert.match(escapeRun.stderr, /inside the repository/);

  // ensureLockedYaml downloads and verifies sha512 integrity when node_modules is absent.
  const { createHash } = await import("node:crypto");
  const { execFileSync } = await import("node:child_process");
  const { ensureLockedYaml } = await import("../src/check/action.js");
  const payload = Buffer.from("exports.parse = () => ({ ok: true });\n");
  mkdirSync(join(tmp, "package", "dist"), {recursive:true});
  writeFileSync(join(tmp, "package", "dist", "index.js"), payload);
  const tgz = execFileSync("tar", ["-czf", "-", "-C", tmp, "package"]);
  const integrity = "sha512-" + createHash("sha512").update(tgz).digest("base64");
  const fakeAction = join(tmp, "action-no-nm");
  mkdirSync(fakeAction, { recursive: true });
  writeFileSync(join(fakeAction, "pnpm-lock.yaml"), `packages:\n  yaml@2.9.1:\n    resolution: {integrity: ${integrity}}\nsnapshots:\n  yaml@2.9.1: {}\n`);

  await assert.rejects(
    ensureLockedYaml(fakeAction, tmp, async () => new Response(Buffer.from("tampered"))),
    /Integrity mismatch/,
  );
  const entry = await ensureLockedYaml(fakeAction, tmp, async () => new Response(tgz));
  assert.equal(readFileSync(entry, "utf8"), payload.toString("utf8"));
});
