// The monthly AI budget and config as code (export / apply), end to end on real Postgres with fake models.
import "./env.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDb, migrate, query } from "../src/core/db.js";
import { createTenant, getTenant, updateSettings } from "../src/core/tenants.js";
import { addDocument, listDocuments } from "../src/core/knowledge.js";
import { addTool, getTool, listTools } from "../src/core/tools.js";
import { checkFlow, listFlows, saveFlow } from "../src/core/flows.js";
import { addCase, listCases } from "../src/core/evals.js";
import { handleApiMessage } from "../src/channels/api.js";
import { monthUsage, overBudget, budgetShare } from "../src/core/budget.js";
import { applyConfig, canon, configJsonSchema, exportConfig, planConfig } from "../src/core/config-io.js";

const stamp = Date.now();
const A = `cfg-a-${stamp}`;
const B = `cfg-b-${stamp}`;
const exampleFlow = () => checkFlow(JSON.parse(readFileSync("examples/flows/support.json", "utf8")), { tools: ["lookup_order"] }).flow!;

after(async () => {
  await query("DELETE FROM tenants WHERE slug LIKE 'cfg-%'");
  await closeDb();
});

test("setup", async () => {
  await migrate();
  await query("DELETE FROM tenants WHERE slug LIKE 'cfg-%'");
  const t = await createTenant({ slug: A, name: "Budget Store", systemPrompt: "Be brief." });
  await addDocument(t.id, { title: "Shipping", content: "We ship to Canada and Mexico in 8 business days." });
  await addTool(t.id, {
    name: "lookup_order", description: "Order status", url: "https://api.example.com/orders/{number}",
    headers: { Authorization: "Bearer secret-123" },
    parameters: [{ name: "number", type: "string", description: "Order number", required: true }],
  });
  await saveFlow(t.id, exampleFlow());
  await addCase(t.id, { question: "do you ship to Canada?", mustInclude: ["Canada"] });
  await updateSettings(A, { entry_flow: "support", handoff_labels: ["human"] });
});

test("budget: usage is recorded per tenant; once used up the agent hands off and menus keep answering", async () => {
  let t = await getTenant(A);
  const ask = (id: string, text: string, conv = "b1") => handleApiMessage(t, { conversation_id: conv, message: { id, text }, buttons: false });

  // The menu answers without the model; a free-text question goes to the agent and is metered.
  const menu = await ask("m1", "hi");
  assert.equal(menu.result, "answered");
  const before = await monthUsage(t.id);
  const ai = await ask("m2", "do you ship to Canada?");
  assert.equal(ai.result, "answered");
  const used = await monthUsage(t.id);
  assert.ok(used.calls > before.calls, "the agent's call is recorded");
  assert.ok(used.input_tokens > before.input_tokens && used.output_tokens > before.output_tokens);

  // A budget already used up: the AI agent steps aside, nothing more is spent.
  t = await updateSettings(A, { budget: { monthly_tokens: 1 } });
  assert.ok(overBudget({ monthly_tokens: 1 }, used));
  const spent = (await monthUsage(t.id)).calls;
  const out = await ask("m3", "do you ship to Mexico?", "b2");
  // b2 is new: the entry flow greets first, so go past the menu with a free-text question.
  const q = out.result === "answered" ? await ask("m4", "what are your opening hours on sunday?", "b2") : out;
  assert.equal(q.result, "handoff");
  assert.equal(q.handoff?.category, "budget");
  assert.equal(q.status, "human");
  assert.equal((await monthUsage(t.id)).calls, spent, "no model call was made");

  // Menus still answer a new conversation.
  const fresh = await ask("m5", "menu", "b3");
  assert.equal(fresh.result, "answered");
  assert.ok(fresh.replies.length > 0);
});

test("budget: crossing the warning line and the limit logs one event each", async () => {
  let t = await updateSettings(A, { budget: null });
  // What one agent answer costs, to set a budget a few answers away.
  const u0 = await monthUsage(t.id);
  await handleApiMessage(t, { conversation_id: "w-probe", message: { id: "x", text: "menu" }, buttons: false });
  await handleApiMessage(t, { conversation_id: "w-probe", message: { id: "y", text: "tell me about shipping times" }, buttons: false });
  const u = await monthUsage(t.id);
  const limit = u.tokens + 6 * (u.tokens - u0.tokens);
  // The warning line sits about half way between today's usage and the limit.
  const warnAt = (u.tokens + 2.5 * (u.tokens - u0.tokens)) / limit;
  t = await updateSettings(A, { budget: { monthly_tokens: limit, warn_at: warnAt } });
  await query("DELETE FROM agent_events WHERE tenant_id=$1 AND kind='budget'", [t.id]);
  for (let i = 0; i < 12 && !overBudget({ monthly_tokens: limit }, await monthUsage(t.id)); i++) {
    await handleApiMessage(t, { conversation_id: `w${i}`, message: { id: "x", text: "menu" }, buttons: false });
    await handleApiMessage(t, { conversation_id: `w${i}`, message: { id: "y", text: `tell me about shipping times number ${i}` }, buttons: false });
  }
  const { rows } = await query<{ level: string }>(
    "SELECT detail->>'level' AS level FROM agent_events WHERE tenant_id=$1 AND kind='budget' ORDER BY id", [t.id]);
  assert.deepEqual(rows.map((r) => r.level), ["warning", "exceeded"]);
  assert.ok(budgetShare({ monthly_tokens: limit }, await monthUsage(t.id)) >= 1);
  await updateSettings(A, { budget: null });
});

test("config: export carries no secrets and applies to a new tenant; a second apply changes nothing", async () => {
  const file = await exportConfig(await getTenant(A), { knowledge: true });
  const text = JSON.stringify(file);
  assert.ok(!text.includes("secret-123"), "tool keys never reach the file");
  assert.equal(file.tools[0].headers.Authorization, "${env:REPLYLINE_LOOKUP_ORDER_AUTHORIZATION}");

  // On a new tenant the key must come from the environment.
  const missing = await planConfig(file, { slug: B, env: {} });
  assert.match(missing.plan.errors.join("\n"), /REPLYLINE_LOOKUP_ORDER_AUTHORIZATION/);
  assert.equal(missing.plan.creates_tenant, true);

  const env = { REPLYLINE_LOOKUP_ORDER_AUTHORIZATION: "Bearer prod-456" };
  const plan = await applyConfig(file, { slug: B, env });
  assert.deepEqual(plan.errors, []);
  const b = await getTenant(B);
  assert.equal(b.system_prompt, "Be brief.");
  assert.equal(b.settings.entry_flow, "support");
  assert.equal((await getTool(b.id, "lookup_order")).headers.Authorization, "Bearer prod-456");
  assert.equal((await listFlows(b.id)).length, 1);
  assert.equal((await listCases(b.id)).length, 1);
  assert.equal((await listDocuments(b.id)).length, 1);

  const again = await planConfig(file, { slug: B, env });
  assert.deepEqual({ ...again.plan.summary, unchanged: 0 }, { create: 0, update: 0, delete: 0, unchanged: 0 });
  // Exporting B gives the same setup as A.
  const fromB = await exportConfig(b, { knowledge: true });
  const strip = (x: any) => ({ ...x, tenant: { ...x.tenant, slug: "" }, knowledge: x.knowledge.map((d: any) => ({ ...d, id: "", source_ref: "" })) });
  assert.equal(canon(strip(fromB)), canon(strip(file)));
});

test("config: changes, prune and validation", async () => {
  const env = { REPLYLINE_LOOKUP_ORDER_AUTHORIZATION: "Bearer prod-456" };
  const file: any = await exportConfig(await getTenant(B), { knowledge: true });

  // A broken flow reference stops the whole apply before anything is written.
  const broken = structuredClone(file);
  broken.tenant.settings.entry_flow = "nope";
  broken.tenant.name = "Should not be saved";
  const bad = await applyConfig(broken, { env });
  assert.match(bad.errors.join("\n"), /entry_flow/);
  assert.equal((await getTenant(B)).name, "Budget Store");

  // Without --prune, items missing from the file stay; with it, they go.
  const slim = structuredClone(file);
  slim.tools = [];
  slim.flows = [];
  delete slim.tenant.settings.entry_flow;
  slim.evals[0].must_include = ["Canada", "Mexico"];
  slim.tenant.system_prompt = null;
  const keep = await planConfig(slim, { env });
  assert.equal(keep.plan.summary.delete, 0);
  const pruned = await applyConfig(slim, { env, prune: true });
  assert.deepEqual(pruned.errors, []);
  assert.ok(pruned.summary.delete >= 3);
  const b = await getTenant(B);
  assert.equal(b.system_prompt, null);
  assert.equal(b.settings.entry_flow, undefined);
  assert.deepEqual((await listTools(b.id)).length, 0);
  assert.deepEqual((await listFlows(b.id)).length, 0);
  assert.deepEqual((await listCases(b.id))[0].must_include, ["Canada", "Mexico"]);

  // Schema errors point at the field.
  const wrong = await planConfig({ replyline: 1, tenant: { slug: B } });
  assert.match(wrong.plan.errors.join("\n"), /tenant\.name/);
});

test("config: the CLI exports, plans with --dry-run and applies with --json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "replyline-cfg-"));
  const file = join(dir, "replyline.json");
  const cli = (args: string[], env: Record<string, string> = {}) => promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli/index.ts", ...args], {
    env: { ...process.env, ...env },
  });
  await cli(["-t", A, "config", "export", file]);
  const data = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(data.replyline, 1);
  data.tenant.settings.burst_seconds = 2;
  writeFileSync(file, JSON.stringify(data));
  const dry = JSON.parse((await cli(["-t", A, "config", "apply", file, "--dry-run", "--json"])).stdout);
  assert.equal(dry.applied, false);
  assert.deepEqual(dry.changes.filter((c: any) => c.action !== "unchanged").map((c: any) => `${c.kind}:${c.name}`), ["setting:burst_seconds"]);
  const done = JSON.parse((await cli(["-t", A, "config", "apply", file, "--json"])).stdout);
  assert.equal(done.applied, true);
  assert.equal((await getTenant(A)).settings.burst_seconds, 2);
  const budget = JSON.parse((await cli(["budget", A, "--monthly-tokens", "5000000", "--json"])).stdout);
  assert.equal(budget.budget.monthly_tokens, 5000000);
  assert.ok(budget.month.calls > 0);
  await assert.rejects(cli(["budget", A, "--monthly-usd", "10"]), /needs model prices/);
});

test("config: replyline.schema.json matches the code", () => {
  assert.deepEqual(JSON.parse(readFileSync("replyline.schema.json", "utf8")), JSON.parse(JSON.stringify(configJsonSchema())),
    "replyline.schema.json is stale: run `replyline config schema -o replyline.schema.json`");
});
