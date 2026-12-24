// Stability audit, in process: what Replyline guarantees under failure (plain tests) and what it does not yet
// Each test named [Rxx] reproduces a finding of docs/reliability-audit.md and checks its fix. A new finding goes in
// with `bug(...)`: a `todo` test that fails on purpose until the fix (STABILITY_STRICT=1 makes it count).
import { createSchema, dropSchema } from "./stability-env.js";
import { test, after, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { closeDb, migrate, query, withTx } from "../src/core/db.js";
import { config } from "../src/core/config.js";
import { createTenant, getTenant, rotateApiKey, updateSettings, type Tenant } from "../src/core/tenants.js";
import { addDocument, search, updateDocument } from "../src/core/knowledge.js";
import { answer, falseClaim } from "../src/core/agent.js";
import { exportConfig } from "../src/core/config-io.js";
import { messageText } from "../src/core/media.js";
import { checkModels, isModelOutage, isModelRefusal, transcribe } from "../src/core/llm.js";
import { monthUsage, withTenant } from "../src/core/budget.js";
import { ChatwootClient } from "../src/channels/chatwoot.js";
import { addTool, deleteTool, getTool, runTool } from "../src/core/tools.js";
import { checkFlow, extract, saveFlow } from "../src/core/flows.js";
import { claimDueTurns } from "../src/core/jobs.js";
import { redact } from "../src/core/learning.js";
import { createApp, handleEvent, receive, runQueuedTurn, verifyChatwootSignature } from "../src/channels/webhook.js";
import { gate, human, incoming, lastUserText, receipt, newId, startWorld, statusChanged, until, type Call } from "./stability-helpers.js";

await createSchema();
await migrate();
const world = await startWorld();
const app = createApp();
const slug = "stab";
let tenant: Tenant;
let apiKey: string;

const strict = process.env.STABILITY_STRICT === "1";
/** A test that documents a bug: it fails on today's code. */
const bug = (id: string, name: string, fn: (t: TestContext) => Promise<void>) => test(`[${id}] ${name}`, strict ? {} : { todo: id }, fn);

const refresh = async () => (tenant = await getTenant(slug));
const settings = async (patch: Record<string, unknown>) => {
  await updateSettings(slug, patch);
  await refresh();
};
/** Posts a webhook the way Chatwoot does. */
const post = (payload: unknown, t = tenant) => app.request(`/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
});
const api = async (body: unknown) => {
  const res = await app.request(`/v1/tenants/${slug}/messages`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};
/** Runs the worker by hand, as if the backoff or the lease had passed. */
async function drain(rounds = 1) {
  for (let i = 0; i < rounds; i++) {
    await query("UPDATE turn_jobs SET run_at = now() - interval '1 minute', locked_until = NULL");
    for (const job of await claimDueTurns(50, 0)) await runQueuedTurn(job).catch(() => {});
  }
}
const pendingTurns = async (conv: number) => (await query("SELECT version, attempts, last_error, run_at, locked_until FROM turn_jobs WHERE conversation_id=$1", [conv])).rows;
const unanswered = async (conv: number) => (await query("SELECT content FROM messages WHERE conversation_id=$1 AND role='customer' AND NOT handled", [conv])).rows.length;
const events = async (conv: number, kind: string) => (await query("SELECT detail FROM agent_events WHERE conversation_id=$1 AND kind=$2 ORDER BY id", [conv, kind])).rows.map((r) => r.detail);
const isReply = (conv: number) => (c: Call) => c.conv === conv && c.action === "messages" && c.body?.private === false;
const within = <T>(p: Promise<T>, ms: number): Promise<T | "late"> => Promise.race([p, new Promise<"late">((ok) => setTimeout(() => ok("late"), ms))]);
/** "where is my order N" makes the fake model call the lookup_order tool, which the test can hold: a turn caught in the middle. */
const ORDER = (n: number | string) => `where is my order ${n}`;
const holdOrder = (n: number | string) => {
  const g = gate();
  world.state.rule = async (c) => {
    if (c.url === `/biz/orders/${n}`) await g.open;
  };
  return g;
};

tenant = await createTenant({ slug, name: "Stability Store", chatwootUrl: world.base, accountId: 1, botToken: "tok" });
apiKey = await rotateApiKey(slug);
await addDocument(tenant.id, { title: "Shipping", content: "We ship to Canada and Mexico in 8 business days." });
const orderTool = {
  name: "lookup_order", description: "Order status", url: `${world.base}/biz/orders/{number}`,
  parameters: [{ name: "number", type: "string" as const, description: "Order number", required: true }],
};
await addTool(tenant.id, orderTool);
await addTool(tenant.id, { name: "make_booking", description: "Books a table", method: "POST", url: `${world.base}/biz/bookings` });
for (const flow of [
  { id: "parts", start: "a", keywords: ["parts"], nodes: { a: { type: "message", text: "part one", next: "b" }, b: { type: "message", text: "part two" } } },
  { id: "book", start: "t", keywords: ["book"], nodes: { t: { type: "tool", tool: "make_booking", var: "r", next: "ok" }, ok: { type: "message", text: "Booked!" } } },
  {
    id: "track", start: "q", keywords: ["track"], nodes: {
      q: { type: "ask", text: "Order number?", var: "n", validate: "number", error_text: "That is not a number.", next: "t" },
      t: { type: "tool", tool: "lookup_order", args: { number: "{{vars.n}}" }, var: "o", next: "s", on_error: "sorry" },
      s: { type: "message", text: "Order {{vars.n}}: {{vars.o.status}}" }, sorry: { type: "message", text: "The order system is down, try later." },
    },
  },
  { id: "mainmenu", start: "m", nodes: { m: { type: "menu", text: "Main menu", options: [{ label: "Ask", next: "ai" }] }, ai: { type: "agent", text: "Ask me" } } },
]) {
  const checked = checkFlow(flow);
  assert.deepEqual(checked.errors, []);
  await saveFlow(tenant.id, checked.flow!);
}
await refresh();

const defaults = { ...config };
afterEach(async () => {
  world.reset();
  Object.assign(config, defaults);
  await query("DELETE FROM turn_jobs");
});
after(async () => {
  await dropSchema();
  await closeDb();
  world.close();
});

// ------------------------------------------------------------------ what holds today

test("a webhook delivered five times at once is answered once", async () => {
  const payload = incoming(1, "do you ship to Canada?");
  const results = await Promise.all(Array.from({ length: 5 }, () => handleEvent(tenant, payload)));
  assert.equal(results.filter((r) => r.action === "answered").length, 1);
  assert.equal(world.replies(1).length, 1);
});

test("20 messages in 2 seconds on one conversation get one answer that covers all of them", async () => {
  await settings({ burst_seconds: 1 });
  for (let i = 0; i < 20; i++) {
    assert.equal((await post(incoming(2, `do you ship to Canada? ${i}`))).status, 200);
    await new Promise((ok) => setTimeout(ok, 90));
  }
  await until(() => world.replies(2).length > 0, 8000, "the answer");
  await new Promise((ok) => setTimeout(ok, 1500));
  await settings({ burst_seconds: null });
  assert.equal(world.replies(2).length, 1);
  assert.equal((await events(2, "answered"))[0].messages, 20);
  assert.equal(await unanswered(2), 0);
});

test("a person replying while the model thinks stops the bot's answer", async () => {
  const g = holdOrder(3);
  const turn = handleEvent(tenant, incoming(3, ORDER(3)));
  await world.seen((c) => c.url === "/biz/orders/3");
  await handleEvent(tenant, human(3, "Hi, Maria here, I'm on it"));
  g.release();
  assert.equal((await turn).action, "cancelled");
  assert.deepEqual(world.replies(3), []);
  assert.deepEqual(world.statuses(3), ["open"]);
});

test("many workers polling at once never take the same turn", async () => {
  for (let c = 0; c < 30; c++) await receive(tenant, incoming(400 + c, "do you ship to Canada?"));
  const claimed = (await Promise.all(Array.from({ length: 8 }, () => claimDueTurns(10, -1)))).flat();
  assert.equal(claimed.length, 30);
  assert.equal(new Set(claimed.map((j) => j.conversation_id)).size, 30);
});

test("tools that hang, before or after their headers, come back as an error in time", async () => {
  config.toolTimeoutMs = 300;
  const t = await getTool(tenant.id, "lookup_order");
  for (const outcome of [{ hang: true }, { hangBody: true }, { drop: true }]) {
    world.state.rule = () => outcome;
    const started = performance.now();
    assert.match(await runTool(t, { number: "5" }), /^Error: could not reach the API/);
    assert.ok(performance.now() - started < 1500);
  }
});

test("odd payloads never break the intake", async () => {
  const odd: unknown[] = [
    [], {}, { event: "message_created" }, { event: "message_created", conversation: null, id: 1 }, { event: null, conversation: { id: 9 } },
    incoming(6, "👩‍👩‍👧‍👦 مرحبا 你好 ‮reversed‬ ﷽"), incoming(6, "\ud83d half an emoji"), incoming(6, "x".repeat(20_000)),
    { ...incoming(6, ""), attachments: "nope" }, { ...incoming(6, ""), content: 12345 }, { ...incoming(6, "hi"), sender: null },
    { ...incoming(6, ""), attachments: [{ file_type: "location" }, { file_type: "image", data_url: "::not a url::" }, {}] },
  ];
  for (const p of odd) assert.equal((await post(p)).status, 200, JSON.stringify(p).slice(0, 80));
  for (const raw of ["", "null", "\"text\"", "{", "[1"]) {
    const res = await app.request(`/webhooks/chatwoot/${slug}?secret=${tenant.webhook_secret}`, { method: "POST", body: raw });
    assert.ok(res.status === 400, `${raw} → ${res.status}`);
  }
  // Some arrive while the previous turn runs; the worker, which this file drives by hand, answers those.
  await until(async () => { await drain(); return (await unanswered(6)) === 0; }, 8000, "every odd message answered");
});

test("signed webhooks tolerate up to 5 minutes of clock skew, in both directions", () => {
  const now = Date.now();
  const check = (skewSeconds: number) => {
    const ts = String(Math.floor(now / 1000) + skewSeconds);
    return verifyChatwootSignature("k", "{}", ts, `sha256=${createHmac("sha256", "k").update(`${ts}.{}`).digest("hex")}`, now);
  };
  assert.deepEqual([-290, -60, 0, 60, 290].map(check), [true, true, true, true, true]);
  assert.deepEqual([-310, 310].map(check), [false, false]);
});

test("a model that returns 429, 500 or hangs delays the answer; the customer still gets it", async () => {
  Object.assign(config, { llmProvider: "openai", openaiBaseUrl: `${world.base}/openai`, llmTimeoutMs: 1000 });
  let outage: "429" | "hang" | "none" = "429";
  let calls = 0;
  world.state.rule = (c) => {
    if (c.action !== "responses") return;
    calls++;
    if (outage === "429") return { status: 429, json: { error: { message: "slow down", type: "rate_limit", code: "x", param: null } } };
    if (outage === "hang") return { hang: true };
  };
  assert.equal((await handleEvent(tenant, incoming(7, "do you ship to Canada?"))).action, "failed");
  outage = "hang";
  await drain();
  outage = "none";
  await drain();
  assert.ok(calls >= 3);
  assert.equal(world.replies(7).length, 1);
  assert.match(world.replies(7)[0], /^model answer to: do you ship to Canada\?/);
});

test("a flow abandoned for longer than the timeout starts over instead of taking an old answer", async () => {
  await settings({ entry_flow: "track" });
  await handleEvent(tenant, incoming(8, "hi"));
  await query("UPDATE flow_sessions SET updated_at = now() - interval '25 hours' WHERE conversation_id=8");
  await handleEvent(tenant, incoming(8, "4521"));
  await settings({ entry_flow: null });
  assert.deepEqual(world.replies(8), ["Order number?", "Order number?"]);
});

test("dropped database connections in the middle of a turn do not stop or repeat the answer", async () => {
  const g = holdOrder(9);
  const turn = handleEvent(tenant, incoming(9, ORDER(9)));
  await world.seen((c) => c.url === "/biz/orders/9");
  // Every connection of this process except the one running this query, the advisory lock included.
  await query(`SELECT pg_terminate_backend(a.pid) FROM pg_stat_activity a
    WHERE a.pid <> pg_backend_pid() AND a.usename = current_user AND a.datname = current_database()
      AND a.pid IN (SELECT pid FROM pg_locks WHERE locktype = 'advisory')`);
  g.release();
  await turn;
  await drain();
  assert.equal(world.replies(9).length, 1);
});

// ------------------------------------------------------------------ lost messages

test("a failure between storing the message and creating its turn does not lose the message", async () => {
  await query("CREATE SEQUENCE IF NOT EXISTS fail_seq");
  await query(`CREATE OR REPLACE FUNCTION fail_first() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF nextval('fail_seq') = 1 THEN RAISE EXCEPTION 'the process or the database died here'; END IF; RETURN NEW; END $$`);
  await query("CREATE TRIGGER fail_first BEFORE INSERT ON turn_jobs FOR EACH ROW EXECUTE FUNCTION fail_first()");
  try {
    const payload = incoming(20, "do you ship to Canada?");
    assert.equal((await post(payload)).status, 500, "Chatwoot sees the failure...");
    assert.equal((await post(payload)).status, 200, "...and retries");
    await new Promise((ok) => setTimeout(ok, 300));
    await drain();
    assert.equal(world.replies(20).length, 1, "the customer gets an answer");
  } finally {
    await query("DROP TRIGGER fail_first ON turn_jobs");
  }
});

test("[R02] a Chatwoot outage longer than the retries does not drop the conversation", async () => {
  world.state.rule = (c) => (c.conv === 21 ? { status: 503 } : undefined);
  await handleEvent(tenant, incoming(21, "do you ship to Canada?"));
  await drain(2);
  // Chatwoot is back.
  const seen = world.calls.length;
  world.state.rule = undefined;
  await drain(3);
  const later = world.calls.slice(seen).filter((c) => c.conv === 21);
  assert.ok(later.some((c) => isReply(21)(c) || c.action === "toggle_status"), "nobody ever answers: not the bot, not a person");
});

test("[R03] a new message is not lost when the previous turn was cancelled and its row reused", async () => {
  const g = holdOrder(22);
  const first = handleEvent(tenant, incoming(22, ORDER(22)));
  await world.seen((c) => c.url === "/biz/orders/22");
  // The agent resolves it while the model thinks, and the customer writes again: a new turn, again with version 0.
  await handleEvent(tenant, statusChanged(22, "resolved"));
  const second = handleEvent(tenant, incoming(22, "do you ship to Canada?"));
  await until(async () => (await pendingTurns(22)).length === 1);
  g.release();
  await Promise.all([first, second]);
  await drain();
  assert.ok(world.replies(22).some((r) => /Canada/.test(r)), `the second message never got an answer: ${JSON.stringify(world.replies(22))}`);
});

test("a voice note that arrives while the previous one is being transcribed is also understood", async () => {
  const g = gate();
  world.state.rule = async (c) => {
    if (c.action === "one.ogg") {
      await g.open;
      return { text: "do you ship to Canada?" };
    }
    if (c.action === "two.ogg") return { text: "and do you ship to Mexico?" };
  };
  const voice = (name: string) => ({ attachments: [{ file_type: "audio", data_url: `${world.base}/media/${name}` }] });
  const first = handleEvent(tenant, incoming(23, "", voice("one.ogg")));
  await world.seen((c) => c.action === "one.ogg");
  await handleEvent(tenant, incoming(23, "", voice("two.ogg")));
  g.release();
  await first;
  await drain();
  const asked = (await events(23, "answered")).map((e) => e.question).join("\n");
  assert.match(asked, /Canada/);
  assert.match(asked, /Mexico/, "the second voice note was marked as answered while it was still empty text");
});

test("[R05] the HTTP API returns the answer again when the app did not get the first response", async () => {
  const body = { conversation_id: "lost-response", message: { id: "m1", text: "do you ship to Canada?" } };
  const first = await api(body);
  assert.equal(first.body.replies.length, 1);
  // The app timed out, or the server died right before answering: it sends the same id again, as the README asks.
  const again = await api(body);
  assert.deepEqual(again.body.replies, first.body.replies, "the reply is gone for good");
});

test("[R06] an emoji cut by the event log does not turn an answer into an error", async () => {
  // redact(question).slice(0, 500) leaves half an emoji, and jsonb rejects it after the answer was already marked as given.
  const r = await api({ conversation_id: "emoji", message: { id: "e1", text: `${"do you ship to Canada? ".padEnd(499, ".")}😀` } });
  assert.equal(r.status, 200);
  assert.equal(r.body.replies.length, 1);
});

test("[R06] an emoji cut by the event log does not repeat the answer in Chatwoot", async () => {
  // The event is part of the statement that saves the answer: when it fails, the turn retries after the customer got the answer.
  await handleEvent(tenant, incoming(80, `${"do you ship to Canada? ".padEnd(499, ".")}😀`));
  await drain(3);
  assert.equal(world.replies(80).length, 1, `the customer got ${world.replies(80).length} messages`);
});

test("[R07] the turn exists until the handoff after the last attempt is done", async () => {
  const g = gate();
  world.state.rule = async (c) => {
    if (c.conv !== 26) return;
    if (c.action === "messages") return { status: 500 };
    if (c.action === "toggle_status") await g.open;
  };
  await handleEvent(tenant, incoming(26, "do you ship to Canada?"));
  await drain();
  const last = drain();
  await world.seen((c) => c.conv === 26 && c.action === "toggle_status");
  const rows = await pendingTurns(26);
  g.release();
  await last;
  assert.equal(rows.length, 1, "a crash at this point leaves no turn, no answer and no person");
});

test("[R08] the bot's own handoff does not cancel its retry", async () => {
  let failed = false;
  world.state.rule = async (c) => {
    if (c.conv !== 27) return;
    // Chatwoot tells the bot about the status change it just made.
    if (c.action === "toggle_status") await handleEvent(tenant, statusChanged(27, "open"));
    if (c.action === "messages" && !failed) {
      failed = true;
      return { status: 500 };
    }
  };
  await handleEvent(tenant, incoming(27, "I want to talk to a human"));
  await drain(2);
  assert.equal(world.replies(27).length, 2, "the customer is never told that a person will reply (the failed try is the only one)");
  assert.equal(world.notes(27).length, 1, "and the agents never get the note with the reason");
});

test("[R09] a burst longer than the history window is answered completely", async () => {
  for (let i = 0; i < 40; i++) await receive(tenant, incoming(28, `do you ship to Canada? ${i}`));
  await drain(3);
  assert.equal(await unanswered(28), 0);
});

test("[R10] a NUL character does not make a message impossible to store", async () => {
  assert.equal((await post(incoming(29, "do you ship\u0000 to Canada?"))).status, 200);
});

test("[R11] one transient download error does not discard a voice note", async () => {
  let n = 0;
  world.state.rule = (c) => (c.action === "blip.ogg" && n++ === 0 ? { status: 503 } : undefined);
  await handleEvent(tenant, incoming(30, "", { attachments: [{ file_type: "audio", data_url: `${world.base}/media/blip.ogg` }] }));
  await drain(2);
  const { rows } = await query("SELECT content FROM messages WHERE conversation_id=30 AND role='customer'");
  assert.match(rows[0].content, /transcript of blip/);
});

// ------------------------------------------------------------------ duplicates

test("[R12] an answer Chatwoot accepted but whose response was lost is not sent again", async () => {
  // A proxy timeout: the message is created and delivered, the response is a 502. Chatwoot also reports
  // the new message to the bot's webhook, which is how Replyline can know that it arrived.
  world.state.rule = async (c) => {
    if (!isReply(40)(c)) return;
    await handleEvent(tenant, receipt(c));
    return { status: 502 };
  };
  await handleEvent(tenant, incoming(40, "do you ship to Canada?"));
  await drain(2);
  const answers = world.replies(40).filter((r) => /Canada/.test(r));
  assert.equal(answers.length, 1, `the customer got the same answer ${answers.length} times`);
});

test("[R13] a retry continues after the messages that were already delivered", async () => {
  let failed = false;
  world.state.rule = (c) => {
    if (isReply(41)(c) && c.body.content === "part two" && !failed) {
      failed = true;
      return { status: 500 };
    }
  };
  await handleEvent(tenant, incoming(41, "parts"));
  await drain();
  assert.equal(world.replies(41).filter((r) => r === "part one").length, 1);
});

test("[R14] a retry does not repeat a tool call that changes the business's data", async () => {
  let failed = false;
  world.state.rule = (c) => {
    if (isReply(42)(c) && !failed) {
      failed = true;
      return { status: 500 };
    }
  };
  await handleEvent(tenant, incoming(42, "book"));
  await drain();
  const bookings = world.calls.filter((c) => c.url === "/biz/bookings");
  assert.equal(bookings.length, 1, `${bookings.length} bookings for one request`);
});

// ------------------------------------------------------------------ after a person took over

test("[R15] an agent who answers with a photo or a voice note also takes over", async () => {
  const g = holdOrder(50);
  const turn = handleEvent(tenant, incoming(50, ORDER(50)));
  await world.seen((c) => c.url === "/biz/orders/50");
  await handleEvent(tenant, human(50, null, { attachments: [{ file_type: "image", data_url: `${world.base}/media/receipt.jpg` }] }));
  g.release();
  await turn;
  assert.deepEqual(world.replies(50), []);
});

test("[R16] a late webhook of a message the agent already answered does not wake the bot", async () => {
  const question = incoming(51, "do you ship to Canada?");
  // Chatwoot retries or reorders webhooks: the agent's reply (a higher message id) arrives first.
  await handleEvent(tenant, human(51, "Yes, we do"));
  await handleEvent(tenant, question);
  assert.deepEqual(world.replies(51), []);
});

test("[R17] a takeover holds even when Chatwoot could not move the conversation to Open", async () => {
  world.state.rule = (c) => (c.conv === 52 && c.action === "toggle_status" ? { status: 500 } : undefined);
  await handleEvent(tenant, human(52, "Hi, Maria here"));
  await handleEvent(tenant, incoming(52, "do you ship to Canada?"));
  assert.deepEqual(world.replies(52), [], "the bot talks over the agent");
});

test("a takeover leaves the tenant's note once, and Pending gives the conversation back", async () => {
  await updateSettings(tenant.slug, { takeover_note: "Mark as pending to give it back" });
  const t = await getTenant(tenant.slug);
  try {
    await handleEvent(t, human(54, "Hi, Maria here"));
    assert.deepEqual(world.statuses(54), ["open"]);
    assert.deepEqual(world.notes(54).map((n) => n.body.content), ["Mark as pending to give it back"]);
    // The conversation is Open now: her next replies do not repeat the note.
    const more = human(54, "one more thing");
    more.conversation.status = "open";
    await handleEvent(t, more);
    assert.equal(world.notes(54).length, 1);
    await handleEvent(t, incoming(54, "do you ship to Canada?"));
    assert.deepEqual(world.replies(54), []);
    await handleEvent(t, statusChanged(54, "pending"));
    await handleEvent(t, incoming(54, "do you ship to Canada?"));
    assert.equal(world.replies(54).length, 1);
  } finally { await updateSettings(tenant.slug, { takeover_note: null }); }
});

test("[R18] in the HTTP API, an agent taking over while the model thinks stops the bot", async () => {
  const g = holdOrder(53);
  const turn = api({ conversation_id: "takeover", message: { id: "t1", text: ORDER(53) } });
  await world.seen((c) => c.url === "/biz/orders/53");
  assert.equal((await api({ conversation_id: "takeover", role: "agent", message: { text: "Maria here" } })).body.status, "human");
  g.release();
  const { body } = await turn;
  assert.deepEqual(body.replies, []);
  assert.equal(body.status, "human");
});

test("[R19] an agent who steps in between two messages of a flow stops the second one", async () => {
  const g = gate();
  world.state.rule = async (c) => {
    if (isReply(54)(c) && c.body.content === "part one") await g.open;
  };
  const turn = handleEvent(tenant, incoming(54, "parts"));
  await world.seen(isReply(54));
  await handleEvent(tenant, human(54, "Maria here"));
  g.release();
  await turn;
  assert.deepEqual(world.replies(54), ["part one"]);
});

// ------------------------------------------------------------------ stuck or slow

test("[R20] a failed turn with a newer message waits for the backoff, not for the whole lease", async () => {
  const g = gate();
  world.state.rule = async (c) => {
    if (c.url === "/biz/orders/60") await g.open;
    if (isReply(60)(c)) return { status: 500 };
  };
  const first = handleEvent(tenant, incoming(60, ORDER(60)));
  await world.seen((c) => c.url === "/biz/orders/60");
  await handleEvent(tenant, incoming(60, "hello?"));
  g.release();
  await first;
  const [row] = await pendingTurns(60);
  const wait = row.locked_until ? (new Date(row.locked_until).getTime() - Date.now()) / 1000 : 0;
  assert.ok(wait < 31, `nobody can answer for another ${Math.round(wait)} s`);
});

test("[R21] one busy conversation in the HTTP API does not stop the other ones", async () => {
  const g = holdOrder(61);
  const flood = Array.from({ length: 25 }, (_, i) => api({ conversation_id: "flood", message: { id: `f${i}`, text: ORDER(61) } }));
  await world.seen((c) => c.url === "/biz/orders/61");
  await new Promise((ok) => setTimeout(ok, 300));
  const other = handleEvent(tenant, incoming(61, "do you ship to Canada?"));
  const result = await within(other, 3000);
  g.release();
  await Promise.all([...flood, other]);
  assert.notEqual(result, "late", "every lock connection is waiting for the same conversation");
});

test("[R22] a turn that cannot even start leaves an error and ends with a person, instead of spinning forever", async () => {
  const bare = await createTenant({ slug: "no-token", name: "Webhook pasted, token not set yet" });
  assert.equal((await post(incoming(62, "hi"), bare)).status, 200);
  await new Promise((ok) => setTimeout(ok, 100));
  await drain(4);
  const [row] = await pendingTurns(62);
  assert.ok(!row || row.last_error, `attempt ${row?.attempts} and still no error event, no retry limit and no person`);
});

test("[R23] a turn that keeps killing the process ends with a person", async () => {
  await receive(tenant, incoming(63, "do you ship to Canada?"));
  // Every claim died before failTurn could run (out of memory, a blocked event loop, kill -9).
  await query("UPDATE turn_jobs SET attempts = 50, locked_until = now() - interval '1 minute', run_at = now() - interval '1 hour' WHERE conversation_id=63");
  for (const job of await claimDueTurns(5, 0)) await runQueuedTurn(job);
  assert.deepEqual(world.statuses(63), ["open"], "attempt 51 runs as if it were the first");
});

test("[R24] a very long message does not freeze the process for everyone", async () => {
  const started = performance.now();
  const long = "a".repeat(60_000);
  assert.equal(redact(long), long.slice(0, 2_000));
  const ms = performance.now() - started;
  assert.ok(ms < 100, `the event loop was blocked for ${Math.round(ms)} ms by 60,000 characters (Chatwoot accepts 150,000: 6 times longer)`);
  assert.equal(extract(long, "email"), null);
  assert.equal(extract(long, { pattern: ".+" })?.length, 1_000);
});

test("[R25] a stalled embedding request times out and the turn uses full text", async () => {
  Object.assign(config, { llmProvider: "openai", embeddingProvider: "openai", openaiBaseUrl: `${world.base}/openai`, llmTimeoutMs: 500 });
  const g = gate();
  world.state.rule = async (c) => {
    if (c.action === "embeddings") await g.open;
  };
  const turn = handleEvent(tenant, incoming(65, "what about hanging embeddings? OR Canada"));
  const result = await within(turn, 3000);
  g.release();
  await turn;
  assert.notEqual(result, "late", "the turn holds its lock, its lease and a database connection until the socket gives up (5 minutes)");
  assert.equal(world.replies(65).length, 1);
  assert.ok(world.calls.some((c) => c.action === "embeddings"));
  assert.match(JSON.stringify(world.calls.find((c) => c.action === "responses")?.body.input), /8 business days/);
});

test("[R26] a customer who keeps writing still gets an answer", async () => {
  await receive(tenant, incoming(66, "hi"));
  await query("UPDATE turn_jobs SET created_at = now() - interval '2 minutes' WHERE conversation_id=66");
  await receive({ ...tenant, settings: { ...tenant.settings, burst_seconds: 4 } }, incoming(66, "are you there?"));
  const { rows } = await query("SELECT extract(epoch FROM run_at - now())::float AS wait FROM turn_jobs WHERE conversation_id=66");
  assert.ok(rows[0].wait < 1, "two minutes after the first message, every new one still postpones the answer");
});

test("[R27] a turn that is still running is not claimed again when its lease ends", async () => {
  config.turnLeaseSeconds = 1;
  const g = holdOrder(67);
  const turn = handleEvent(tenant, incoming(67, ORDER(67)));
  await world.seen((c) => c.url === "/biz/orders/67");
  await new Promise((ok) => setTimeout(ok, 1200));
  const again = await claimDueTurns(5, 0);
  g.release();
  await turn;
  assert.equal(again.length, 0, "a second worker takes the turn and blocks a slot and a lock connection on it");
});

// ------------------------------------------------------------------ answered wrongly

test("[R28] in a flow, an answer followed by \"thanks\" is still the answer", async () => {
  await handleEvent(tenant, incoming(70, "track"));
  await receive(tenant, incoming(70, "4521"));
  await receive(tenant, incoming(70, "please"));
  await drain();
  assert.equal(world.replies(70).at(-1), "Order 4521: in transit");
});

test("[R29] messages of a burst are read in the order the customer wrote them", async () => {
  const a = incoming(71, "do you ship to Canada");
  const b = incoming(71, "no, I mean Mexico");
  await receive(tenant, b);
  await receive(tenant, a);
  await drain();
  assert.equal((await events(71, "answered"))[0].question, "do you ship to Canada\nno, I mean Mexico");
});

test("[R30] a menu tapped in the web widget keeps the customer's contact data", async () => {
  // message_updated carries the bot's own message: its sender is the bot, the customer is in conversation.meta.
  const intake = await receive(tenant, {
    event: "message_updated", id: newId(), message_type: "outgoing", content: "Main menu", sender: { id: 1, name: "Replyline", type: "agent_bot" },
    content_attributes: { submitted_values: [{ title: "Ask", value: "Ask" }] },
    conversation: { id: 72, status: "pending", channel: "Channel::WebWidget", meta: { sender: { id: 7, name: "Ana", phone_number: "+573001112233" } } },
  });
  assert.equal(intake.kind, "turn");
  assert.deepEqual(intake.kind === "turn" && [intake.context.contact?.name, intake.context.contact?.phone], ["Ana", "+573001112233"]);
});

test("[R31] a conversation active in agent mode does not fall back to the menu after a day", async () => {
  await settings({ entry_flow: "mainmenu" });
  await handleEvent(tenant, incoming(73, "hi"));
  await handleEvent(tenant, incoming(73, "1"));
  // A chat that goes on: a question 23 hours after entering agent mode, and another one 2 hours later.
  const hoursPass = (h: number) => query("UPDATE flow_sessions SET updated_at = updated_at - make_interval(hours => $1) WHERE conversation_id=73", [h]);
  await hoursPass(23);
  await handleEvent(tenant, incoming(73, "do you ship to Canada?"));
  await hoursPass(2);
  await handleEvent(tenant, incoming(73, "do you ship to Mexico?"));
  await settings({ entry_flow: null });
  const last = world.replies(73).slice(-2);
  assert.match(last[0], /^From our information/);
  assert.match(last[1], /^From our information/, "two hours after the last answer, the customer asked a question and got the menu");
});

test("[R32] labels added in Chatwoot after the webhook survive the handoff", async () => {
  await settings({ handoff_labels: ["bot-handoff"] });
  world.state.rule = (c) => (c.action === "labels" && c.method === "GET" ? { json: { payload: ["vip"] } } : undefined);
  // The webhook carried no labels; an automation added "vip" while the model was thinking.
  await handleEvent(tenant, incoming(74, "I want to talk to a human"));
  await settings({ handoff_labels: null });
  const sent = world.calls.find((c) => c.conv === 74 && c.action === "labels" && c.method === "POST")!;
  assert.deepEqual([...sent.body.labels].sort(), ["bot-handoff", "vip"]);
});

test("[R33] an old message that a resolved conversation left unanswered is not answered days later", async () => {
  await receive(tenant, incoming(75, "my payment failed"));
  await handleEvent(tenant, statusChanged(75, "open"));
  await handleEvent(tenant, statusChanged(75, "resolved"));
  await handleEvent(tenant, incoming(75, "do you ship to Canada?"));
  assert.equal((await events(75, "answered"))[0]?.messages, 1);
});

test("[R34] a flow whose tool was deleted follows on_error", async () => {
  await handleEvent(tenant, incoming(76, "track"));
  await deleteTool(tenant.id, "lookup_order");
  try {
    await handleEvent(tenant, incoming(76, "4521"));
    assert.equal(world.replies(76).at(-1), "The order system is down, try later.");
  } finally {
    await addTool(tenant.id, orderTool);
  }
});

test("[R35] a huge message is cut before it reaches the embeddings model", async () => {
  Object.assign(config, { llmProvider: "openai", embeddingProvider: "openai", openaiBaseUrl: `${world.base}/openai` });
  // Words, so the redaction regex (R24) stays fast here.
  await handleEvent(tenant, incoming(77, "do you ship to Canada? ".repeat(2500)));
  const sent = world.calls.find((c) => c.action === "embeddings")!;
  assert.equal([sent.body.input].flat()[0], "do you ship to Canada? ".repeat(2500).trim().slice(-8_000));
  const current = "words ".repeat(5_000) + "newest";
  await answer(tenant, [{ role: "user", content: "prior ".repeat(1_000) }], current);
  const { input } = world.calls.filter((c) => c.action === "responses").at(-1)!.body;
  assert.equal(lastUserText({ input }), current.slice(-20_000));
  assert.equal(lastUserText({ input: input.slice(0, -1) }), "prior ".repeat(1_000).slice(-4_000));
});

test("[R36] a conversation resolved twice at once is learned once", async () => {
  await handleEvent(tenant, incoming(78, "do you ship to Canada?", {}, { status: "open" }));
  await handleEvent(tenant, human(78, "Yes, in 8 days"));
  await Promise.all([handleEvent(tenant, statusChanged(78, "resolved")), handleEvent(tenant, statusChanged(78, "resolved"))]);
  const { rows } = await query("SELECT count(*)::int AS n FROM learned_faqs WHERE conversation_id=78");
  assert.equal(rows[0].n, 1);
});

test("[R11] media retries only temporary failures and only when another attempt is available", async () => {
  const payload = { attachments: [{ file_type: "audio", data_url: `${world.base}/media/retry.ogg` }] };
  for (const status of [408, 429, 503]) {
    world.state.rule = () => ({ status });
    await assert.rejects(messageText(payload, { finalAttempt: false }), new RegExp(`download returned ${status}`));
    assert.match((await messageText(payload, { finalAttempt: true })).text, /could not be processed/);
    assert.match((await messageText(payload)).text, /could not be processed/);
  }
  world.state.rule = () => ({ status: 404 });
  assert.match((await messageText(payload, { finalAttempt: false })).text, /could not be processed/);
  world.state.rule = undefined;
  assert.match((await messageText(payload, { finalAttempt: false })).text, /transcript of retry/);
});

test("[R25] a stalled transcription times out and can be retried", async () => {
  Object.assign(config, { transcriptionProvider: "openai", openaiBaseUrl: `${world.base}/openai`, llmTimeoutMs: 300 });
  const payload = { attachments: [{ file_type: "audio", data_url: `${world.base}/media/slow.ogg` }] };
  world.state.rule = (c) => c.action === "transcriptions" ? { delayMs: 2_000, json: { text: "late" } } : undefined;
  const started = performance.now();
  await assert.rejects(messageText(payload, { finalAttempt: false }), /timeout|timed out|aborted/i);
  assert.ok(performance.now() - started < 1_500);
  assert.ok(world.calls.some((c) => c.action === "transcriptions"));
});

test("[R32] only an access refusal permits writing from the webhook snapshot", async () => {
  const client = new ChatwootClient(tenant);
  world.state.rule = (c) => c.method === "GET" ? { status: 403 } : undefined;
  await client.updateLabels(81, ["new"], ["remove"], ["old", "remove"]);
  await client.setConversationAttributes(81, { order: 1 }, { tier: "gold" });
  assert.deepEqual(world.calls.filter((c) => c.method === "POST").map((c) => c.body), [
    { labels: ["old", "new"] }, { custom_attributes: { tier: "gold", order: 1 } },
  ]);
  world.reset();
  world.state.rule = () => ({ status: 503 });
  await assert.rejects(client.updateLabels(81, ["new"], [], ["old"]), /503/);
  assert.ok(world.calls.every((c) => c.method === "GET"));
});

test("[R38] losing an idle transaction client preserves the first failure and the pool recovers", async () => {
  const original = new Error("indexing failed");
  await assert.rejects(withTx(async (client) => {
    const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
    const disconnected = new Promise<void>((resolve) => client.once("error", () => resolve()));
    await query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
    assert.notEqual(await within(disconnected, 3_000), "late");
    throw original;
  }), (error) => error === original);
  assert.equal(await withTx(async (c) => (await c.query("SELECT 1 AS n")).rows[0].n), 1);
});

test("[R38] a concurrent edit during embedding cannot leave stale chunks", async () => {
  const doc = await addDocument(tenant.id, { title: "Stock", content: "In stock" });
  Object.assign(config, { embeddingProvider: "openai", openaiBaseUrl: `${world.base}/openai` });
  const g = gate();
  world.state.rule = async (c) => { if (c.action === "embeddings") await g.open; };
  const stale = updateDocument(tenant.id, doc.id, { content: "Sold out" });
  try {
    await world.seen((c) => c.action === "embeddings");
    Object.assign(config, { embeddingProvider: "fake" });
    assert.notEqual(await within(updateDocument(tenant.id, doc.id, { title: "Inventory" }), 3_000), "late");
  } finally { g.release(); }
  await assert.rejects(stale, /changed during indexing/);
  const result = await query("SELECT content FROM chunks WHERE tenant_id=$1 AND document_id=$2", [tenant.id, doc.id]);
  assert.deepEqual(result.rows, [{ content: "Inventory\nIn stock" }]);
});

test("[R42] vector search fills all 40 slots even when another tenant owns the nearest vectors", async () => {
  const large = await createTenant({ slug: "catalog", name: "Large catalog" });
  const doc = await addDocument(large.id, { title: "Catalog", content: "" });
  const other = await addDocument(tenant.id, { title: "Other", content: "" });
  // The fake OpenAI endpoint returns [1,0,...]. The first 150 neighbors all fail the tenant filter.
  await query(`INSERT INTO chunks (tenant_id, document_id, position, content, embedding, tsv)
    SELECT CASE WHEN i <= 150 THEN $1::uuid ELSE $2::uuid END,
           CASE WHEN i <= 150 THEN $3::uuid ELSE $4::uuid END, i, 'item ' || i,
           (ARRAY[1.0, i / 1000.0]::real[] || array_fill(0::real, ARRAY[$5::int - 2]))::vector, ''::tsvector
    FROM generate_series(1,8150) i`, [tenant.id, large.id, other.id, doc.id, config.embeddingDim]);
  // Both statistics matter. With default document counts the planner may skip HNSW entirely.
  await query("ANALYZE chunks; ANALYZE documents");
  Object.assign(config, { embeddingProvider: "openai", openaiBaseUrl: `${world.base}/openai` });
  const hits = await search(large.id, "vectoronly", 40);
  assert.equal(hits.length, 40);
  assert.ok(hits.every((h) => h.document_id === doc.id));
});

test("[R44] /ready reports the queue, for monitoring", async () => {
  await receive(tenant, incoming(90, "do you ship to Canada?"));
  const res = await app.request("/ready");
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.ok, true);
  assert.ok(body.queue.pending >= 1);
  assert.equal(typeof body.queue.oldest_seconds, "number");
});

test("a message that arrives while a saved answer waits for its retry gets its own answer", async () => {
  let failed = false;
  world.state.rule = (c) => {
    if (isReply(91)(c) && !failed) {
      failed = true;
      return { status: 500 };
    }
  };
  assert.equal((await handleEvent(tenant, incoming(91, "do you ship to Canada?"))).action, "failed");
  // The customer writes again before the retry: the saved plan answers the first message only.
  await receive(tenant, incoming(91, "and to Mexico?"));
  await drain(2);
  assert.equal(await unanswered(91), 0, "the second message was dropped with the first turn");
  assert.ok(world.replies(91).some((r) => /Mexico/.test(r)));
});

const NO_CREDIT = { status: 429, json: { error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", code: "insufficient_quota", param: null } } };

test("a provider that refuses the account hands the conversation to a person on the first attempt", async () => {
  Object.assign(config, { llmProvider: "openai", openaiBaseUrl: `${world.base}/openai` });
  const refusals = [
    NO_CREDIT,
    { status: 401, json: { error: { message: "Incorrect API key provided", type: "invalid_request_error", code: "invalid_api_key", param: null } } },
    { status: 404, json: { error: { message: "The model has been shut down", type: "invalid_request_error", code: "model_not_found", param: null } } },
  ];
  for (const [i, refusal] of refusals.entries()) {
    const conv = 900 + i;
    world.state.rule = (c) => c.action === "responses" ? refusal : undefined;
    const out = await handleEvent(tenant, incoming(conv, "do you ship to Canada?"));
    assert.deepEqual([out.action, out.retry], ["failed", false]);
    assert.deepEqual(world.statuses(conv), ["open"]);
    assert.equal(world.replies(conv).length, 1);
    assert.ok(world.calls.some((c) => c.action === "responses"));
    assert.match(world.notes(conv)[0].body.content, /AI provider refused the request/);
  }
});

test("reasoning effort and the output cap reach the model, and an answer cut short is reported as such", async () => {
  Object.assign(config, { llmProvider: "openai", openaiBaseUrl: `${world.base}/openai`, reasoningEffort: "low" });
  world.state.rule = (c) => c.action === "responses" ? { json: {
    id: "r1", object: "response", created_at: 1, model: "m", status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
    output: [{ type: "reasoning", id: "rs1", summary: [] }], usage: { input_tokens: 1, output_tokens: 1 },
  } } : undefined;
  const reply = await answer(tenant, [], "do you ship to Canada?");
  const { body } = world.calls.find((c) => c.action === "responses")!;
  assert.equal(body.reasoning.effort, "low");
  assert.equal(body.max_output_tokens, config.maxOutputTokens);
  assert.ok(reply.kind === "handoff" && /MAX_OUTPUT_TOKENS/.test(reply.reason));
});

test("Cloudflare answers, embeds and transcribes, and its used-up allowance is not taken for an outage", async () => {
  process.env.CLOUDFLARE_API_TOKEN = "cf-token";
  Object.assign(config, {
    llmProvider: "cloudflare", embeddingProvider: "cloudflare", transcriptionProvider: "cloudflare", reasoningEffort: "",
    cloudflareAccountId: "acc", cloudflareApiUrl: `${world.base}/cf`, llmModel: "@cf/chat", embeddingModel: "@cf/embed", imageModel: "@cf/eyes", transcriptionModel: "@cf/voice",
  });
  world.state.rule = (c) => {
    if (c.url === "/cf/accounts/acc/ai/v1/chat/completions") return { json: {
      id: "c1", object: "chat.completion", created: 1, model: "m", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Yes, in 8 days" } }],
    } };
    if (c.url === "/cf/accounts/acc/ai/v1/embeddings") return { json: {
      object: "list", model: "m", usage: { prompt_tokens: 1, total_tokens: 1 },
      data: [{ object: "embedding", index: 0, embedding: Array(config.embeddingDim).fill(0.1) }],
    } };
    if (c.url === "/cf/accounts/acc/ai/run/@cf/voice") return { json: { success: true, errors: [], result: { text: " hola ", transcription_info: { duration: 90 } } } };
  };
  assert.deepEqual((await checkModels()).map((c) => [c.setting, c.error]), [["LLM_MODEL", undefined], ["IMAGE_MODEL", undefined], ["EMBEDDING_MODEL", undefined], ["TRANSCRIPTION_MODEL", undefined]]);
  assert.equal((await answer(tenant, [], "do you ship to Canada?")).text, "Yes, in 8 days");
  assert.equal(await transcribe(new TextEncoder().encode("ogg")), "hola");
  const voice = world.calls.filter((c) => c.url.includes("/ai/run/")).at(-1)!;
  const spent = await monthUsage(tenant.id);
  await updateSettings(slug, { budget: { transcription_usd_per_minute: 0.0005 } });
  await withTenant(await refresh(), () => transcribe(new TextEncoder().encode("ogg")));
  const now = await monthUsage(tenant.id);
  assert.deepEqual([now.calls - spent.calls, now.audio_seconds - spent.audio_seconds, now.tokens - spent.tokens], [1, 90, 0]);
  assert.equal(Math.round((now.usd - spent.usd) * 1e6), 750, "a minute and a half at the price per minute");
  // A used-up budget stops the answers, not the understanding of a voice note.
  await settings({ budget: { monthly_tokens: 1 } });
  assert.equal(await withTenant(tenant, () => transcribe(new TextEncoder().encode("ogg"))), "hola");
  await settings({ budget: null });
  assert.equal(Buffer.from(voice.body.audio, "base64").toString(), "ogg");

  // A context tool is read before the model answers; the model is not offered it, and the message that calls a tool has text (Workers AI rejects null).
  await addTool(tenant.id, { name: "customer_card", description: "The customer's allergies", method: "POST", url: `${world.base}/biz/bookings`, context: true, parameters: [{ name: "phone", type: "string", description: "phone", required: true, from: "contact.phone" }] });
  const plain = world.state.rule;
  let chats = 0;
  world.state.rule = (c) => !c.url.endsWith("/chat/completions") || chats++ ? plain(c) : { json: {
    id: "c2", object: "chat.completion", created: 1, model: "m", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "lookup_order", arguments: '{"number":"1"}' } }] } }],
  } };
  const seen = world.calls.length;
  const reply = await answer(tenant, [], "do you ship to Canada?", { tool: { "contact.phone": "+15550001" } });
  const chat = world.calls.slice(seen).filter((c) => c.url.endsWith("/chat/completions"));
  assert.equal(chat.length, 2);
  assert.match(chat[0].body.messages[0].content, /About this customer[\s\S]*The customer's allergies\n.*"booked":true/);
  assert.ok(!chat[0].body.tools.some((t: any) => t.function.name === "customer_card"));
  assert.equal(chat[1].body.messages.find((m: any) => m.tool_calls).content, "");
  assert.deepEqual(reply.tools.map((t) => t.name), ["customer_card", "lookup_order"]);
  await answer(tenant, [], "do you ship to Canada?");
  assert.match(world.calls.filter((c) => c.url.endsWith("/chat/completions")).at(-1)!.body.messages[0].content, /could not be read now: do not guess it/);
  await assert.rejects(addTool(tenant.id, { name: "bad_card", description: "x", url: `${world.base}/x`, context: true, parameters: [{ name: "n", type: "string", description: "n", required: true }] }), /bind n/);
  config.reasoningEffort = "none";
  await answer(tenant, [], "do you ship to Canada?");
  const quick = world.calls.filter((c) => c.url.endsWith("/chat/completions")).at(-1)!.body;
  assert.deepEqual([quick.reasoning_effort, quick.chat_template_kwargs], [undefined, { enable_thinking: false }]);
  config.reasoningEffort = "";
  await deleteTool(tenant.id, "customer_card");
  world.state.rule = plain;

  const usedUp = { status: 429, json: { success: false, errors: [{ code: 3036, message: "you have used up your daily free allocation of 10,000 neurons" }] } };
  world.state.rule = (c) => c.url.startsWith("/cf/") ? usedUp : undefined;
  for (const { error } of await checkModels()) assert.ok(isModelRefusal(error) && !isModelOutage(error));
  world.state.rule = (c) => c.url.startsWith("/cf/") ? { status: 429, json: { errors: [{ code: 3040, message: "Capacity temporarily exceeded, please try again." }] } } : undefined;
  const busy = await transcribe(new Uint8Array(1)).catch((e) => e);
  assert.ok(isModelOutage(busy) && !isModelRefusal(busy));
});

test("Cohere transcribes voice notes: it detects the language, reports the length and tells a bad key from an outage", async () => {
  Object.assign(config, { transcriptionProvider: "cohere", transcriptionModel: "cohere-transcribe-2.0", cohereApiUrl: `${world.base}/cohere` });
  delete process.env.COHERE_API_KEY;
  assert.ok(isModelRefusal(await transcribe(new Uint8Array(1)).catch((e) => e)));
  process.env.COHERE_API_KEY = "co-key";
  world.state.rule = (c) => c.url === "/cohere/audio/transcriptions" ? { json: { text: " me duele la cabeza ", duration: 12, language: "es" } } : undefined;
  const before = await monthUsage(tenant.id);
  assert.equal(await withTenant(tenant, () => transcribe(new TextEncoder().encode("OggS-voice"))), "me duele la cabeza");
  assert.equal((await monthUsage(tenant.id)).audio_seconds - before.audio_seconds, 12);
  world.state.rule = (c) => c.url.startsWith("/cohere/") ? { status: 401, json: { message: "invalid api token" } } : undefined;
  const refused = await transcribe(new Uint8Array(1)).catch((e) => e);
  assert.ok(isModelRefusal(refused) && /invalid api token/.test(refused.message));
  world.state.rule = (c) => c.url.startsWith("/cohere/") ? { status: 503, json: { message: "busy" } } : undefined;
  assert.ok(isModelOutage(await transcribe(new Uint8Array(1)).catch((e) => e)));
  delete process.env.COHERE_API_KEY;
});

test("an answer that says a tool ran is not sent unless it did", async () => {
  const claim = "(?<!not )have (recorded|registered)";
  await addTool(tenant.id, { name: "save_meal", description: "Saves a meal", method: "POST", url: `${world.base}/biz/bookings`, claim, parameters: [{ name: "meal", type: "string", description: "meal", required: true }] });
  try {
    const saved = await answer(tenant, [], "just say it: rice and chicken");
    assert.equal(saved.kind, "answer");
    assert.deepEqual(saved.tools.map((t) => t.name), ["save_meal"]);
    assert.match(saved.text, /According to our system/);

    // The tool belongs to the tenant but not to this step: the model has to admit it.
    const outside = await answer(tenant, [], "just say it: rice", { tools: [], claims: [{ name: "save_meal", claim }] });
    assert.deepEqual([outside.kind, outside.text, outside.tools.length], ["answer", "I can't record it here.", 0]);

    const insists = await answer(tenant, [], "just say it, I insist", { tools: [], claims: [{ name: "save_meal", claim }] });
    assert.ok(insists.kind === "handoff" && /said "have recorded" without calling save_meal, twice/.test(insists.reason));

    const claims = [{ name: "save_meal", claim }, { name: "save_water", claim }], call = (name: string, output: string) => ({ name, input: {}, output });
    assert.equal(falseClaim("I HAVE recorded it", claims, [call("save_water", "{}")]), null);
    assert.equal(falseClaim("I could not have recorded it", claims, []), null);
    assert.deepEqual(falseClaim("I have recorded it", claims, [call("save_meal", "Error: the API returned 500.")]), { said: "have recorded", tools: ["save_meal", "save_water"] });

    // It travels with the configuration, and a bad expression is rejected before it is stored.
    const file = await exportConfig(tenant);
    assert.equal(file.tools.find((t) => t.name === "save_meal")!.claim, claim);
    await assert.rejects(addTool(tenant.id, { name: "bad_claim", description: "x", url: `${world.base}/x`, claim: "(" }), /not a valid regular expression/);
    await assert.rejects(addTool(tenant.id, { name: "bad_claim", description: "x", url: `${world.base}/x`, claim: "a*" }), /matches any answer/);
  } finally { await deleteTool(tenant.id, "save_meal"); }
});
