// End to end: flows over Chatwoot, durable turns, retries, human takeover, signed webhooks, routing filters,
// the loop guard, the HTTP API channel, safe tools and `chatwoot connect`. Real Postgres, fake models,
// and a fake server that plays Chatwoot (bot and admin APIs) and the business API.
import "./env.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { createHmac } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { closeDb, migrate, query } from "../src/core/db.js";
import { createTenant, getTenant, rotateApiKey, updateSettings, updateTenant, type Tenant } from "../src/core/tenants.js";
import { addDocument } from "../src/core/knowledge.js";
import { addTool, runTool } from "../src/core/tools.js";
import { checkFlow, saveFlow } from "../src/core/flows.js";
import { claimDueTurns } from "../src/core/jobs.js";
import { handleEvent, receive, runQueuedTurn, createApp, verifyChatwootSignature } from "../src/channels/webhook.js";

// ---------- fake Chatwoot + business API ----------
type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
let failMessages = 0;
const read = (req: IncomingMessage) => new Promise<string>((ok) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => ok(b));
});
const server = createServer(async (req, res) => {
  const raw = await read(req);
  const url = req.url ?? "/";
  const body = raw ? JSON.parse(raw) : null;
  const json = (status: number, data: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (url.startsWith("/api/v1/")) {
    calls.push({ method: req.method!, url, body });
    if (req.method === "GET" && /\/conversations\/\d+$/.test(url)) return json(200, { custom_attributes: { plan: "gold" } });
    if (req.method === "GET" && url.endsWith("/messages")) {
      if (req.headers.api_access_token !== "history-token") return json(401, { error: "Access to this endpoint is not authorized for bots" });
      const inbox_id = url.includes("/conversations/42/") ? 1 : 2;
      return json(200, { payload: [
        { inbox_id, id: 901, message_type: 0, sender: { type: "contact" }, created_at: 100, content: "Can I return an item?" },
        { inbox_id, id: 902, message_type: 1, sender: { type: "user" }, created_at: 110, content: "Bring the original receipt and the item." },
      ] });
    }
    if (url.endsWith("/agent_bots") && req.method === "GET") return json(200, []);
    if (url.endsWith("/agent_bots") && req.method === "POST") {
      return json(200, { id: 9, name: body.name, outgoing_url: body.outgoing_url, access_token: "bot-from-connect", secret: "hmac-from-connect" });
    }
    if (url.endsWith("/inboxes") && req.method === "GET") return json(200, { payload: [{ id: 1, name: "WhatsApp", channel_type: "Channel::Whatsapp" }] });
    if (url.endsWith("/messages") && req.method === "POST" && failMessages > 0) {
      failMessages--;
      return json(500, { error: "boom" });
    }
    return json(200, { id: calls.length, payload: [] });
  }
  const order = url.match(/^\/api-biz\/orders\/(\d+)/);
  if (order) return json(200, { number: order[1], status: "in transit", tracking: `TRK-${order[1]}` });
  const cust = url.match(/^\/api-biz\/customers\/([^/]+)\/orders/);
  if (cust) return json(200, { customer: decodeURIComponent(cust[1]), orders: 2 });
  if (url === "/api-biz/orders") return json(200, { all: "every customer's orders" });
  if (url === "/api-biz/moved") {
    res.writeHead(302, { Location: "/api-biz/orders/1" });
    return res.end();
  }
  if (url === "/api-biz/away") {
    res.writeHead(302, { Location: "http://example.invalid/steal" });
    return res.end();
  }
  json(404, { error: "no" });
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const mock = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

let tenant: Tenant;
const slug = `chan-${Date.now()}`;
const refresh = async () => (tenant = await getTenant(slug));
let nextId = 5000;
const wa = (conv: number, content: string, extra: Record<string, unknown> = {}, conversation: Record<string, unknown> = {}) => ({
  event: "message_created", id: nextId++, message_type: "incoming", content,
  sender: { id: 55, name: "Ana", phone_number: "+573001112233", type: "contact" },
  conversation: { id: conv, status: "pending", channel: "Channel::Whatsapp", inbox_id: 1, labels: [], custom_attributes: {}, ...conversation },
  ...extra,
});
const posted = (conv: number) => calls.filter((c) => c.method === "POST" && c.url.includes(`/conversations/${conv}/`));
const replies = (conv: number) => posted(conv).filter((c) => c.url.endsWith("/messages") && c.body?.private === false);

after(async () => {
  if (tenant) await query("DELETE FROM tenants WHERE id=$1", [tenant.id]);
  await closeDb();
  server.close();
});

test("setup: tenant with knowledge, a tool and the example flow as entry", async () => {
  await migrate();
  await query("DELETE FROM tenants WHERE slug LIKE 'chan-%'");
  tenant = await createTenant({ slug, name: "Flow Store", chatwootUrl: mock, accountId: 1, botToken: "bot-tok" });
  await addDocument(tenant.id, { title: "Shipping", content: "We ship to Canada and Mexico in 8 business days." });
  await addTool(tenant.id, {
    name: "lookup_order", description: "Order status", url: `${mock}/api-biz/orders/{number}`,
    parameters: [{ name: "number", type: "string", description: "Order number", required: true }],
  });
  const flow = checkFlow(JSON.parse(readFileSync("examples/flows/support.json", "utf8")), { tools: ["lookup_order"] }).flow!;
  await saveFlow(tenant.id, flow);
  await updateSettings(slug, { entry_flow: "support" });
  await refresh();
});

test("a WhatsApp conversation walks the menu with buttons, a question, a tool and Chatwoot attributes", async () => {
  const r1 = await handleEvent(tenant, wa(100, "hola"));
  assert.equal(r1.action, "answered");
  const menu = replies(100).at(-1)!.body;
  assert.equal(menu.content_type, "input_select");
  assert.deepEqual(menu.content_attributes.items.map((i: any) => i.title), ["Track my order", "Ask a question", "Buy or get a quote", "Talk to a person"]);
  assert.match(menu.content, /^Hi Ana!/);

  await handleEvent(tenant, wa(100, "Track my order"));
  assert.equal(replies(100).at(-1)!.body.content, "What is your order number?");
  await handleEvent(tenant, wa(100, "it is 4521"));
  const out = replies(100).slice(-2).map((c) => c.body.content);
  assert.equal(out[0], "Order 4521: in transit. Tracking: TRK-4521.");
  assert.match(out[1], /^Anything else\?/);
  assert.ok(posted(100).some((c) => c.url.endsWith("/custom_attributes") && c.body.custom_attributes.order_number === "4521"
    && c.body.custom_attributes.plan === "gold"));

  // A question beside the menu: the AI agent answers it and the menu stays.
  await handleEvent(tenant, wa(100, "do you ship to Canada?"));
  assert.match(replies(100).at(-1)!.body.content, /Canada/);
  const s = await query("SELECT node, mode FROM flow_sessions WHERE tenant_id=$1 AND conversation_id=100", [tenant.id]);
  assert.deepEqual(s.rows[0], { node: "more", mode: "flow" });
  const typing = calls.filter((c) => c.url.endsWith("/conversations/100/toggle_typing_status"));
  assert.ok(typing.length > 0);
});

test("a flow handoff opens the conversation first, then tells the customer and labels it", async () => {
  await handleEvent(tenant, wa(101, "hi"));
  calls.length = 0;
  const r = await handleEvent(tenant, wa(101, "3"));
  assert.equal(r.action, "answered");
  const h = await handleEvent(tenant, wa(101, "10 blue shirts"));
  assert.equal(h.action, "handoff");
  const seq = posted(101).map((c) => c.url.split("/").pop());
  assert.ok(seq.indexOf("toggle_status") < seq.lastIndexOf("messages"), `status before message: ${seq.join(",")}`);
  assert.ok(posted(101).some((c) => c.url.endsWith("/labels") && c.body.labels.includes("lead")));
  assert.ok(posted(101).some((c) => c.url.endsWith("/toggle_priority") && c.body.priority === "high"));
  assert.ok(posted(101).some((c) => c.body?.private === true && /Sales lead from Ana: 10 blue shirts/.test(c.body.content)));
});

test("keywords restart the flow at any time", async () => {
  await handleEvent(tenant, wa(102, "hi"));
  await handleEvent(tenant, wa(102, "2"));
  await handleEvent(tenant, wa(102, "menu"));
  assert.match(replies(102).at(-1)!.body.content, /How can we help you today\?/);
});

test("a turn left behind by a crash is answered by the worker", async () => {
  await updateSettings(slug, { entry_flow: null });
  await refresh();
  // Only the intake runs (as if the process died right after answering Chatwoot 200).
  const intake = await receive(tenant, wa(103, "do you ship to Canada?"));
  assert.equal(intake.kind, "turn");
  assert.equal(replies(103).length, 0);
  const jobs = await claimDueTurns(10, 0);
  const mine = jobs.filter((j) => j.tenant_id === tenant.id);
  assert.equal(mine.length, 1);
  await runQueuedTurn(mine[0]);
  assert.match(replies(103).at(-1)!.body.content, /Canada/);
  const left = await query("SELECT count(*)::int AS n FROM turn_jobs WHERE tenant_id=$1", [tenant.id]);
  assert.equal(left.rows[0].n, 0);
});

test("a failed delivery retries, and after the last attempt the conversation goes to a person", async () => {
  failMessages = 1;
  const first = await handleEvent(tenant, wa(104, "do you ship to Mexico?"));
  assert.deepEqual([first.action, (first as any).retry], ["failed", true]);
  await query("UPDATE turn_jobs SET run_at = now() - interval '1 minute' WHERE tenant_id=$1", [tenant.id]);
  const [job] = (await claimDueTurns(10, 0)).filter((j) => j.tenant_id === tenant.id);
  assert.equal(job.attempts, 2);
  await runQueuedTurn(job);
  assert.match(replies(104).at(-1)!.body.content, /Mexico/);

  failMessages = 100;
  await handleEvent(tenant, wa(105, "do you ship to Mexico?"));
  for (let i = 0; i < 2; i++) {
    await query("UPDATE turn_jobs SET run_at = now() - interval '1 minute' WHERE tenant_id=$1", [tenant.id]);
    for (const j of (await claimDueTurns(10, 0)).filter((x) => x.tenant_id === tenant.id)) await runQueuedTurn(j);
  }
  failMessages = 0;
  assert.ok(posted(105).some((c) => c.url.endsWith("/toggle_status") && c.body.status === "open"));
  const left = await query("SELECT count(*)::int AS n FROM turn_jobs WHERE tenant_id=$1", [tenant.id]);
  assert.equal(left.rows[0].n, 0);
  const ev = await query("SELECT count(*)::int AS n FROM agent_events WHERE tenant_id=$1 AND conversation_id=105 AND kind='error' AND detail ? 'gave_up'", [tenant.id]);
  assert.equal(ev.rows[0].n, 0, "giveUp logs the handoff attempt as an error only when the handoff itself fails");
});

test("a person replying takes over; automations and campaigns do not", async () => {
  calls.length = 0;
  const auto = await handleEvent(tenant, {
    event: "message_created", id: nextId++, message_type: "outgoing", content: "We are open 9-5",
    content_attributes: { automation_rule_id: 3 }, sender: { type: "user" }, conversation: { id: 106, status: "pending" },
  });
  assert.equal(auto.action, "ignored");
  const human = await handleEvent(tenant, {
    event: "message_created", id: nextId++, message_type: "outgoing", content: "Hi, Maria here",
    sender: { type: "user" }, conversation: { id: 106, status: "pending" },
  });
  assert.equal(human.action, "stored");
  assert.ok(posted(106).some((c) => c.url.endsWith("/toggle_status") && c.body.status === "open"));
});

test("an agent opening the conversation cancels the bot's pending turn", async () => {
  const intake = await receive(tenant, wa(107, "hello?"));
  assert.equal(intake.kind, "turn");
  await handleEvent(tenant, { event: "conversation_status_changed", status: "open", conversation: { id: 107, status: "open" } });
  const left = await query("SELECT count(*)::int AS n FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=107", [tenant.id]);
  assert.equal(left.rows[0].n, 0);
});

test("inbox filter and labels keep the bot out", async () => {
  await updateSettings(slug, { inboxes: [2], skip_labels: ["vip"] });
  await refresh();
  assert.equal((await handleEvent(tenant, wa(108, "hi"))).why, "inbox not handled by the bot");
  await updateSettings(slug, { inboxes: null });
  await refresh();
  assert.match(String((await handleEvent(tenant, wa(109, "hi", {}, { labels: ["vip"] }))).why), /vip/);
  await updateSettings(slug, { skip_labels: null });
  await refresh();
});

test("in a pilot only the listed numbers get the bot, and the rest go to people as if there were none", async () => {
  await updateSettings(slug, { only_contacts: ["+57 300 111 2233"] });
  await refresh();
  const stranger = (conv: number, over: object = {}) => {
    const p: any = wa(conv, "hello?", over);
    p.sender = { id: 77, name: "Someone else", phone_number: "+573009998877" };
    return p;
  };
  calls.length = 0;
  const r = await handleEvent(tenant, stranger(120));
  assert.equal(r.why, "not in the pilot");
  assert.deepEqual(calls.map((c) => [c.url.split("/").at(-1), c.body.status]), [["toggle_status", "open"]]);
  const human: any = stranger(120, { message_type: "outgoing" });
  human.conversation.meta = { sender: { phone_number: "+573009998877" } };
  human.sender = { id: 1, type: "user", name: "Agent" };
  assert.equal((await handleEvent(tenant, human)).why, "not in the pilot");
  assert.equal((await query("SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=120", [tenant.id])).rows[0].n, 0);
  assert.equal((await handleEvent(tenant, wa(121, "do you ship to Canada?"))).action, "answered");
  await updateSettings(slug, { only_contacts: null });
  await refresh();
  assert.notEqual((await handleEvent(tenant, stranger(122))).why, "not in the pilot");
});

test("triggers start their flow in the middle of anything, also while a person has the conversation", async () => {
  const { flow, errors } = checkFlow({
    id: "urgent", start: "call", triggers: ["chest pain", "no puedo respirar"], trigger_with_human: true,
    nodes: { call: { type: "message", text: "Call 911 now.", next: "human" }, human: { type: "handoff", category: "other", reason: "urgent", priority: "urgent" } },
  });
  assert.deepEqual(errors, []);
  await saveFlow(tenant.id, flow!);
  const r: any = await handleEvent(tenant, wa(123, "I have a strong CHEST  pain since noon"));
  assert.equal(r.action, "handoff");
  assert.equal(r.flow, "urgent");
  // The person has it now: a second alarm within 30 minutes is not repeated, and other messages are only stored.
  await handleEvent(tenant, { event: "conversation_status_changed", status: "open", conversation: { id: 123, status: "open" } });
  assert.equal((await handleEvent(tenant, wa(123, "chest pain again"))).action, "stored");
  await handleEvent(tenant, { event: "conversation_status_changed", status: "open", conversation: { id: 124, status: "open" } });
  assert.equal((await handleEvent(tenant, wa(124, "thanks"))).action, "stored");
  calls.length = 0;
  const again: any = await handleEvent(tenant, wa(124, "de repente no puedo réspirar"));
  assert.equal(again.flow, "urgent");
  assert.equal(calls.find((c) => c.url.endsWith("/messages"))?.body.content, "Call 911 now.");
  await query("DELETE FROM flows WHERE tenant_id=$1 AND flow_id='urgent'", [tenant.id]);
});

test("messages the business starts: once, never on top of the customer, and the reply continues their flow", async () => {
  const { flow } = checkFlow({
    id: "reminder", start: "ask",
    nodes: {
      ask: { type: "menu", text: "Can you make it at {{vars.time}}?", options: [{ label: "Yes", next: "ok" }, { label: "No", next: "ok" }] },
      ok: { type: "message", text: "Noted: {{vars.ask}} for {{vars.time}}." },
    },
  });
  await saveFlow(tenant.id, flow!);
  const key = await rotateApiKey(slug);
  await refresh();
  const post = async (body: object) => {
    const res = await createApp().request(`/v1/tenants/${slug}/outbound`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  };
  assert.equal((await post({ id: "a", conversation_id: 130 })).status, 400);
  assert.equal((await post({ id: "a", conversation_id: 130, text: "hi" })).status, 422, "a conversation nobody started");
  await handleEvent(tenant, wa(130, "do you ship to Canada?"));
  assert.equal((await post({ id: "a", conversation_id: 130, text: "hi" })).body.why, "customer_writing");
  const back = (hours: number) => query("UPDATE messages SET created_at = now() - make_interval(hours => $2) WHERE tenant_id=$1 AND conversation_id=130 AND role='customer'", [tenant.id, hours]);
  await back(1);
  calls.length = 0;
  const reminder = { id: "appt-1", conversation_id: 130, flow: "reminder", vars: { time: "3 pm" }, channel: "Channel::Whatsapp" };
  assert.deepEqual((await post(reminder)).body, { result: "sent" });
  assert.deepEqual((await post(reminder)).body, { result: "duplicate" });
  const sent = calls.filter((c) => c.url.endsWith("/messages"));
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.content, /3 pm/);
  assert.equal(sent[0].body.content_attributes.items.length, 2);
  // Halfway through a flow, another message would replace the question: it waits longer than for a plain chat.
  const minutesAgo = (m: number) => query("UPDATE messages SET created_at = now() - make_interval(mins => $2) WHERE tenant_id=$1 AND conversation_id=130 AND role='customer'", [tenant.id, m]);
  await minutesAgo(5);
  assert.equal((await post({ id: "mid", conversation_id: 130, text: "hi" })).body.why, "customer_writing");
  await handleEvent(tenant, wa(130, "1"));
  assert.equal(calls.filter((c) => c.url.endsWith("/messages")).at(-1)!.body.content, "Noted: Yes for 3 pm.");
  // Past 24 hours WhatsApp takes only a template.
  await back(30);
  assert.equal((await post({ id: "b", conversation_id: 130, text: "hi" })).body.why, "window_closed");
  assert.deepEqual((await post({ id: "b", conversation_id: 130, text: "hi", template: { name: "reminder", language: "en" } })).body, { result: "sent", template: true });
  assert.equal(calls.at(-1)!.body.template_params.name, "reminder");
  await handleEvent(tenant, { event: "conversation_status_changed", status: "open", conversation: { id: 130, status: "open" } });
  assert.equal((await post({ id: "c", conversation_id: 130, text: "hi", window_hours: 48 })).body.why, "human_handling");
  assert.equal((await post({ id: "c", conversation_id: 130, text: "hi", window_hours: 48, when_human: "send" })).body.result, "sent");
  await query("DELETE FROM flows WHERE tenant_id=$1 AND flow_id='reminder'", [tenant.id]);
});

test("a menu pick is answered sooner than a sentence that may go on", async () => {
  const { flow } = checkFlow({ id: "quick", start: "m", keywords: ["options"], nodes: { m: { type: "menu", text: "Pick", options: [{ label: "Orders", next: "e" }] }, e: { type: "end", text: "Your orders" } } });
  await saveFlow(tenant.id, flow!);
  const before = tenant.settings?.burst_seconds;
  await updateSettings(slug, { burst_seconds: 1.5, quick_reply_seconds: 0 });
  await refresh();
  const took = async (text: string) => { const t = Date.now(); await handleEvent(tenant, wa(135, text)); return Date.now() - t; };
  assert.ok((await took("options")) < 1_200);
  assert.ok((await took("1")) < 1_200);
  assert.equal(replies(135).at(-1)!.body.content, "Your orders");
  assert.ok((await took("do you ship to Canada?")) >= 1_400);
  await updateSettings(slug, { burst_seconds: before ?? null, quick_reply_seconds: null });
  await query("DELETE FROM flows WHERE tenant_id=$1 AND flow_id='quick'", [tenant.id]);
  await refresh();
});

test("an entry flow can answer the first question right away and show the menu only for a greeting", async () => {
  const { flow, errors } = checkFlow({
    id: "front", start: "which",
    nodes: {
      which: { type: "branch", cases: [{ value: "{{input}}", matches: "^\\W*(hi|hello)\\W*$", next: "menu" }], else: "ai" },
      menu: { type: "menu", text: "Welcome", options: [{ label: "Ask", next: "ai" }] },
      ai: { type: "agent", tools: [], answer: true },
    },
  });
  assert.deepEqual(errors, []);
  await saveFlow(tenant.id, flow!);
  const before = tenant.settings?.entry_flow;
  await updateSettings(slug, { entry_flow: "front" });
  await refresh();
  await handleEvent(tenant, wa(140, "Hello!"));
  assert.match(replies(140).at(-1)!.body.content, /Welcome/);
  await handleEvent(tenant, wa(141, "do you ship to Canada?"));
  assert.equal(replies(141).length, 1);
  assert.doesNotMatch(replies(141)[0].body.content, /Welcome/);
  await updateSettings(slug, { entry_flow: before ?? null });
  await query("DELETE FROM flows WHERE tenant_id=$1 AND flow_id='front'", [tenant.id]);
  await refresh();
});

test("the loop guard hands off a conversation that keeps bouncing", async () => {
  await updateSettings(slug, { max_bot_turns: 2 });
  await refresh();
  await handleEvent(tenant, wa(110, "do you ship to Canada?"));
  await handleEvent(tenant, wa(110, "do you ship to Mexico?"));
  const third = await handleEvent(tenant, wa(110, "do you ship to Canada?"));
  assert.equal(third.action, "handoff");
  assert.match((third as any).reason, /bot replies in 10 minutes/);
  await updateSettings(slug, { max_bot_turns: null });
  await refresh();
});

test("signed webhooks: valid passes, missing or forged fails, old ones are replays", async () => {
  await updateTenant(slug, { chatwoot_hmac_secret: "s3cret" });
  await refresh();
  const app = createApp();
  const body = JSON.stringify({ event: "conversation_updated", conversation: { id: 1 } });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `sha256=${createHmac("sha256", "s3cret").update(`${ts}.${body}`).digest("hex")}`;
  const post = (headers: Record<string, string>) => app.request(`/webhooks/chatwoot/${slug}?secret=${tenant.webhook_secret}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body,
  });
  assert.equal((await post({ "x-chatwoot-timestamp": ts, "x-chatwoot-signature": sig })).status, 200);
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ "x-chatwoot-timestamp": ts, "x-chatwoot-signature": sig.replace(/.$/, (ch) => (ch === "0" ? "1" : "0")) })).status, 401);
  assert.equal(verifyChatwootSignature("s3cret", body, String(Number(ts) - 3600), sig), false);
  const big = await app.request(`/webhooks/chatwoot/${slug}?secret=${tenant.webhook_secret}`, {
    method: "POST", headers: { "content-type": "application/json", "content-length": String(5 * 1024 * 1024) }, body: "{}",
  });
  assert.equal(big.status, 413);
  await updateTenant(slug, { chatwoot_hmac_secret: null });
  await refresh();
  const enc = await query("SELECT chatwoot_hmac_secret FROM tenants WHERE id=$1", [tenant.id]);
  assert.equal(enc.rows[0].chatwoot_hmac_secret, null);
});

test("HTTP API channel: any app gets the flow, the agent and the handoff in the response", async () => {
  await updateSettings(slug, { entry_flow: "support" });
  await refresh();
  const app = createApp();
  const send = (body: unknown, key?: string) => app.request(`/v1/tenants/${slug}/messages`, {
    method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body),
  });
  assert.equal((await send({ conversation_id: "u1", message: { text: "hi" } })).status, 401);
  const key = await rotateApiKey(slug);
  await refresh();
  assert.equal((await send({ conversation_id: "u1", message: { text: "hi" }, extra: 1 }, key)).status, 400);

  const a = await (await send({ conversation_id: "u1", message: { id: "m1", text: "hi" }, contact: { name: "Leo" } }, key)).json() as any;
  assert.equal(a.status, "bot");
  assert.match(a.replies[0].text, /^Hi Leo!/);
  assert.equal(a.replies[0].options.length, 4);
  const again = await (await send({ conversation_id: "u1", message: { id: "m1", text: "hi" } }, key)).json() as any;
  assert.equal(again.result, "duplicate");
  assert.deepEqual(again.tools, []);
  const order = (id: string, text: string) => send({ conversation_id: "tracking", message: { id, text } }, key).then(r => r.json()) as Promise<any>;
  await order("start", "hi");
  await order("lookup", "1");
  assert.deepEqual((await order("number", "4521")).tools, ["lookup_order"]);
  assert.deepEqual((await order("number", "4521")).tools, ["lookup_order"]);

  const b = await (await send({ conversation_id: "u1", message: { id: "m2", text: "Talk to a person" } }, key)).json() as any;
  assert.equal(b.status, "human");
  assert.equal(b.handoff.category, "asked_for_human");
  assert.ok(b.replies.length >= 1);
  const c = await (await send({ conversation_id: "u1", message: { id: "m3", text: "hello?" } }, key)).json() as any;
  assert.deepEqual([c.result, c.replies], ["stored", []]);

  const back = await app.request(`/v1/tenants/${slug}/conversations/u1/status`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ status: "bot" }),
  });
  assert.equal(((await back.json()) as any).status, "bot");
  const d = await (await send({ conversation_id: "u1", message: { id: "m4", text: "do you ship to Canada?" }, buttons: false }, key)).json() as any;
  assert.equal(d.status, "bot");
  assert.ok(d.replies.length > 0);
  // Outside conversations get negative ids: they never collide with Chatwoot's.
  const ids = await query("SELECT conversation_id FROM channel_conversations WHERE tenant_id=$1", [tenant.id]);
  assert.ok(ids.rows.every((r) => r.conversation_id < 0));
});

test("HTTP API channel rejects bodies over 1 MiB with 413", async () => {
  const app = createApp();
  const key = await rotateApiKey(slug);
  await refresh();
  const bigBody = JSON.stringify({ conversation_id: "big", message: { text: "x".repeat(2 * 1024 * 1024) } });

  const inMem = await app.request(`/v1/tenants/${slug}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: bigBody,
  });
  assert.equal(inMem.status, 413);

  const byHeader = await app.request(`/v1/tenants/${slug}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "content-length": String(2 * 1024 * 1024) },
    body: "{}",
  });
  assert.equal(byHeader.status, 413);

  // Also verify over a live HTTP socket (both with Content-Length and chunked streaming).
  const srv = app.listen(0);
  await new Promise<void>((ok) => srv.once("listening", ok));
  try {
    const port = (srv.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/v1/tenants/${slug}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: bigBody,
    });
    assert.equal(res.status, 413);

    const stream = new ReadableStream({
      start(c) {
        const chunk = new Uint8Array(65536).fill(120);
        for (let i = 0; i < 32; i++) c.enqueue(chunk);
        c.close();
      },
    });
    const chunked = await fetch(`http://127.0.0.1:${port}/v1/tenants/${slug}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: stream,
      // @ts-expect-error Node fetch requires duplex for ReadableStream bodies
      duplex: "half",
    });
    assert.equal(chunked.status, 413);
  } finally {
    srv.close();
  }
});

test("tools: server-bound parameters, no path tricks and no cross-site redirects", async () => {
  const t = await addTool(tenant.id, {
    name: "my_orders", description: "The customer's orders", url: `${mock}/api-biz/customers/{phone}/orders`,
    parameters: [{ name: "phone", type: "string", description: "phone", required: true, from: "contact.phone" }],
  });
  // The model asked for someone else's phone: the server uses the conversation's.
  const r = await runTool(t, { phone: "+1999" }, { "contact.phone": "+573001112233" });
  assert.match(r, /\+573001112233/);
  assert.match(await runTool(t, {}, {}), /contact.phone is not known/);

  const raw = await addTool(tenant.id, {
    name: "raw_orders", description: "x", url: `${mock}/api-biz/customers/{id}/orders`,
    parameters: [{ name: "id", type: "string", description: "id", required: true }],
  });
  assert.match(await runTool(raw, { id: ".." }), /invalid value/);
  const moved = await addTool(tenant.id, { name: "moved", description: "x", url: `${mock}/api-biz/moved` });
  assert.match(await runTool(moved, {}), /in transit/);
  const away = await addTool(tenant.id, { name: "away", description: "x", url: `${mock}/api-biz/away`, headers: { "X-Api-Key": "secret" } });
  assert.match(await runTool(away, {}), /redirected to another site/);
});

test("history uses a temporary personal token only for an explicitly matched server and authorized inbox", async () => {
  calls.length = 0;
  await updateSettings(slug, { inboxes: [1] });
  const collect = (id: string, ...options: string[]) => promisify(execFile)(process.execPath, [
    "--import", "tsx", "src/cli/index.ts", "-t", slug, "examples", "collect", "--json", "--chatwoot", id, ...options,
  ], { env: { ...process.env, CHATWOOT_API_TOKEN: "history-token" } });
  const fails = (match: RegExp) => (e: any) => {
    assert.match(JSON.parse(e.stderr).error.message, match);
    assert.doesNotMatch(e.stderr, /history-token/);
    return true;
  };
  try {
    await assert.rejects(collect("42", "--url", "https://different.example.org"), fails(/must match/));
    assert.equal(calls.length, 0);
    await assert.rejects(collect("42"), fails(/personal token/));
    await assert.rejects(collect("43", "--url", mock), fails(/outside/));
    const dry = await collect("42", "--url", mock, "--dry-run");
    assert.deepEqual(JSON.parse(dry.stdout), { candidates: 1, duplicates: 0, new: 1, queued: 0 });
    assert.equal(JSON.parse((await collect("42", "--url", mock)).stdout).queued, 1);
    assert.equal((await getTenant(slug)).chatwoot_bot_token, "bot-tok");
    assert.ok(calls.every(c => c.method === "GET"));
  } finally {
    await updateSettings(slug, { inboxes: null });
  }
});

test("chatwoot connect validates the account, webhook and inbox choice before writing", async () => {
  calls.length = 0;
  const connect = (...args: string[]) => promisify(execFile)(process.execPath, [
    "--import", "tsx", "src/cli/index.ts", "chatwoot", "connect", slug, "--url", mock, "--json", ...args,
  ], { env: { ...process.env, CHATWOOT_API_TOKEN: "admin-token" } });
  const fails = (pattern: RegExp) => (e: any) => {
    assert.equal(e.code, 1);
    assert.match(JSON.parse(e.stderr).error.message, pattern);
    return true;
  };
  await assert.rejects(connect(), fails(/\/app\/accounts\/<id>/));
  for (const url of [mock, "http://localhost", "http://[::1]", "http://192.168.0.5"]) {
    await assert.rejects(connect("--account", "1", "--base-url", url, "--inboxes", "all"), fails(/--allow-local/));
  }
  await assert.rejects(connect("--account", "1", "--base-url", mock, "--allow-local"), fails(/WhatsApp.*--inboxes 1/));
  await assert.rejects(connect("--account", "1", "--base-url", mock, "--allow-local", "--inboxes", "8"), fails(/--inboxes 1/));
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("`chatwoot connect` creates the bot, puts it on the inboxes and stores its token and signing secret", async () => {
  calls.length = 0;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli/index.ts", "chatwoot", "connect", slug,
    "--url", mock, "--account", "1", "--base-url", "https://bot.example.com", "--inboxes", "1", "--json"], {
    env: { ...process.env, CHATWOOT_API_TOKEN: "admin-token" },
  });
  const out = JSON.parse(stdout);
  assert.equal(out.bot.id, 9);
  assert.equal(out.signed_webhooks, true);
  const create = calls.find((c) => c.url.endsWith("/agent_bots") && c.method === "POST")!;
  assert.match(create.body.outgoing_url, new RegExp(`^https://bot.example.com/webhooks/chatwoot/${slug}\\?secret=`));
  assert.ok(calls.some((c) => c.url.endsWith("/inboxes/1/set_agent_bot") && c.body.agent_bot === 9));
  await refresh();
  assert.equal(tenant.chatwoot_bot_token, "bot-from-connect");
  assert.equal(tenant.chatwoot_hmac_secret, "hmac-from-connect");
  const raw = await query("SELECT chatwoot_bot_token, chatwoot_hmac_secret FROM tenants WHERE id=$1", [tenant.id]);
  assert.match(raw.rows[0].chatwoot_bot_token, /^pq1:/);
  assert.match(raw.rows[0].chatwoot_hmac_secret, /^pq1:/);
  const status = await promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli/index.ts", "chatwoot", "status", slug, "--json"], {
    env: { ...process.env, CHATWOOT_API_TOKEN: "" },
  });
  assert.equal(JSON.parse(status.stdout).inboxes[0].name, "WhatsApp");
});
