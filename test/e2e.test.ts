// End-to-end test with a real Postgres, fake models and a fake server that plays Chatwoot,
// the business API and a website. Needs DATABASE_URL with pgvector.
import "./env.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { closeDb, migrate, query } from "../src/core/db.js";
import { createTenant, getTenant, updateSettings, rotatePanelToken, setSearchLanguage, type Tenant } from "../src/core/tenants.js";
import { addDocument, listDocuments, recall, search, searchWords, upsertDocument, updateDocument } from "../src/core/knowledge.js";
import { loadFile, crawl } from "../src/core/ingest.js";
import { answer, DEFAULT_HANDOFF_MESSAGE } from "../src/core/agent.js";
import { addTool, runTool, getTool } from "../src/core/tools.js";
import { exampleTurns } from "../src/channels/chatwoot.js";
import { exportFeedback, feedbackPage, importComparisons, rateReply } from "../src/core/feedback.js";
import { commitTurn, saveMessage } from "../src/core/conversations.js";
import { queueExamples, exportExamples, reviewExample, listExamples, selectPairs } from "../src/core/examples.js";
import { listFaqs } from "../src/core/learning.js";
import { getMetrics } from "../src/core/metrics.js";
import { monthUsage } from "../src/core/budget.js";
import { addCase, runEvals } from "../src/core/evals.js";
import { generateKey } from "../src/core/secrets.js";
import { countPlaintext, reencryptAll } from "../src/core/secret-store.js";
import { handleEvent, createApp } from "../src/channels/webhook.js";

import * as reviews from "../src/core/reviews.js";
import { fieldsOf, review } from "./review.js";
// ---------- fake server ----------
type Call = { method: string; url: string; auth?: string; body: any };
const calls: Call[] = [];
const read = (req: IncomingMessage) => new Promise<string>((ok) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => ok(b));
});
const server = createServer(async (req, res) => {
  const body = await read(req);
  const url = req.url ?? "/";
  const send = (status: number, type: string, data: string | Buffer) => {
    res.writeHead(status, { "Content-Type": type });
    res.end(data);
  };
  if (url.startsWith("/api/v1/")) {
    calls.push({ method: req.method!, url, auth: req.headers["api_access_token"] as string, body: body ? JSON.parse(body) : null });
    return send(200, "application/json", JSON.stringify({ id: calls.length, payload: [] }));
  }
  if (url === "/media/voice.ogg") return send(200, "audio/ogg", "Do you ship to other cities?");
  if (url === "/media/photo.jpg") return send(200, "image/jpeg", "bank transfer receipt for $50");
  const order = url.match(/^\/api\/orders\/(\d+)/);
  if (order) {
    calls.push({ method: req.method!, url, auth: req.headers.authorization, body: null });
    if (req.headers.authorization !== "Bearer t0k") return send(401, "application/json", '{"error":"unauthorized"}');
    if (order[1] === "999") return send(404, "application/json", '{"error":"not found"}');
    return send(200, "application/json", JSON.stringify({ number: order[1], status: "in transit", tracking: "TRACK-777" }));
  }
  if (url === "/web/shipping") {
    return send(200, "text/html; charset=utf-8", `<html><head><title>Store</title></head><body><nav><a href="/web/hours">Hours</a></nav>
      <main><h1>International shipping</h1><p>We ship to Canada and Mexico in 8 business days for $45.</p>
      <a href="/web/returns.pdf">Returns policy</a> <a href="https://another-site.com/x">Elsewhere</a></main></body></html>`);
  }
  if (url === "/web/hours") return send(200, "text/html", "<h1>Warehouse hours</h1><p>The warehouse dispatches Monday to Friday until 3:00 PM.</p>");
  if (url === "/web/returns.pdf") return send(200, "application/pdf", readFileSync("test/fixtures/returns.pdf"));
  send(404, "text/plain", "no");
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const mock = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

let tenant: Tenant;
const slug = `test-${Date.now()}`;
const refresh = async () => (tenant = await getTenant(slug));
const msg = (id: number, conv: number, content: string, extra: object = {}) => ({
  event: "message_created", id, message_type: "incoming", content, conversation: { id: conv, status: "pending" }, ...extra,
});
const sentTo = (conv: number) => calls.filter((c) => c.url.includes(`/conversations/${conv}/messages`) && c.body?.private === false);

after(async () => {
  if (tenant) await query("DELETE FROM tenants WHERE id=$1", [tenant.id]);
  await closeDb();
  server.close();
});

test("migrates and creates the tenant with its secrets encrypted", async () => {
  await migrate();
  // Leftovers from an interrupted run were encrypted with another run's key.
  await query("DELETE FROM tenants WHERE slug LIKE 'test-%' OR slug LIKE 'prueba-%'");
  tenant = await createTenant({ slug, name: "Example Store", chatwootUrl: mock, accountId: 1, botToken: "tok123", systemPrompt: "Be friendly." });
  tenant = await updateSettings(slug, { whole_knowledge_bytes: 0 });
  assert.equal(tenant.slug, slug);
  assert.equal(tenant.chatwoot_bot_token, "tok123");
  assert.match(tenant.webhook_secret, /^[0-9a-f]{36}$/);
  const { rows } = await query("SELECT chatwoot_bot_token, webhook_secret, search_language::text AS lang FROM tenants WHERE id=$1", [tenant.id]);
  assert.match(rows[0].chatwoot_bot_token, /^pq1:/);
  assert.match(rows[0].webhook_secret, /^pq1:/);
  assert.ok(!rows[0].webhook_secret.includes(tenant.webhook_secret));
  assert.equal(rows[0].lang, "simple");
});

test("loads knowledge from Markdown, Word, PDF and the web without duplicates", async () => {
  for (const f of ["examples/knowledge/shipping.md", "examples/knowledge/hours.md", "test/fixtures/warranty.docx"]) {
    const p = await loadFile(f);
    await upsertDocument(tenant.id, { ...p, source: "file", sourceRef: f });
  }
  // Importing the same file again does not duplicate it.
  const again = await upsertDocument(tenant.id, { ...(await loadFile("examples/knowledge/shipping.md")), source: "file", sourceRef: "examples/knowledge/shipping.md" });
  assert.equal(again.status, "unchanged");
  await addDocument(tenant.id, { title: "Payment methods", content: "We accept card payments, bank transfers and PayPal.", tags: ["payments"] });

  const pages = await crawl(`${mock}/web/shipping`, 5);
  const urls = pages.map((p) => p.url).sort();
  assert.deepEqual(urls, [`${mock}/web/hours`, `${mock}/web/returns.pdf`, `${mock}/web/shipping`]);
  for (const p of pages) await upsertDocument(tenant.id, { title: p.title, content: p.content, source: "web", sourceRef: p.url });

  const docs = await listDocuments(tenant.id);
  assert.equal(docs.length, 7);
  assert.ok(docs.some((d) => d.title === "International shipping" && d.source === "web"));
  const hits = await search(tenant.id, "warranty manufacturing defects");
  assert.equal(hits[0].title, "Warranty");
  const pdfHits = await search(tenant.id, "returns within 15 days");
  assert.equal(pdfHits[0].title, "returns.pdf");
});

test("search follows the question when the customer changes the subject, and the conversation still helps", async () => {
  const t = await createTenant({ slug: "test-recall", name: "Recall" });
  t.settings = { ...t.settings, whole_knowledge_bytes: 0 };
  await addDocument(t.id, { title: "Oven", content: "The oven bakes bread and pizza at 250 degrees." });
  await addDocument(t.id, { title: "Oven care", content: "Clean the oven after you bake bread or pizza." });
  await addDocument(t.id, { title: "Parking", content: "Free parking behind the building for visitors." });
  const before = "my oven bakes bread and pizza too fast, how do I clean the oven after I bake bread";
  assert.equal((await search(t.id, "where is the parking", 5, before))[0].title, "Parking");
  assert.match((await search(t.id, "and how long does it take?", 5, before))[0].title, /^Oven/);
  // Every one of these words but one is missing from the document.
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM chunks WHERE tenant_id=$1 AND tsv @@ replace(plainto_tsquery('simple', $2)::text, '&', '|')::tsquery`,
    [t.id, "¿parking? it's a \\ & | ! :* <-> 'quote' (x"]);
  assert.equal(rows[0].n, 1);
  await search(t.id, "¿parking? it's a \\ & | ! :* <-> 'quote' (x");
  assert.deepEqual((await search(t.id, "¿?")).length, 3, "a question without words still ranks by meaning");
});

test("full text keeps the codes and the longest words of a long message", () => {
  assert.equal(searchWords("Where is  order A4 order"), "where is order a4");
  const words = searchWords(`${Array.from({ length: 200 }, (_, i) => "ab" + "c".repeat(i % 7) + String.fromCharCode(97 + (i % 26))).join(" ")} refrigerator A4`).split(" ");
  assert.equal(words.length, 32);
  assert.deepEqual(words.slice(0, 2), ["a4", "refrigerator"]);
});

test("a small knowledge base goes whole into the answer, and a large one is searched", async () => {
  const t = await createTenant({ slug: "test-whole", name: "Whole" });
  const other = await createTenant({ slug: "test-whole-other", name: "Other" });
  await addDocument(other.id, { title: "Foreign", content: "Belongs to another tenant." });
  for (let i = 1; i <= 8; i++) await addDocument(t.id, { title: `Doc ${i}`, content: `Fact number ${i}.` });
  const off = await addDocument(t.id, { title: "Retired", content: "Old fact." });
  await updateDocument(t.id, off.id, { active: false });
  const all = await recall(t, "anything");
  assert.equal(all.whole, true);
  assert.deepEqual(all.hits.map((h) => h.title).sort(), Array.from({ length: 8 }, (_, i) => `Doc ${i + 1}`));
  const size = all.hits.reduce((n, h) => n + Buffer.byteLength(h.title + h.content), 0);
  const limit = (n: number | null) => updateSettings(t.slug, { whole_knowledge_bytes: n });
  assert.equal((await recall(await limit(size), "fact")).whole, true, "the limit is included");
  const searched = await recall(await limit(size - 1), "fact");
  assert.equal(searched.whole, false);
  assert.equal(searched.hits.length, 5);
  assert.equal((await recall(await limit(0), "fact")).whole, false);
  assert.equal((await recall(await limit(null), "fact")).whole, true, "without its own limit it follows the installation");
});

test("the search language is per tenant and reindexes the knowledge", async () => {
  const matches = async () => (await query(
    "SELECT count(*)::int AS n FROM chunks c, tenants t WHERE t.id=$1 AND c.tenant_id=t.id AND c.tsv @@ websearch_to_tsquery(t.search_language, 'warranties')",
    [tenant.id],
  )).rows[0].n;
  assert.equal(await matches(), 0, "simple does not stem");
  await setSearchLanguage(slug, "english");
  assert.ok((await matches()) > 0, "english stems warranties → warranty");
  assert.equal((await search(tenant.id, "warranties"))[0].title, "Warranty");
  await assert.rejects(setSearchLanguage(slug, "klingon"), /Unknown search language/);
  await setSearchLanguage(slug, "simple");
  await refresh();
});

test("answers from the knowledge and hands off when it should", async () => {
  const r = await answer(tenant, [], "How much is shipping within the city?");
  assert.equal(r.kind, "answer");
  assert.match(r.text, /\$8/);
  const h = await answer(tenant, [], "I want to complain about a charge");
  assert.equal(h.kind, "handoff");
  assert.equal(h.kind === "handoff" && h.category, "complaint");
  assert.equal(h.text, DEFAULT_HANDOFF_MESSAGE);
  // The business can write its own handoff message, in its customers' language.
  await updateSettings(slug, { handoff_message: "Te paso con una persona del equipo." });
  assert.equal((await answer(await refresh(), [], "I want to complain")).text, "Te paso con una persona del equipo.");
  await updateSettings(slug, { handoff_message: null });
  await refresh();
});

test("uses tools to call the business API, with encrypted headers", async () => {
  await addTool(tenant.id, {
    name: "lookup_order", description: "Status and tracking number of an order",
    url: `${mock}/api/orders/{number}`, headers: { Authorization: "Bearer t0k" },
    parameters: [{ name: "number", type: "string", description: "Order number", required: true }],
  });
  const raw = (await query("SELECT headers::text AS headers, headers_enc FROM agent_tools WHERE tenant_id=$1", [tenant.id])).rows[0];
  assert.equal(raw.headers, "{}");
  assert.match(raw.headers_enc, /^pq1:/);
  assert.ok(!raw.headers_enc.includes("t0k"));

  const r = await answer(tenant, [], "Where is my order 4521?");
  assert.equal(r.kind, "answer");
  assert.match(r.text, /TRACK-777/);
  assert.deepEqual(r.tools.map((t) => [t.name, t.input]), [["lookup_order", { number: "4521" }]]);
  assert.equal(calls.find((c) => c.url === "/api/orders/4521")?.auth, "Bearer t0k");

  const tool = await getTool(tenant.id, "lookup_order");
  assert.deepEqual(tool.headers, { Authorization: "Bearer t0k" });
  assert.match(await runTool(tool, { number: "999" }), /^Not found \(404\)/);
  assert.match(await runTool(tool, {}), /missing parameter number/);
  await assert.rejects(addTool(tenant.id, { name: "Bad Name", description: "x", url: `${mock}/x` }));
  await assert.rejects(addTool(tenant.id, { name: "other", description: "x", url: `${mock}/x/{id}` }), /\{id\}/);
});

test("encrypts secrets saved in plain text before encryption existed", async () => {
  await query(
    `INSERT INTO agent_tools (tenant_id, name, description, method, url, headers, parameters)
     VALUES ($1, 'legacy_tool', 'old tool', 'GET', $2, '{"X-Api-Key":"plain-key"}', '[]')`,
    [tenant.id, `${mock}/x`],
  );
  await query("UPDATE tenants SET chatwoot_bot_token='tok123' WHERE id=$1", [tenant.id]);
  // Plain values keep working until they are encrypted.
  assert.deepEqual((await getTool(tenant.id, "legacy_tool")).headers, { "X-Api-Key": "plain-key" });
  assert.equal((await refresh()).chatwoot_bot_token, "tok123");
  assert.ok((await countPlaintext()) >= 2);

  const report = await reencryptAll();
  assert.ok(report.tenantFields >= 1 && report.tools >= 1);
  assert.equal(await countPlaintext(), 0);
  assert.deepEqual((await getTool(tenant.id, "legacy_tool")).headers, { "X-Api-Key": "plain-key" });
  const { rows } = await query("SELECT headers::text AS h, headers_enc FROM agent_tools WHERE tenant_id=$1 AND name='legacy_tool'", [tenant.id]);
  assert.equal(rows[0].h, "{}");
  assert.match(rows[0].headers_enc, /^pq1:/);
  await query("DELETE FROM agent_tools WHERE tenant_id=$1 AND name='legacy_tool'", [tenant.id]);
});

test("webhook: answers, ignores repeats and hands off", async () => {
  const a = await handleEvent(tenant, msg(101, 7, "Do you ship to other cities?"));
  assert.equal(a.action, "answered");
  assert.equal((await handleEvent(tenant, msg(101, 7, "Do you ship to other cities?"))).action, "ignored");
  assert.equal(sentTo(7).length, 1);
  assert.equal(calls.at(-1)?.auth, "tok123");

  const h = await handleEvent(tenant, msg(102, 7, "I want to return a damaged product"));
  assert.equal(h.action, "handoff");
  assert.ok(calls.some((c) => c.url.endsWith("/conversations/7/toggle_status") && c.body.status === "open"));
  assert.ok(calls.some((c) => c.body?.private === true && /complaint/.test(c.body.content)));
  assert.equal(sentTo(7).at(-1)!.body.content, DEFAULT_HANDOFF_MESSAGE);

  // A human is handling it now: the message is stored but not answered.
  const later = await handleEvent(tenant, { ...msg(103, 7, "Can you help me?"), conversation: { id: 7, status: "open" } });
  assert.equal(later.action, "stored");
  // A question the knowledge does not cover: handed off as "no_info".
  const unknown = await handleEvent(tenant, msg(105, 11, "Do you have bicycle parking?"));
  assert.equal((unknown as any).category, "no_info");
  await handleEvent(tenant, {
    event: "message_created", id: 104, message_type: "outgoing", content: "Returns are accepted up to 30 days after purchase, with the invoice.",
    sender: { type: "user" }, conversation: { id: 7, status: "open" },
  });
});

test("webhook route: unknown tenant, wrong secret and a key that cannot decrypt", async () => {
  const app = createApp();
  const post = (path: string) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal((await post("/webhooks/chatwoot/nobody?secret=x")).status, 404);
  assert.equal((await post(`/webhooks/chatwoot/${slug}?secret=wrong`)).status, 401);
  const key = process.env.REPLYLINE_SECRET_KEY;
  process.env.REPLYLINE_SECRET_KEY = generateKey();
  const original = console.error;
  console.error = () => {};
  try {
    // The tenant exists but its secrets cannot be read: 500, so Chatwoot retries once the key is fixed.
    assert.equal((await post(`/webhooks/chatwoot/${slug}?secret=x`)).status, 500);
  } finally {
    console.error = original;
    process.env.REPLYLINE_SECRET_KEY = key;
  }
  const ok = await app.request(`/webhooks/chatwoot/${slug}?secret=${tenant.webhook_secret}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "conversation_updated" }),
  });
  assert.equal(ok.status, 200);
});

test("groups bursts of messages into one answer", async () => {
  await updateSettings(slug, { burst_seconds: 1 });
  await refresh();
  const first = handleEvent(tenant, msg(201, 8, "Hi"));
  await new Promise((ok) => setTimeout(ok, 300));
  const second = handleEvent(tenant, msg(202, 8, "how much is shipping within the city?"));
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.action, "grouped");
  assert.equal(r2.action, "answered");
  assert.equal((r2 as any).messages, 2);
  assert.equal(sentTo(8).length, 1);
  const { rows } = await query("SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=8 AND NOT handled", [tenant.id]);
  assert.equal(rows[0].n, 0);
  await updateSettings(slug, { burst_seconds: null });
  await refresh();
});

test("understands voice notes and images", async () => {
  const v = await handleEvent(tenant, msg(301, 9, "", { attachments: [{ file_type: "audio", data_url: `${mock}/media/voice.ogg` }] }));
  assert.equal(v.action, "answered");
  assert.equal((await monthUsage(tenant.id)).audio_seconds, 2.8, "the voice note's length is recorded for the tenant");
  const i = await handleEvent(tenant, msg(302, 9, "I already paid", { attachments: [{ file_type: "image", data_url: `${mock}/media/photo.jpg` }] }));
  assert.notEqual(i.action, "ignored");
  const { rows } = await query<{ content: string }>("SELECT content FROM messages WHERE tenant_id=$1 AND conversation_id=9 AND role='customer' ORDER BY id", [tenant.id]);
  assert.equal(rows[0].content, "[Voice note] Do you ship to other cities?");
  assert.match(rows[1].content, /^\[Image\] .*bank transfer receipt for \$50\nI already paid$/);
  // When the audio cannot be read, it asks the customer to type instead of making something up.
  const broken = await handleEvent(tenant, msg(303, 10, "", { attachments: [{ file_type: "audio", data_url: `${mock}/media/missing.ogg` }] }));
  assert.equal(broken.action, "answered");
  assert.match(sentTo(10)[0].body.content, /type it/);
});

test("learns from the resolved conversation", async () => {
  const r = await handleEvent(tenant, { event: "conversation_status_changed", status: "resolved", conversation: { id: 7, status: "resolved" } });
  assert.equal(r.action, "learned");
  const faqs = await listFaqs(tenant.id);
  assert.ok(faqs.some((f) => /Returns are accepted/.test(f.answer)));
});

test("web panel: access, approve FAQs, answer unanswered questions and run evals", async () => {
  const app = createApp();
  const token = await rotatePanelToken(slug);
  await refresh();
  assert.equal((await app.request(`/panel/${slug}?token=wrong`)).status, 401);
  assert.equal((await app.request(`/panel/${slug}/faqs`)).status, 401);

  const login = await app.request(`/panel/${slug}?token=${token}`);
  assert.equal(login.status, 302);
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  assert.match(login.headers.get("set-cookie")!, /HttpOnly/i);

  const page = await app.request(`/panel/${slug}/faqs`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const htmlText = await page.text();
  assert.match(htmlText, /<html lang="en">/);
  const csrf = htmlText.match(/name="csrf" value="([^"]+)"/)![1];
  const faq = (await listFaqs(tenant.id))[0];
  assert.ok(htmlText.includes(faq.id));

  const post = (path: string, data: Record<string, string>) => app.request(path, {
    method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(data).toString(),
  });
  assert.equal((await post(`/panel/${slug}/faqs`, { action: `approve:${faq.id}` })).status, 403);
  const approved = await post(`/panel/${slug}/faqs`, {
    csrf, action: `approve:${faq.id}`, [`q_${faq.id}`]: "Do you accept returns?", [`a_${faq.id}`]: "Yes, up to 30 days after purchase with the invoice.",
  });
  assert.equal(approved.status, 302);
  const [done] = await listFaqs(tenant.id, "approved");
  assert.equal(done.question, "Do you accept returns?");
  assert.equal((await search(tenant.id, "accept returns"))[0].title, "Do you accept returns?");

  const metrics = await app.request(`/panel/${slug}/metrics?days=7`, { headers: { cookie } });
  assert.equal(metrics.status, 200);
  assert.match(await metrics.text(), /Unanswered questions/);
  const added = await post(`/panel/${slug}/knowledge`, { csrf, question: "Do you sell wholesale?", answer: "Yes, from 12 units." });
  assert.equal(added.headers.get("location"), `/panel/${slug}/metrics?ok=added`);

  await addCase(tenant.id, { question: "How much is shipping within the city?", mustInclude: ["$8"], expectedSource: "Shipping and delivery" });
  const ran = await post(`/panel/${slug}/evals`, { csrf });
  assert.equal(ran.headers.get("location"), `/panel/${slug}/evals?ok=ran`);
  const evals = await app.request(`/panel/${slug}/evals`, { headers: { cookie } });
  assert.match(await evals.text(), /1 of 1 pass/);

  // A new token invalidates the previous session.
  await rotatePanelToken(slug);
  assert.equal((await app.request(`/panel/${slug}/faqs`, { headers: { cookie } })).status, 401);
});

test("evals: catches what fails", async () => {
  await addCase(tenant.id, { question: "I want to file a complaint", expect: "handoff" });
  await addCase(tenant.id, { question: "How much is shipping within the city?", mustInclude: ["doorstep"] });
  const run = await runEvals(tenant);
  assert.equal(run.total, 3);
  assert.equal(run.passed, 2);
  assert.match(run.results.find((r) => !r.passed)!.failures[0], /does not mention "doorstep"/);
});

test("metrics: resolution without a human, reasons and unanswered questions", async () => {
  const m = await getMetrics(tenant.id, 30);
  // Conversations 7 and 11 went to a human; the bot handled 8, 9 and 10 alone.
  assert.equal(m.conversations, 5);
  assert.equal(m.withoutHuman, 3);
  assert.equal(m.resolutionRate, 0.6);
  assert.equal(m.resolved, 1);
  assert.ok(m.handoffReasons.some((r) => r.category === "complaint"));
  assert.deepEqual(m.unanswered.map((u) => u.question), ["Do you have bicycle parking?"]);
  assert.ok(m.topDocuments.length > 0);
  assert.deepEqual(m.media.map((x) => [x.kind, x.ok, x.failed]), [["audio", 1, 1], ["image", 1, 0]]);
});

test("rotating the key re-encrypts every secret", async () => {
  const oldKey = process.env.REPLYLINE_SECRET_KEY!;
  process.env.REPLYLINE_SECRET_KEY = generateKey();
  // Before rotating, the new key cannot read anything.
  await assert.rejects(getTenant(slug), /Could not decrypt/);
  const report = await reencryptAll([oldKey]);
  assert.ok(report.tenantFields >= 2 && report.tools >= 1);
  assert.equal((await refresh()).chatwoot_bot_token, "tok123");
  assert.deepEqual((await getTool(tenant.id, "lookup_order")).headers, { Authorization: "Bearer t0k" });
  // And the old key no longer works.
  const newKey = process.env.REPLYLINE_SECRET_KEY;
  process.env.REPLYLINE_SECRET_KEY = oldKey;
  await assert.rejects(getTenant(slug), /Could not decrypt/);
  process.env.REPLYLINE_SECRET_KEY = newKey;
});

test("a machine with only the public key can add tenants and tools but not read secrets", async () => {
  const key = process.env.REPLYLINE_SECRET_KEY!;
  const { formatPublicKey, parsePrivateKey } = await import("../src/core/secrets.js");
  delete process.env.REPLYLINE_SECRET_KEY;
  process.env.REPLYLINE_PUBLIC_KEY = formatPublicKey(parsePrivateKey(key).public);
  const other = `${slug}-pub`;
  try {
    const created = await createTenant({ slug: other, name: "Public only", botToken: "pub-token" });
    assert.match(created.webhook_secret, /^[0-9a-f]{36}$/);
    await addTool(created.id, { name: "pub_tool", description: "x", url: `${mock}/x`, headers: { "X-Key": "pub-key" } });
    const read = await getTenant(other);
    assert.equal(read.name, "Public only");
    assert.throws(() => read.webhook_secret, /encrypted: set REPLYLINE_SECRET_KEY/);
    assert.ok(!("headers" in { ...(await getTool(created.id, "pub_tool")) }));
  } finally {
    delete process.env.REPLYLINE_PUBLIC_KEY;
    process.env.REPLYLINE_SECRET_KEY = key;
  }
  // Back on a machine with the private key, everything decrypts.
  const t = await getTenant(other);
  assert.equal(t.chatwoot_bot_token, "pub-token");
  assert.deepEqual((await getTool(t.id, "pub_tool")).headers, { "X-Key": "pub-key" });
  await query("DELETE FROM tenants WHERE id=$1", [t.id]);
});

test("examples only pair public customer messages with adjacent human answers", () => {
  const q = { message_type: 0, sender: { type: "contact" }, content: "Is there a bus nearby?", created_at: 10 };
  const a = { message_type: 1, sender: { type: "user" }, content: "Yes, the stop is across the street.", created_at: 11 };
  const select = (...messages: unknown[]) => selectPairs(exampleTurns(25, messages));
  assert.deepEqual(select(q, { ...a, private: true }, a), [{ question: q.content, answer: a.content, thread: "25" }]);
  for (const variant of [{ sender: { type: "agent_bot" } }, { sender: null }, { attachments: [{}] },
    { status: "failed" }, { template_params: {} }, { created_at: 86411 }, { content_attributes: { deleted: true } }])
    assert.deepEqual(select(q, { ...a, ...variant }, a), []);
  assert.deepEqual(select(q, { ...a, private: true }), []);
});

test("examples require review, isolate tenants, mask identifiers and keep evaluation separate", async () => {
  const id = tenant.id, app = createApp(), path = `/panel/${slug}/examples`;
  const token = await rotatePanelToken(slug);
  const headers = { cookie: "rl_panel=" + token };
  const get = () => app.request(path+"?new=1", { headers });
  assert.equal((await app.request(path, { method:"POST", headers:{...headers, origin:"null"} })).status,403);
  const post = (fields: Record<string,string>) => app.request(path, { method: "POST", headers, body: new URLSearchParams(fields).toString() });
  assert.equal((await app.request(path)).status, 401);
  const csrf = (await (await get()).text()).match(/name="csrf" value="([^"]+)"/)![1];
  assert.equal((await post({ action: "collect" })).status, 403);
  const input = { thread: "thread-a", question: "Write to me at person@example.org", answer: "Call 1234567890 or see https://example.org/private" };
  assert.equal((await queueExamples(id, "import", [input], true)).queued, 0);
  assert.equal((await listExamples(id, "pending")).items.length, 0);
  assert.deepEqual(await queueExamples(id, "import", [input,input]), { candidates: 2, new: 1, duplicates: 1, queued: 1 });
  const [item] = (await listExamples(id,"pending")).items;
  assert.equal(item.question, "Write to me at [email]");
  assert.equal(item.answer, "Call [number] or see [link]");
  assert.deepEqual(await exportExamples(id, "training"), []);
  await assert.rejects(exportExamples(id, "pending"));
  await assert.rejects(reviewExample("00000000-0000-0000-0000-000000000000",item.id,"training",{},"cli"));
  const form = { csrf, action: "evaluation", id: item.id, question: "Where can I write?", answer: "Use the <support> form." };
  assert.equal((await post(form)).status, 422);
  assert.equal((await post({ ...form, checked:"on" })).status, 302);
  assert.equal((await post({ ...form, checked:"on" })).status, 422);
  assert.deepEqual(await exportExamples(id,"evaluation"), [{question:form.question,answer:form.answer}]);
  const html = await (await app.request(path+"?status=evaluation",{headers})).text();
  assert.match(html,/&lt;support&gt;/);
  assert.doesNotMatch(html,/person@example|1234567890|thread-a/);
  await queueExamples(id,"import",[{ ...input, question:"Another question" }]);
  const [next] = (await listExamples(id,"pending")).items;
  await assert.rejects(reviewExample(id,next.id,"training",{},"cli"),/one set/);
  await assert.rejects(reviewExample(id,next.id,"evaluation",{ question:form.question },"cli"),/already approved/);
  assert.equal((await post({csrf,action:"rejected",id:next.id})).status,302);
  assert.equal((await listExamples(id,"rejected")).items[0].answer,"");
  assert.equal((await queueExamples(id,"import",[input])).queued,0);
  assert.equal((await post({csrf,action:"add",question:"Do you deliver?",answer:"Yes, within the city."})).status,302);
  assert.equal((await listExamples(id,"pending","deliver")).items.length,1);
  if (process.env.PANEL_PREVIEW_FILE) {
    await queueExamples(id,"manual",[{question:"Can I move my appointment to Friday?",answer:"Which time on Friday works for you? I can send a request to reception."}]);
    writeFileSync(process.env.PANEL_PREVIEW_FILE, (await (await app.request(path,{headers})).text()).replaceAll(csrf,""));
  }
  assert.deepEqual(await exportExamples(id,"training"),[]);
  await refresh();
});

test("feedback keeps live bursts and blind comparisons private, editable and separate", async () => {
  const app = createApp(), path = `/panel/${slug}/feedback`;
  const token = await rotatePanelToken(slug), headers = { cookie: "rl_panel=" + token };
  const get = async (params: string) => (await app.request(path + params, { headers })).text();
  const post = (params: string, fields: Record<string,string>) => app.request(path + params, {
    method: "POST", headers, body: new URLSearchParams(fields).toString(),
  });
  const login = await app.request(`/panel/${slug}?token=${token}&tab=feedback`);
  assert.equal(login.headers.get("location"),path);
  const id = tenant.id, conversationId = -10501;
  const customer = (content: string) => saveMessage(id, { conversationId, role: "customer", content });
  const first = (await customer("I'd like to reschedule."))!;
  const second = (await customer("Friday at person@example.org <script>"))!;
  await customer("Newer text while the bot was thinking");
  await commitTurn(id, conversationId, { botReply: "Would the afternoon work? 1234567890", burstIds: [first,second] });
  const live = "?source=bot", pair = "?source=comparisons";
  assert.equal((await app.request(path)).status,401);
  assert.match(await get(live),/review is off/);
  assert.doesNotMatch(await get(live),/reschedule/);
  await updateSettings(slug, { review_replies:true });
  const page = await get(live);
  assert.match(page,/reschedule\.\nFriday at \[email\] &lt;script&gt;/);
  assert.doesNotMatch(page,/Newer text|1234567890|person@example/);
  const csrf = page.match(/name="csrf" value="([^"]+)"/)![1];
  const messageId = page.match(/name="id" value="(\d+)"/)![1];
  const fields = { source:"bot", revision:"0", id:messageId, ...fieldsOf(review([2],{ideal:"Friday works. Ask me at person@example.org."})) };
  assert.equal((await post(live,fields)).status,403);
  assert.equal((await post(live,{...fields,csrf,score0:""})).status,422);
  assert.equal((await post(live,{...fields,csrf,id:String(first)})).status,422);
  assert.equal((await post(live,{...fields,csrf})).status,302);
  assert.equal((await post(live,{...fields,csrf,ideal:""})).status,422);
  const [saved] = await exportFeedback(id,"bot");
  assert.deepEqual(saved.preferences,[{chosen:"Friday works. Ask me at [email]",rejected:"Would the afternoon work? [number]",basis:"rewrite",strength:3}]);
  assert.match(await get(live+"&view=reviewed"),/Ask me at \[email\]/);
  assert.equal((await post(live,{...fields,csrf,...fieldsOf(review([5])),ideal:"",revision:"1"})).status,302);
  const [{replies:[rescored]}] = await exportFeedback(id,"bot");
  assert.deepEqual([rescored.text,rescored.rating,rescored.score,rescored.correction],["Would the afternoon work? [number]","good",5,undefined]);
  const candidates = [{label:"Model One",text:"What day and time would work better for you? I can check the schedule."},
    {label:"Model Two",text:"Your appointment has been moved to Monday morning."}];
  const data = { question:"Can I move my Friday appointment?", candidates };
  assert.equal((await importComparisons(id,[data],true)).queued,0);
  assert.equal((await importComparisons(id,[data,{...data,candidates:[...candidates].reverse()}])).queued,1);
  const blind = await get(pair);
  if (process.env.FEEDBACK_PREVIEW_FILE) writeFileSync(process.env.FEEDBACK_PREVIEW_FILE,blind.replaceAll(csrf,""));
  assert.doesNotMatch(blind,/Model One|Model Two/);
  assert.match(blind,/I can check the schedule/);
  const comparisonId = blind.match(/name="id" value="(\d+)"/)![1];
  const other = await createTenant({slug:slug+"-other",name:"Other"});
  try {
    assert.equal((await feedbackPage(other.id,"comparisons","pending",1)).total,0);
    await assert.rejects(rateReply(other.id,"comparisons",comparisonId,0,review([5,1])));
    await assert.rejects(rateReply(other.id,"bot",messageId,0,review([5])));
  } finally {
    await query("DELETE FROM tenants WHERE id=$1",[other.id]);
  }
  const votes = {csrf,source:"comparisons",revision:"0",id:comparisonId,...fieldsOf(review([5,1]))};
  assert.equal((await post(pair,{...votes,score1:"maybe"})).status,422);
  assert.equal((await post(pair,votes)).status,302);
  assert.match(await get(pair),/All caught up/);
  assert.match(await get(pair+"&view=reviewed"),/Model One/);
  const [compared] = await exportFeedback(id,"comparisons");
  assert.deepEqual(compared.preferences,[{chosen:compared.replies[0].text,rejected:compared.replies[1].text,basis:"preference",strength:3}]);
  assert.equal((await post(pair,{...votes,...fieldsOf(review([5,5])),revision:"1"})).status,302);
  assert.deepEqual((await exportFeedback(id,"comparisons"))[0].preferences,[]);
  await customer("A question from before the upgrade");
  const legacy = await saveMessage(id,{conversationId,role:"bot",content:"Legacy reply"});
  // Saved before scores existed: it stays readable, keeps its rewrite and can be scored later.
  await query("INSERT INTO reply_feedback(tenant_id,message_id,ratings,revision,reviewed_at) VALUES ($1,$2,$3,1,now())",
    [id,legacy,JSON.stringify([{rating:"corrected",correction:"Better reply"}])]);
  assert.equal((await feedbackPage(id,"bot","unscored",1)).size,1);
  assert.match(await get(live+"&view=unscored"),/Earlier review: Rewrite[^]*name="ideal"[^>]*>Better reply</);
  const [older] = await exportFeedback(id,"bot");
  assert.equal(older.question,"A question from before the upgrade");
  assert.equal(older.previous,true);
  assert.deepEqual(older.preferences,[]);
  assert.deepEqual(await exportExamples(id,"training"),[]);
  await updateSettings(slug,{review_replies:null});
  assert.equal((await post(live,{...fields,csrf,revision:"2"})).status,422);
  await refresh();
});

test("editing a document rebuilds its search", async () => {
  const d = (await listDocuments(tenant.id)).find((x) => x.title === "Payment methods")!;
  await updateDocument(tenant.id, d.id, { content: "We accept cards, bank transfers, PayPal and Apple Pay." });
  assert.equal((await search(tenant.id, "Apple Pay"))[0].title, "Payment methods");
});

test("review rounds limit access, keep votes independent and require an explicit decision", async () => {
  const app = createApp(), t = await createTenant({slug:slug+"-review",name:"Willow Clinic"});
  try {
    const root = "/panel/"+t.slug, path = root+"/feedback/rounds";
    const admin = {cookie:"rl_panel="+await rotatePanelToken(t.slug)};
    const post = (url:string,headers:Record<string,string>,body:Record<string,string>)=>
      app.request(url,{method:"POST",headers,body:new URLSearchParams(body).toString()});
    const csrfOf = (body:string)=>body.match(/name="csrf" value="([^"]+)"/)![1];
    const csrf = csrfOf(await (await app.request(path,{headers:admin})).text());
    const created = await post(path,admin,{csrf,action:"create",name:"Scheduling"});
    const url = created.headers.get("location")!, round = url.split("=")[1];
    assert.ok(reviews.uuid(round));
    await importComparisons(t.id,[{question:"Do you have an opening?",candidates:[{text:"First",label:"Model One"},{text:"Second",label:"Model Two"}]}]);
    const pair = (await feedbackPage(t.id,"comparisons","pending",1)).item;
    const draft = {id:pair.id,question:"Can I reschedule?",replies:["Which day works best?","Already booked."]};
    const add = url+"&add=comparisons";
    assert.equal((await post(add,admin,{csrf,action:"add"})).status,422);
    assert.equal((await app.request(url+"&add=bot",{headers:admin})).status,403);
    assert.equal(await reviews.addCases(tenant.id,round,"comparisons",[draft]),0);
    assert.equal(await reviews.addCases(t.id,round,"comparisons",[draft]),1);
    assert.equal(await reviews.addCases(t.id,round,"comparisons",[draft]),0);
    const id = (await reviews.results(t.id,round,1))[0].id;
    const invite = await post(url+"&view=team",admin,{csrf,action:"invite",name:"Alex"});
    const [,portal,token] = (await invite.text()).match(/value="(\/panel\/[^"]+\/review\/[a-f0-9-]+)#([\w-]+)"/)!;
    const reviewer = portal.split("/").pop()!;
    assert.equal((await app.request(portal,{headers:admin})).status,401);
    assert.equal((await post(portal,{origin:"https://wrong.invalid",host:"workspace"},{key:token})).status,403);
    const login = await post(portal,{},{key:token});
    assert.equal(login.status,302);
    const cookie = login.headers.get("set-cookie")!;
    assert.match(cookie,/HttpOnly/);
    const me = {cookie:cookie.split(";")[0]};
    assert.equal((await app.request(path,{headers:me})).status,401);
    assert.equal(await reviews.access(tenant.id,reviewer,token),undefined);
    const page = await (await app.request(portal,{headers:me})).text();
    const reviewerCsrf = csrfOf(page);
    assert.match(page,/Can I reschedule/);
    assert.doesNotMatch(page,/FAQs|an opening|Model One|Model Two|Bot replies/);
    if (process.env.REVIEW_PREVIEW_FILE) writeFileSync(process.env.REVIEW_PREVIEW_FILE,page.replaceAll(reviewerCsrf,""));
    const input = {csrf:reviewerCsrf,id,revision:"0",size:"2",verdict:"rated",...fieldsOf(review([5,1])),note:"private comment"};
    assert.equal((await post(portal,me,{...input,csrf})).status,403);
    assert.equal((await post(portal,me,input)).status,302);
    assert.equal((await post(portal,me,input)).status,422);
    const bob = await reviews.invite(t.id,round,"Blair"), access = (await reviews.access(t.id,bob.id,bob.token))!;
    const second = await reviews.assignment(access,false,1);
    assert.equal(second.item.ratings,null);
    assert.equal(second.item.note,null);
    const ratings = review([1,5],{reason:"private reason"});
    const elsewhere = await reviews.createRound(t.id,"Elsewhere");
    await reviews.addCases(t.id,elsewhere,"comparisons",[draft]);
    const other = (await reviews.results(t.id,elsewhere,1))[0];
    await assert.rejects(reviews.vote(access,other.id,0,"rated",ratings,""));
    await assert.rejects(reviews.vote(access,id,0,"unsafe",ratings,""));
    await reviews.vote(access,id,0,"unsafe",ratings,"Unsupported guarantee");
    await assert.rejects(reviews.decide(t.id,round,id,2,reviewer),/safety flags/);
    assert.deepEqual(await reviews.approvedReviews(t.id,round),[]);
    await reviews.vote(access,id,1,"unsure",ratings,"");
    assert.equal((await reviews.results(t.id,round,1,true)).length,1);
    await assert.rejects(reviews.decide(t.id,round,id,3,bob.id));
    await reviews.vote(access,id,2,"rated",ratings,"");
    assert.equal((await reviews.results(t.id,round,1,true)).length,1);
    await assert.rejects(reviews.decide(t.id,round,id,3,reviewer));
    await reviews.decide(t.id,round,id,4,reviewer);
    await assert.rejects(reviews.vote(access,id,3,"rated",ratings,""));
    const data = await reviews.approvedReviews(t.id,round);
    assert.deepEqual(data[0].preferences,[{chosen:draft.replies[0],rejected:draft.replies[1],basis:"preference",strength:3}]);
    assert.equal(data[0].replies[0].scores!.accuracy,5);
    assert.doesNotMatch(JSON.stringify(data),/Alex|Blair|private/);
    assert.deepEqual(await reviews.approvedReviews(tenant.id,round),[]);
    assert.equal((await feedbackPage(t.id,"comparisons","pending",1)).size,1);
    const next = await reviews.invite(t.id,round,"",reviewer);
    assert.equal((await app.request(portal,{headers:me})).status,401);
    assert.ok(await reviews.access(t.id,reviewer,next.token));
    await reviews.revoke(t.id,round,reviewer);
    assert.equal(await reviews.access(t.id,reviewer,next.token),undefined);
    await query("UPDATE reviewers SET expires_at=now() WHERE tenant_id=$1 AND round_id=$2 AND id=$3",[t.id,round,bob.id]);
    assert.equal(await reviews.access(t.id,bob.id,bob.token),undefined);
  } finally {
    await query("DELETE FROM tenants WHERE id=$1",[t.id]);
  }
});
