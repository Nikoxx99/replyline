// Stability audit with real processes: kill -9 at every step of a turn, replicas sharing a database, SIGTERM,
// dropped connections and concurrent migrations. Same conventions as stability.test.ts: `todo` tests document bugs.
import { admin, createSchema, dropSchema, schema } from "./stability-env.js";
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { closeDb, migrate, query } from "../src/core/db.js";
import { createTenant, rotateApiKey, rotatePanelToken } from "../src/core/tenants.js";
import { addDocument } from "../src/core/knowledge.js";
import { addTool } from "../src/core/tools.js";
import { gate, incoming, receipt, startWorld, until, type Call } from "./stability-helpers.js";

await createSchema();
await migrate();
const world = await startWorld();
const strict = process.env.STABILITY_STRICT === "1";
const bug = (id: string, name: string, fn: () => Promise<void>) => test(`[${id}] ${name}`, strict ? {} : { todo: id }, fn);

const tenant = await createTenant({ slug: "proc", name: "Process Store", chatwootUrl: world.base, accountId: 1, botToken: "tok" });
const apiKey = await rotateApiKey("proc");
await addDocument(tenant.id, { title: "Shipping", content: "We ship to Canada and Mexico in 8 business days." });
await addTool(tenant.id, {
  name: "lookup_order", description: "Order status", url: `${world.base}/biz/orders/{number}`,
  parameters: [{ name: "number", type: "string", description: "Order number", required: true }],
});

type Server = { base: string; child: ChildProcess; log: () => string; exited: Promise<number | null> };
const running = new Set<Server>();
const freePort = () => new Promise<number>((ok) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address() as { port: number };
    s.close(() => ok(port));
  });
});

/** Starts `replyline serve` with a short lease, so what a dead process left behind is picked up in seconds. */
async function serve(env: Record<string, string> = {}): Promise<Server> {
  const port = await freePort();
  const child = fork("test/stability-server.ts", ["serve", "-p", String(port)], {
    execArgv: ["--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, TURN_LEASE_SECONDS: "2", WORKER_POLL_MS: "200", PGAPPNAME: schema, ...env },
  });
  let log = "";
  child.stdout!.on("data", (d) => (log += d));
  child.stderr!.on("data", (d) => (log += d));
  const server: Server = {
    base: `http://127.0.0.1:${port}`, child, log: () => log,
    exited: new Promise((ok) => child.once("exit", (code) => ok(code))),
  };
  running.add(server);
  void server.exited.then(() => running.delete(server));
  await until(() => fetch(`${server.base}/ready`).then((r) => r.ok, () => false), 20_000, `server start: ${log}`);
  return server;
}
const kill = async (s: Server) => {
  s.child.kill("SIGKILL");
  await s.exited;
};
const post = (s: Server, payload: unknown) => fetch(`${s.base}/webhooks/chatwoot/proc?secret=${tenant.webhook_secret}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
});
const turnsLeft = async () => (await query("SELECT count(*)::int AS n FROM turn_jobs")).rows[0].n as number;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

afterEach(async () => {
  await Promise.all([...running].map(kill));
  world.reset();
  await query("DELETE FROM turn_jobs");
});
after(async () => {
  await dropSchema();
  await closeDb();
  world.close();
});

/** Kills the server with no warning when `when` arrives at the outside world; another replica stays up. Returns the answers. */
async function killAt(conv: number, when: (c: Call) => boolean) {
  const [first, second] = await Promise.all([serve(), serve()]);
  let killed: Promise<void> | undefined;
  world.state.rule = async (c) => {
    if (c.conv !== conv && !c.url.startsWith(`/biz/orders/${conv}`)) return;
    if (killed || !when(c)) return;
    killed = kill(first);
    await killed;
    // When Chatwoot did take a message, it reports it to the replica that is still up.
    if (c.action === "messages") await post(second, receipt(c));
    return { drop: true };
  };
  assert.equal((await post(first, incoming(conv, `where is my order ${conv}`))).status, 200);
  await until(() => killed !== undefined, 10_000, "the moment to kill the server");
  await killed;
  await until(async () => world.replies(conv).length > 0 && (await turnsLeft()) === 0, 15_000, "the turn left behind");
  return world.replies(conv);
}

test("kill -9 right after the message was stored: another process answers it, once", async () => {
  // A long burst: the process dies while it waits for the customer to finish typing.
  const first = await serve({ BURST_SECONDS: "1" });
  assert.equal((await post(first, incoming(100, "do you ship to Canada?"))).status, 200);
  await kill(first);
  await serve();
  await until(() => world.replies(100).length > 0, 15_000, "the answer");
  await sleep(500);
  assert.equal(world.replies(100).length, 1);
});

test("kill -9 after claiming the turn: answered once", async () => {
  assert.equal((await killAt(101, (c) => c.action === "toggle_typing_status")).length, 1);
});

test("kill -9 while the model works: answered once", async () => {
  assert.equal((await killAt(102, (c) => c.url.startsWith("/biz/orders/"))).length, 1);
});

bug("R12", "kill -9 after Chatwoot took the answer and before it is saved: answered once", async () => {
  const replies = await killAt(103, (c) => c.action === "messages" && c.body?.private === false);
  assert.equal(replies.length, 1, `the customer got the answer ${replies.length} times`);
});

test("two replicas sharing a database answer every conversation once, duplicates included", async () => {
  const [a, b] = await Promise.all([serve({ BURST_SECONDS: "0.3" }), serve({ BURST_SECONDS: "0.3" })]);
  const convs = Array.from({ length: 40 }, (_, i) => 200 + i);
  await Promise.all(convs.flatMap((conv) => {
    const payloads = ["do you ship", "to Canada?"].map((t) => incoming(conv, t));
    // Each message reaches both replicas, as with a retried webhook behind a load balancer.
    return payloads.flatMap((p) => [post(a, p), post(b, p)]);
  }));
  await until(async () => convs.every((c) => world.replies(c).length > 0) && (await turnsLeft()) === 0, 20_000, "every answer");
  assert.deepEqual(convs.filter((c) => world.replies(c).length !== 1), []);
  const { rows } = await query("SELECT count(*)::int AS n FROM messages WHERE role='customer' AND conversation_id >= 200 AND NOT handled");
  assert.equal(rows[0].n, 0);
});

test("the server survives losing every database connection in the middle of its turns", async () => {
  const s = await serve();
  const g = gate();
  world.state.rule = async (c) => {
    if (c.url.startsWith("/biz/orders/")) await g.open;
  };
  const convs = [300, 301, 302];
  await Promise.all(convs.map((c) => post(s, incoming(c, `where is my order ${c}`))));
  await until(() => convs.every((c) => world.calls.some((x) => x.url === `/biz/orders/${c}`)), 10_000, "turns in progress");
  for (let i = 0; i < 3; i++) {
    await admin("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1", [schema]);
    await sleep(100);
  }
  g.release();
  await until(async () => convs.every((c) => world.replies(c).length > 0) && (await turnsLeft()) === 0, 15_000, "every answer");
  await sleep(500);
  assert.equal(s.child.exitCode, null);
  assert.deepEqual(convs.map((c) => world.replies(c).length), [1, 1, 1]);
});

bug("R37", "SIGTERM lets the turns in progress finish before the process ends", async () => {
  const s = await serve({ TURN_LEASE_SECONDS: "180" });
  const g = gate();
  world.state.rule = async (c) => {
    if (c.url.startsWith("/biz/orders/")) await g.open;
  };
  await post(s, incoming(400, "where is my order 400"));
  await world.seen((c) => c.url === "/biz/orders/400");
  s.child.send("SIGTERM");
  await sleep(300);
  g.release();
  await Promise.race([s.exited, sleep(10_000)]);
  const { rows } = await query("SELECT extract(epoch FROM locked_until - now())::int AS wait FROM turn_jobs WHERE conversation_id=400");
  assert.equal(world.replies(400).length, 1, `no answer, and the turn stays locked for ${rows[0]?.wait} s more. Log: ${s.log().slice(-300)}`);
});

bug("R37", "SIGTERM while an answer is being sent does not repeat it after the deploy", async () => {
  const s = await serve();
  const g = gate();
  world.state.rule = async (c) => {
    if (c.conv === 401 && c.action === "messages") await g.open;
  };
  await post(s, incoming(401, "do you ship to Canada?"));
  await world.seen((c) => c.conv === 401 && c.action === "messages");
  s.child.send("SIGTERM");
  await sleep(300);
  g.release();
  await Promise.race([s.exited, sleep(10_000)]);
  await serve();
  await until(async () => (await turnsLeft()) === 0, 15_000, "the queue to empty");
  assert.equal(world.replies(401).length, 1, `the customer got the answer ${world.replies(401).length} times`);
});

bug("R37", "SIGTERM lets an HTTP API request in progress get its answer", async () => {
  const s = await serve();
  const g = gate();
  world.state.rule = async (c) => {
    if (c.url.startsWith("/biz/orders/")) await g.open;
  };
  const request = fetch(`${s.base}/v1/tenants/proc/messages`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ conversation_id: "deploy", message: { id: "d1", text: "where is my order 402" } }),
  }).then((r) => r.status, () => "connection lost");
  await world.seen((c) => c.url === "/biz/orders/402");
  s.child.send("SIGTERM");
  await sleep(300);
  g.release();
  assert.equal(await request, 200);
});

test("[R38] a database restart while the panel saves an answer does not take the server down", async () => {
  const s = await serve({ EMBEDDING_PROVIDER: "openai", OPENAI_BASE_URL: `${world.base}/openai` });
  const g = gate();
  world.state.rule = async (c) => {
    if (c.action === "embeddings") await g.open;
  };
  const { rows } = await query("INSERT INTO learned_faqs (tenant_id, question, answer) VALUES ($1, 'Do you deliver?', 'Yes') RETURNING id", [tenant.id]);
  const token = await rotatePanelToken("proc");
  const saving = fetch(`${s.base}/panel/proc/faqs`, {
    method: "POST", redirect: "manual",
    headers: { cookie: `rl_panel=${token}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: createHash("sha256").update(`${token}:csrf`).digest("hex").slice(0, 32), action: `approve:${rows[0].id}` }),
  }).then((r) => r.status, () => "connection lost");
  await world.seen((c) => c.action === "embeddings");
  await admin("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1", [schema]);
  await Promise.race([s.exited, sleep(2000)]);
  g.release();
  const code = s.child.exitCode;
  const result = await saving;
  assert.equal(code, null, `the whole process ended with code ${code}: ${s.log().match(/.*Unhandled 'error'.*|error: terminating.*/)?.[0]}`);
  assert.notEqual(result, "connection lost");
  assert.equal((await query("SELECT status FROM learned_faqs WHERE tenant_id=$1 AND id=$2", [tenant.id, rows[0].id])).rows[0].status, "approved");
});

test("six replicas migrating an empty database at once all succeed", async () => {
  const name = `${schema}_mig`;
  const url = await createSchema(name);
  try {
    const codes = await Promise.all(Array.from({ length: 6 }, () => new Promise<number | null>((ok) => {
      fork("test/stability-server.ts", ["db", "migrate"], { execArgv: ["--import", "tsx"], silent: true, env: { ...process.env, DATABASE_URL: url } }).once("exit", ok);
    })));
    assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
    const applied = await admin<{ n: number }>(`SELECT count(*)::int AS n FROM ${name}.schema_migrations`);
    assert.ok(applied[0].n >= 5);
  } finally {
    await dropSchema(name);
  }
});
