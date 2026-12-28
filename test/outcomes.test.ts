import "./env.js";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createApp } from "../src/channels/webhook.js";
import { handleApiMessage } from "../src/channels/api.js";
import { closeDb, migrate, query } from "../src/core/db.js";
import { applyConfig, exportConfig, planConfig } from "../src/core/config-io.js";
import { createTenant, rotateApiKey, rotatePanelToken, type Tenant } from "../src/core/tenants.js";
import { conversationOutcomes, listGoals, outcomeFailures, outcomeReport, recordOutcome, saveGoal } from "../src/core/outcomes.js";

const app = createApp();
const slug = `outcomes-${Date.now()}`;
const goal = { goal: "paid", name: "Order paid", active: true };
const event = { id: "event-001", goal: goal.goal, conversation_id: 42, status: "pending", human_minutes: 2 };
let shop: Tenant, other: Tenant, key: string, otherKey: string;
const send = (body: unknown, token = key, tenant = slug) => app.request(`/v1/tenants/${tenant}/outcomes`, {
  method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
});

before(async () => {
  await migrate();
  shop = await createTenant({ slug, name: "Shop" });
  other = await createTenant({ slug: slug + "-b", name: "Other" });
  key = await rotateApiKey(slug);
  otherKey = await rotateApiKey(other.slug);
  await query(`INSERT INTO messages (tenant_id,conversation_id,role,content)
    SELECT $1,id,'customer','Private message' FROM generate_series(42,47) id`, [shop.id]);
  await handleApiMessage(shop, { conversation_id: "42", role: "agent", message: { text: "Private reply" } });
  await saveGoal(shop.id, goal);
});

after(async () => {
  await query("DELETE FROM tenants WHERE slug=ANY($1::text[])", [[slug, slug + "-b", slug + "-copy"]]);
  await closeDb();
});

test("HTTP requires this tenant's key, a local conversation and an active goal", async () => {
  assert.equal((await send(event, "")).status, 401);
  assert.equal((await send(event, otherKey)).status, 401);
  await saveGoal(other.id, goal);
  assert.equal((await send(event, otherKey, other.slug)).status, 404);
  assert.equal((await send({ ...event, conversation_id: "42" }, otherKey, other.slug)).status, 404);
  assert.equal((await send({ ...event, goal: "unknown" })).status, 404);
  assert.equal((await send({ ...event, conversation_id: "not-yet" })).status, 404);
  assert.equal((await query("SELECT 1 FROM channel_conversations WHERE tenant_id=$1 AND external_id='not-yet'", [shop.id])).rowCount, 0);
  await query("INSERT INTO messages (tenant_id,conversation_id,role,content) VALUES ($1,42,'human','Private')", [other.id]);
  assert.deepEqual(await (await send(event, otherKey, other.slug)).json(), { result: "recorded" });
  assert.equal((await outcomeReport(shop.id)).goals[0].pending, 0);
  assert.equal((await outcomeReport(other.id)).goals[0].close_rate, null);
});

test("strict requests never echo notes, keys, IDs or validation payloads", async () => {
  for (const invalid of [
    { reason: "private@example.org", status: "failure" }, { reason: "no_show" }, { status: "failure" },
    { status: "paid" }, { conversation_id: -1 }, { conversation_id: 0 }, { conversation_id: "a\0b" },
    { human_minutes: -1 }, { human_minutes: 0.5 }, { human_minutes: undefined }, { human_minutes: 600000 },
    { id: "" }, { constructor: "private" }, { ["__proto__"]: "private" }, { "private@example.org": key },
  ]) {
    const res = await send({ ...event, ...invalid });
    assert.equal(res.status, 400);
    assert.doesNotMatch(await res.text(), /private|rlk_|event-001/);
  }
  assert.equal((await send({ ...event, notes: "a".repeat(4096) })).status, 413);
});

test("concurrent and delayed retries cannot double count or revert newer results", async () => {
  const replies = await Promise.all(Array.from({ length: 6 }, async () => (await send(event)).json()));
  assert.equal(replies.filter((r) => r.result === "recorded").length, 1);
  assert.equal(replies.filter((r) => r.result === "duplicate").length, 5);
  assert.equal((await send({ ...event, status: "success" })).status, 409);
  assert.equal((await send({ ...event, id: "paid", status: "success", human_minutes: 10 })).status, 200);
  assert.deepEqual(await (await send(event)).json(), { result: "duplicate" });
  const report = await outcomeReport(shop.id);
  assert.deepEqual(report.goals[0], { ...goal, pending: 0, failure: 0, success: 1, human_minutes: 10, close_rate: 1, closes_per_human_hour: 6 });
});

test("group failures across channels, keep app IDs distinct and exclude pending from the close rate", async () => {
  for (const [i, ref] of ["42", 43].entries()) {
    const result = await send({ ...event, id: `fail-${i}`, conversation_id: ref, status: "failure", reason: "no_reply", human_minutes: 4 });
    assert.equal(result.status, 200);
  }
  await recordOutcome(shop.id, { ...event, id: "waiting", conversation_id: 44 });
  const report = await outcomeReport(shop.id);
  assert.deepEqual(report.goals[0], { ...goal, pending: 1, failure: 2, success: 1, human_minutes: 20, close_rate: 1/3, closes_per_human_hour: 3 });
  assert.equal(report.failures[0].count, 2);
  assert.doesNotMatch(JSON.stringify(report), /conversation_id|Private|event-001/);
  assert.deepEqual(await outcomeFailures(other.id), []);
  const corrected = { ...event, id: "correction", conversation_id: 43, status: "success", human_minutes: 0 };
  await recordOutcome(shop.id, corrected);
  const [failure] = await outcomeFailures(shop.id);
  assert.equal(failure.count, 1);
  assert.equal("conversation_id" in failure, false);
  const { rows: [apiConv] } = await query<{ conversation_id: number }>(
    "SELECT conversation_id FROM channel_conversations WHERE tenant_id=$1 AND channel='api' AND external_id='42'", [shop.id]);
  assert.ok(apiConv.conversation_id < 0);
  assert.equal((await conversationOutcomes(shop.id, apiConv.conversation_id))[0].status, "failure");
  assert.equal((await conversationOutcomes(shop.id, 43))[0].status, "success");
  await query("UPDATE outcomes SET updated_at=now()-interval '40 days' WHERE tenant_id=$1 AND conversation_id=43", [shop.id]);
  await recordOutcome(shop.id, { ...corrected, id: "unchanged" });
  assert.equal((await outcomeReport(shop.id)).goals[0].success, 1);
  assert.equal((await outcomeReport(shop.id, 90)).goals[0].success, 2);
});

test("config copies only goals, handles legacy files and preserves results when pruning", async () => {
  const file = await exportConfig(shop);
  assert.deepEqual(file.goals, [goal]);
  assert.doesNotMatch(JSON.stringify(file), /no_reply|event-001|Private|human_minutes/);
  const clone = { slug: slug + "-copy" };
  assert.deepEqual((await applyConfig(file, clone)).errors, []);
  const plan = await planConfig(file, clone);
  assert.equal(plan.plan.summary.update, 0);
  assert.equal((await outcomeReport(plan.tenant!.id)).goals[0].closes_per_human_hour, null);
  assert.ok((await planConfig({ ...file, goals: [goal, goal] })).plan.errors.length);
  await applyConfig({ ...file, goals: undefined }, { prune: true });
  assert.deepEqual(await listGoals(shop.id), [goal]);
  await applyConfig({ ...file, goals: [] }, { prune: true });
  assert.equal((await listGoals(shop.id))[0].active, false);
  assert.equal((await send({ ...event, id: "after-retirement" })).status, 404);
  assert.deepEqual(await (await send(event)).json(), { result: "duplicate" });
  assert.equal((await outcomeReport(shop.id)).goals[0].success, 1);
  await applyConfig(file);
});

test("CLI defines a second goal and records a zero-minute result without inflating the hourly rate", async () => {
  const run = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    ["--import", "tsx", "src/cli/index.ts", "--tenant", slug, "outcomes", ...args, "--json"])).stdout);
  assert.equal((await run("goal", "visit", "--name", "Appointment attended")).active, true);
  assert.equal((await run("record", "visit", "success", "--minutes", "0", "--chatwoot", "42", "--id", "visit")).result, "recorded");
  const report = await run("report");
  assert.equal(report.goals.length, 2);
  assert.equal(report.goals[0].closes_per_human_hour, null);
  assert.equal(report.goals[0].success, 1);
});

test("panel uses CSRF and private responses, preselects Inbox conversations and links only categories to Learn", async () => {
  const token = await rotatePanelToken(slug);
  const headers = { cookie: `rl_panel=${token}` };
  const { rows: [sample] } = await query<{ conversation_id: number }>(
    "SELECT conversation_id FROM channel_conversations WHERE tenant_id=$1 AND channel='api' AND external_id='42'", [shop.id]);
  const url = `/panel/${slug}/outcomes?conversation=${sample.conversation_id}&goal=paid&days=90`;
  assert.equal((await app.request(url)).status, 401);
  const page = await app.request(url, { headers });
  assert.equal(page.headers.get("cache-control"), "private, no-store");
  const body = await page.text();
  assert.match(body, /learn\?goal=paid&amp;reason=no_reply&amp;days=90/);
  assert.match(body, /value="failure" checked/);
  assert.doesNotMatch(body, /Private reply|Private message/);
  const input = (name: string) => body.match(new RegExp(`name="${name}" value="([^"]+)"`))![1];
  const fields = { action: "record", goal: "paid", id: input("id"), minutes: "4", status: "success" };
  const post = (data: Record<string, string>) => app.request(url, { method: "POST", headers, body: new URLSearchParams(data).toString() });
  assert.equal((await post(fields)).status, 403);
  assert.equal((await post({ ...fields, csrf: input("csrf") })).status, 302);
  assert.deepEqual(await outcomeFailures(shop.id), []);
});
