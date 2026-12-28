// Observe mode: real messages in, drafts out, and nothing that leaves Replyline.
import "./env.js";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { writeFileSync } from "node:fs";
import { handleApiMessage, setApiConversationStatus } from "../src/channels/api.js";
import { ChatwootClient } from "../src/channels/chatwoot.js";
import { createApp, handleEvent, runQueuedTurn } from "../src/channels/webhook.js";
import { closeDb, migrate, query } from "../src/core/db.js";
import { exportFeedback, feedbackPage, feedbackResults, items, rateReply } from "../src/core/feedback.js";
import { claimDueTurns } from "../src/core/jobs.js";
import { learnPatterns } from "../src/core/learn-patterns.js";
import { addDocument } from "../src/core/knowledge.js";
import { sendOutbound } from "../src/core/outbound.js";
import * as reviews from "../src/core/reviews.js";
import { createTenant, getTenant, rotatePanelToken, updateSettings, updateTenant, type Tenant } from "../src/core/tenants.js";
import { addTool } from "../src/core/tools.js";
import { fieldsOf, review } from "./review.js";

// Anything Replyline sends to Chatwoot or to the business lands here.
const calls: string[] = [];
const server = createServer((req, res) => {
  calls.push(`${req.method} ${req.url}`);
  res.writeHead(200, { "content-type": "application/json" }).end('{"payload":[],"status":"confirmed"}');
});
const tenants: string[] = [];
let mock = "";
before(async () => {
  await migrate();
  await new Promise<void>(ok => server.listen(0, "127.0.0.1", ok));
  mock = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [tenants]);
  await closeDb();
  server.close();
});

async function observer(settings: Record<string, unknown> = {}): Promise<Tenant> {
  // A tenant with working credentials: only the setting stands between a draft and the customer.
  const t = await createTenant({ slug: `watch-${randomUUID()}`, name: "Demo shop", chatwootUrl: mock, accountId: 1, botToken: "token" });
  tenants.push(t.id);
  await addDocument(t.id, { title: "Shipping", content: "Shipping takes three business days and costs ten dollars." });
  calls.length = 0;
  return updateSettings(t.slug, { observe: true, review_replies: true, observe_model: "other", inboxes: [16], ...settings });
}
let ids = 1000;
const event = (conversation: number, content: string, extra: any = {}) => ({
  event: "message_created", id: ++ids, message_type: "incoming", content,
  conversation: { id: conversation, status: "open", inbox_id: 16, channel: "Channel::Whatsapp" },
  sender: { id: 1, type: "contact", phone_number: "+15550102030" }, ...extra,
});
const agent = { message_type: "outgoing", sender: { id: 9, type: "user" } };

test("an observed message becomes two blind drafts and nothing is sent", async () => {
  const t = await observer();
  // Open conversations belong to people: a live bot would stay out, and a draft is written all the same.
  assert.deepEqual(await handleEvent(t, event(501, "How much does shipping cost?")), { action: "drafted", drafts: 1 });
  await handleEvent(t, event(501, "Ten dollars, three days.", agent));
  await handleEvent(t, event(501, "Great, does shipping include Saturday?"));
  assert.deepEqual(calls, []);
  assert.equal((await query("SELECT 1 FROM messages WHERE tenant_id=$1 AND role='bot'", [t.id])).rowCount, 0);
  assert.equal((await query("SELECT 1 FROM turn_jobs WHERE tenant_id=$1", [t.id])).rowCount, 0);
  const [latest, first] = await items(t.id, "drafts", "pending", 0, null);
  assert.equal(first.question, "How much does shipping cost?");
  assert.deepEqual(first.context, []);
  assert.deepEqual(first.staff, { text: "Ten dollars, three days.", direct: true });
  assert.deepEqual(first.candidates.map(c => c.label).sort(), ["fake", "fake:other"]);
  assert.equal(latest.staff, null);
  assert.deepEqual(latest.context.map(l => [l.role, l.text]), [["customer", "How much does shipping cost?"], ["human", "Ten dollars, three days."]]);
  assert.equal(first.evaluation, latest.evaluation);
});

test("other inboxes, repeated webhooks and status changes leave no trace", async () => {
  const t = await observer();
  const elsewhere = { conversation: { id: 502, status: "pending", inbox_id: 17 } };
  await handleEvent(t, event(502, "Shipping?", elsewhere));
  await handleEvent(t, event(502, "Private answer", { ...agent, ...elsewhere }));
  assert.equal((await query("SELECT 1 FROM messages WHERE tenant_id=$1", [t.id])).rowCount, 0);
  const once = event(503, "How long does shipping take?");
  await handleEvent(t, once);
  assert.equal((await handleEvent(t, once)).why, "duplicate message");
  const status = await handleEvent(t, { event: "conversation_status_changed", id: 503, status: "open", inbox_id: 16, meta: {} });
  assert.equal(status.action, "ignored");
  assert.equal((await feedbackPage(t.id, "drafts", "pending", 1)).total, 1);
  const pilot = await observer({ only_contacts: ["+15559999999"] });
  await handleEvent(pilot, event(504, "Shipping?", { conversation: { id: 504, status: "pending", inbox_id: 16 } }));
  assert.equal((await query("SELECT 1 FROM messages WHERE tenant_id=$1", [pilot.id])).rowCount, 0);
  assert.deepEqual(calls, []);
});

test("a late draft reads only what had been said when the customer wrote", async () => {
  const t = await observer({ burst_seconds: 1 });
  const first = handleEvent(t, event(505, "How much does shipping cost?"));
  await new Promise(ok => setTimeout(ok, 200));
  await handleEvent(t, event(505, "It costs ten dollars", agent));
  const second = handleEvent(t, event(505, "And how long does shipping take?"));
  assert.deepEqual([await first, await second], [{ action: "grouped" }, { action: "drafted", drafts: 2 }]);
  const [b, a] = await items(t.id, "drafts", "pending", 0, null);
  assert.deepEqual([a.question, a.context.length], ["How much does shipping cost?", 0]);
  assert.deepEqual([b.question, b.context.length], ["And how long does shipping take?", 2]);
});

test("tools that change data are only pretended", async () => {
  const t = await observer({ observe_model: null });
  await addTool(t.id, { name: "create_booking", description: "Books", method: "POST", url: `${mock}/bookings`, headers: {},
    parameters: [{ name: "day", type: "string", description: "Day", required: true }] });
  await addTool(t.id, { name: "get_schedule", description: "Schedule", method: "GET", url: `${mock}/schedule`, headers: {}, parameters: [] });
  await handleEvent(t, event(506, "Please make a booking on Friday"));
  assert.deepEqual(calls, []);
  assert.match((await items(t.id, "drafts", "pending", 0, 1))[0].candidates[0].text, /Accepted/);
  await handleEvent(t, event(507, "What is the schedule?"));
  assert.ok(calls.length && calls.every(c => c === "GET /schedule"));
});

test("no path writes to the channel while observing", async () => {
  const t = await observer(), client = new ChatwootClient(t);
  for (const write of [() => client.sendMessage(1, "x"), () => client.sendPrivateNote(1, "x"), () => client.setStatus(1, "open"),
    () => client.sendTemplate(1, "x", { name: "n", language: "en" }), () => client.assign(1, { team_id: 1 }), () => client.updateLabels(1, ["x"])])
    await assert.rejects(write(), /only observes/);
  await handleEvent(t, event(508, "How much does shipping cost?"));
  await assert.rejects(sendOutbound(t, { id: "r1", conversation_id: 508, text: "Reminder" }, client), /only observes/);
  assert.ok(calls.every(c => c.startsWith("GET ")));

  // Going live with a message still waiting: it arrived to be observed, so it stays a draft.
  const waiting = await observer({ burst_seconds: 2 });
  void handleEvent(waiting, event(509, "How much does shipping cost?")).catch(() => {});
  await new Promise(ok => setTimeout(ok, 200));
  await updateSettings(waiting.slug, { observe: null });
  await query("UPDATE turn_jobs SET run_at=now()-interval '1 minute' WHERE tenant_id=$1", [waiting.id]);
  for (const job of (await claimDueTurns(20)).filter(j => j.tenant_id === waiting.id)) await runQueuedTurn(job);
  assert.equal((await feedbackPage(waiting.id, "drafts", "pending", 1)).total, 1);
  assert.deepEqual(calls, []);
});

test("a failed draft ends without a handoff", async () => {
  const t = await observer({ budget: { monthly_tokens: 1 } });
  // The first draft uses the budget up; the second finds none left.
  await handleEvent(t, event(510, "How much does shipping cost?"));
  const r = await handleEvent(t, event(510, "And how long does shipping take?"));
  assert.equal(r.action, "failed");
  assert.equal((await query("SELECT 1 FROM turn_jobs WHERE tenant_id=$1", [t.id])).rowCount, 0);
  assert.equal((await query("SELECT 1 FROM agent_events WHERE tenant_id=$1 AND kind='handoff'", [t.id])).rowCount, 0);
  assert.deepEqual(calls, []);
});

test("an outside app is observed too and gets no reply to show", async () => {
  const t = await observer({ inboxes: null });
  const say = (id: string, text: string, role?: "agent") => handleApiMessage(t, { conversation_id: "web-1", role, message: { id, text } });
  assert.deepEqual((({ result, replies }) => ({ result, replies }))(await say("1", "How much does shipping cost?")), { result: "observed", replies: [] });
  assert.equal((await say("1", "How much does shipping cost?")).result, "duplicate");
  await say("2", "Ten dollars", "agent");
  await setApiConversationStatus(t, "web-1", "human");
  await query("UPDATE turn_jobs SET run_at=now()-interval '1 minute' WHERE tenant_id=$1", [t.id]);
  for (const job of (await claimDueTurns(20)).filter(j => j.tenant_id === t.id)) await runQueuedTurn(job);
  const [draft] = await items(t.id, "drafts", "pending", 0, 1);
  assert.equal(draft.question, "How much does shipping cost?");
  assert.equal(draft.staff!.text, "Ten dollars");
});

test("drafts are scored blind in the panel, exported with their context and usable in rounds and Learn", async () => {
  const t = await observer(), app = createApp(), secret = "s3cret";
  await updateTenant(t.slug, { chatwoot_hmac_secret: secret });
  // Through the server, signed as Chatwoot signs an account webhook.
  const send = async (payload: object, key = secret) => {
    const body = JSON.stringify(payload), at = String(Math.floor(Date.now() / 1000));
    return app.request(`/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`, { method: "POST", body, headers: {
      "x-chatwoot-timestamp": at, "x-chatwoot-signature": `sha256=${createHmac("sha256", key).update(`${at}.${body}`).digest("hex")}` } });
  };
  assert.equal((await send(event(511, "Forged"), "wrong")).status, 401);
  await handleEvent(t, event(511, "Hello <script> person@example.org"));
  await handleEvent(t, event(511, "Hi, how can we help?", agent));
  assert.equal((await send(event(511, "How much does shipping cost?"))).status, 200);
  for (let i = 0; i < 50 && (await feedbackPage(t.id, "drafts", "pending", 1)).total < 2; i++) await new Promise(ok => setTimeout(ok, 50));
  await handleEvent(t, event(511, "Ten dollars to any city.", agent));

  const headers = { cookie: "rl_panel=" + await rotatePanelToken(t.slug) }, path = `/panel/${t.slug}/feedback`;
  const get = async (params = "") => (await app.request(path + params, { headers })).text();
  const page = await get();
  if (process.env.DRAFTS_PREVIEW_FILE) writeFileSync(process.env.DRAFTS_PREVIEW_FILE, page.replace(/name="csrf" value="[^"]+"/, ""));
  assert.match(page, /aria-current="page">Drafts/);
  assert.match(page, /Hello &lt;script&gt; \[email\]/);
  assert.match(page, /Ten dollars to any city/);
  assert.doesNotMatch(page, /fake|person@example/);
  const value = (name: string) => page.match(new RegExp(`name="${name}" value="([^"]+)"`))![1];
  const post = (fields: Record<string, string>) => app.request(path + "?source=drafts", { method: "POST", headers,
    body: new URLSearchParams({ csrf: value("csrf"), source: "drafts", id: value("id"), revision: "0", ...fields }).toString() });
  const input = review([5, 2], { ideal: "Shipping costs ten dollars.", seconds: "12" });
  const incomplete = await post({ ...fieldsOf(input), action: "" });
  assert.equal(incomplete.status, 422);
  // What was already scored survives the error.
  assert.match(await incomplete.text(), /name="score0" value="5"[^>]*checked/);
  assert.equal((await post({ ...fieldsOf(input), staff_seen: "1" })).status, 302);
  assert.equal((await post(fieldsOf(input))).status, 422);
  assert.match(await get("?source=drafts&view=reviewed"), /fake:other/);
  assert.match(await get("?source=drafts&view=results"), /Average score/);

  const [row] = await exportFeedback(t.id, "drafts", { prompts: true });
  assert.ok(row.split === "training" || row.split === "evaluation");
  assert.match(row.system!, /customer support assistant of Demo shop/);
  assert.equal(row.context.length, 2);
  assert.equal(row.staff!.text, "Ten dollars to any city.");
  assert.equal(row.assessment!.staff_seen, true);
  assert.equal(row.preferences.length, 3);
  assert.equal(row.replies[0].scores!.accuracy, 5);
  assert.equal((await exportFeedback(t.id, "drafts"))[0].system, undefined);
  const results = await feedbackResults(t.id, "drafts");
  assert.deepEqual([results.scored, results.pairs, results.issues], [1, 3, [{ name: "Gave wrong information", count: 1 }]]);

  assert.equal((await learnPatterns(await getTenant(t.slug)))[0].answer, "Shipping costs ten dollars.");
  const other = await observer(), [draft] = await items(t.id, "drafts", "reviewed", 0, 1);
  await assert.rejects(rateReply(other.id, "drafts", draft.id, 1, input), /unavailable/);
  assert.equal((await feedbackPage(other.id, "drafts", "pending", 1)).total, 0);
  const round = await reviews.createRound(t.id, "Front desk"), copy = { id: draft.id, question: draft.question!, replies: draft.candidates.map(c => c.text) };
  assert.equal(await reviews.addCases(other.id, round, "drafts", [copy]), 0);
  assert.equal(await reviews.addCases(t.id, round, "drafts", [{ ...copy, replies: copy.replies.slice(0, 1) }]), 0);
  assert.equal(await reviews.addCases(t.id, round, "drafts", [copy]), 1);
  assert.deepEqual(calls, []);
});

test("connecting to observe creates one signed account webhook, no bot, and keeps no token", async () => {
  const seen: { method: string; url: string; token: string; body: any }[] = [], hooks: any[] = [];
  const chatwoot = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen.push({ method: req.method!, url: req.url!, token: String(req.headers.api_access_token), body: raw ? JSON.parse(raw) : null });
    const reply = (data: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ payload: data }));
    if (req.url!.endsWith("/inboxes")) return reply([{ id: 16, name: "Front desk", channel_type: "Channel::Whatsapp" }, { id: 17, name: "Sales", channel_type: "Channel::Api" }]);
    if (req.method === "GET") return reply({ webhooks: hooks });
    if (req.method === "POST") hooks.push({ id: 5, ...seen.at(-1)!.body });
    reply({ webhook: { ...hooks[0], secret: "signing-secret" } });
  });
  await new Promise<void>(ok => chatwoot.listen(0, "127.0.0.1", ok));
  try {
    const t = await createTenant({ slug: `watch-${randomUUID()}`, name: "Demo shop" });
    tenants.push(t.id);
    const connect = (slug: string) => promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli/index.ts", "chatwoot", "connect", slug, "--observe", "--json",
      "--url", `http://127.0.0.1:${(chatwoot.address() as AddressInfo).port}`, "--account", "17", "--inboxes", "16", "--base-url", "http://127.0.0.1:1", "--allow-local"],
      { env: { ...process.env, CHATWOOT_API_TOKEN: "personal-token" } });
    const first = JSON.parse((await connect(t.slug)).stdout);
    assert.deepEqual([first.observing, first.webhook, first.signed_webhooks, first.inboxes.length], [true, "created", true, 1]);
    assert.equal(JSON.parse((await connect(t.slug)).stdout).webhook, "updated");
    assert.deepEqual(seen.filter(c => c.method !== "GET").map(c => [c.method, c.url, c.body.subscriptions]), [
      ["POST", "/api/v1/accounts/17/webhooks", ["message_created"]], ["PATCH", "/api/v1/accounts/17/webhooks/5", ["message_created"]]]);
    const saved = await getTenant(t.slug);
    assert.deepEqual(saved.settings, { observe: true, review_replies: true, inboxes: [16] });
    assert.deepEqual([saved.chatwoot_bot_token, saved.chatwoot_hmac_secret, saved.chatwoot_account_id], [null, "signing-secret", 17]);
    const live = await createTenant({ slug: `live-${randomUUID()}`, name: "Live", chatwootUrl: mock, accountId: 1, botToken: "token" });
    tenants.push(live.id);
    await assert.rejects(connect(live.slug), /already answers in Chatwoot/);
  } finally { chatwoot.close(); }
});
