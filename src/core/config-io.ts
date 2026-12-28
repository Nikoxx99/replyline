// Config as code: a tenant's whole setup (instructions, settings, tools, flows, evals and optionally its
// knowledge) as one JSON file. `export` writes it, `apply` makes a tenant match it and shows the plan first.
// Files carry no secrets: tool header values become ${env:NAME} placeholders, and Chatwoot tokens,
// webhook secrets, API keys and panel links never leave the database.
import { z } from "zod";
import { query } from "./db.js";
import { checkFlow, deleteFlow, listFlows, saveFlow, setFlowActive, type Flow } from "./flows.js";
import { addTool, deleteTool, listTools, validate as validateTool, TOOL_SOURCES } from "./tools.js";
import { addCase, deleteCase, listCases, type EvalCase } from "./evals.js";
import { deleteDocument, listDocuments, updateDocument, upsertDocument } from "./knowledge.js";
import { createTenant, getTenant, setSearchLanguage, updateSettings, updateTenant, TenantNotFoundError, type Tenant } from "./tenants.js";
import { withTenant } from "./budget.js";
import { GOAL_CODE, GOAL_NAME, listGoals, saveGoal } from "./outcomes.js";

export const CONFIG_VERSION = 1;

const Param = z.object({
  name: z.string(), type: z.enum(["string", "number", "boolean"]).default("string"),
  description: z.string().default(""), required: z.boolean().default(true), from: z.enum(TOOL_SOURCES).optional(),
}).strict();

const ToolEntry = z.object({
  name: z.string(), description: z.string(), method: z.enum(["GET", "POST"]).default("GET"), url: z.string(),
  headers: z.record(z.string(), z.string()).default({}).describe('values may be "${env:NAME}" placeholders, read when the file is applied'),
  parameters: z.array(Param).default([]), active: z.boolean().default(true),
  context: z.boolean().default(false).describe("called before every AI answer and given to the model, instead of leaving the call to it"),
  claim: z.string().min(1).max(500).nullable().optional().describe("regular expression of what an answer says when this tool has run; an answer that says it without running the tool is not sent"),
}).strict();

const EvalEntry = z.object({
  question: z.string().min(1), expect: z.enum(["answer", "handoff"]).default("answer"),
  must_include: z.array(z.string()).default([]), must_not_include: z.array(z.string()).default([]),
  source: z.string().nullable().optional(),
}).strict();

const DocEntry = z.object({
  id: z.string().optional().describe("first characters of the document id where it was exported"),
  title: z.string().min(1), content: z.string(), tags: z.array(z.string()).default([]),
  source: z.string().default("manual"), source_ref: z.string().nullable().optional(), active: z.boolean().default(true),
}).strict();

export const ConfigFile = z.object({
  $schema: z.string().optional(),
  replyline: z.literal(CONFIG_VERSION).describe("config file format version"),
  tenant: z.object({
    slug: z.string(), name: z.string(),
    system_prompt: z.string().nullable().default(null),
    search_language: z.string().default("simple"),
    chatwoot_url: z.string().nullable().default(null),
    chatwoot_account_id: z.number().int().nullable().default(null),
    settings: z.record(z.string(), z.unknown()).default({}),
  }).strict(),
  tools: z.array(ToolEntry).default([]),
  flows: z.array(z.object({ active: z.boolean().default(true), definition: z.unknown() }).strict()).default([]),
  evals: z.array(EvalEntry).default([]),
  goals: z.array(z.object({
    goal: z.string().regex(GOAL_CODE), name: z.string().trim().regex(GOAL_NAME), active: z.boolean().default(true),
  }).strict()).optional().describe("Outcome goals. Leave out to keep existing goals. Pruning retires goals and preserves results."),
  knowledge: z.array(DocEntry).optional().describe("left out: the knowledge base is not touched"),
}).strict();

export type ConfigFile = z.infer<typeof ConfigFile>;
export const configJsonSchema = () => z.toJSONSchema(ConfigFile, { io: "input" });

// ---------------- export ----------------

const envName = (tool: string, header: string) => `REPLYLINE_${tool}_${header}`.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
const PLACEHOLDER = /^\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;

export async function exportConfig(tenant: Tenant, opts: { knowledge?: boolean } = {}): Promise<ConfigFile> {
  const [tools, flows, evals, docs, goals] = await Promise.all([
    listTools(tenant.id), listFlows(tenant.id), listCases(tenant.id),
    opts.knowledge ? listDocuments(tenant.id) : Promise.resolve(undefined),
    listGoals(tenant.id),
  ]);
  return {
    $schema: "https://raw.githubusercontent.com/Nikoxx99/replyline/main/replyline.schema.json",
    replyline: CONFIG_VERSION,
    tenant: {
      slug: tenant.slug, name: tenant.name, system_prompt: tenant.system_prompt, search_language: tenant.search_language,
      chatwoot_url: tenant.chatwoot_url, chatwoot_account_id: tenant.chatwoot_account_id, settings: tenant.settings ?? {},
    },
    tools: tools.map((t) => ({
      name: t.name, description: t.description, method: t.method, url: t.url, active: t.active, context: t.context, ...(t.claim ? { claim: t.claim } : {}),
      // Keys stay in the database: the file names the variable that must hold each one.
      headers: Object.fromEntries(Object.keys(t.headers).map((h) => [h, `\${env:${envName(t.name, h)}}`])),
      parameters: t.parameters.map((p) => ({ ...p, required: p.required !== false })) as ConfigFile["tools"][number]["parameters"],
    })),
    flows: flows.map((f) => ({ active: f.active, definition: f.definition })),
    goals,
    evals: evals.map((c) => ({
      question: c.question, expect: c.expect, must_include: c.must_include, must_not_include: c.must_not_include,
      ...(c.expected_source ? { source: c.expected_source } : {}),
    })),
    ...(docs ? {
      knowledge: docs.map((d) => ({
        id: d.id.slice(0, 8), title: d.title, content: (d as any).content, tags: d.tags, source: (d as any).source,
        source_ref: (d as any).source_ref ?? null, active: (d as any).active,
      })),
    } : {}),
  };
}

// ---------------- plan ----------------

export type Change = {
  kind: "tenant" | "setting" | "tool" | "flow" | "eval" | "document" | "goal";
  name: string;
  action: "create" | "update" | "delete" | "unchanged";
  detail?: string;
};

export type Plan = {
  tenant: string;
  creates_tenant: boolean;
  changes: Change[];
  errors: string[];
  warnings: string[];
  summary: Record<Change["action"], number>;
};

/** Sorted-key JSON, so two equal objects compare equal whatever order their keys were written in. */
export const canon = (x: unknown): string => JSON.stringify(x, (_k, v) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);

type Resolved = {
  file: ConfigFile;
  tenant: Tenant | null;
  headers: Map<string, Record<string, string>>;
  flows: Flow[];
  plan: Plan;
};

/**
 * Compares the file with what is stored. Without `prune` nothing is deleted: items missing from the file
 * stay as they are. `slug` applies the file to another tenant (staging → production, or a template).
 */
export async function planConfig(input: unknown, opts: { slug?: string; prune?: boolean; env?: Record<string, string | undefined> } = {}): Promise<Resolved> {
  const env = opts.env ?? process.env;
  const errors: string[] = [];
  const warnings: string[] = [];
  const parsed = ConfigFile.safeParse(input);
  if (!parsed.success) {
    const errs = parsed.error.issues.map((i) => `${i.path.join(".") || "(file)"}: ${i.message}`);
    const plan: Plan = { tenant: opts.slug ?? "?", creates_tenant: false, changes: [], errors: errs, warnings, summary: count([]) };
    return { file: input as ConfigFile, tenant: null, headers: new Map(), flows: [], plan };
  }
  const file = parsed.data;
  const slug = opts.slug ?? file.tenant.slug;
  let tenant: Tenant | null = null;
  try {
    tenant = await getTenant(slug);
  } catch (e) {
    if (!(e instanceof TenantNotFoundError)) throw e;
  }
  const changes: Change[] = [];
  const same = (a: unknown, b: unknown) => canon(a) === canon(b);

  // Tenant fields and settings.
  const t = file.tenant;
  if (!tenant) changes.push({ kind: "tenant", name: slug, action: "create" });
  else {
    const diff = (["name", "system_prompt", "search_language", "chatwoot_url", "chatwoot_account_id"] as const)
      .filter((k) => (tenant as any)[k] !== t[k] && !((tenant as any)[k] == null && t[k] == null));
    changes.push({ kind: "tenant", name: slug, action: diff.length ? "update" : "unchanged", detail: diff.join(", ") || undefined });
  }
  const current = tenant?.settings ?? {};
  for (const [k, v] of Object.entries(t.settings)) {
    changes.push({ kind: "setting", name: k, action: !(k in current) ? "create" : same(current[k], v) ? "unchanged" : "update" });
  }
  for (const k of Object.keys(current)) {
    if (!(k in t.settings)) changes.push({ kind: "setting", name: k, action: opts.prune ? "delete" : "unchanged", detail: opts.prune ? undefined : "kept (not in file)" });
  }

  // Tools: header placeholders read the environment; a missing variable keeps the stored value.
  const stored = new Map((tenant ? await listTools(tenant.id) : []).map((x) => [x.name, x]));
  const headers = new Map<string, Record<string, string>>();
  for (const tool of file.tools) {
    const have = stored.get(tool.name);
    const resolved: Record<string, string> = {};
    for (const [h, value] of Object.entries(tool.headers)) {
      const m = value.match(PLACEHOLDER);
      if (!m) {
        resolved[h] = value;
        if (value) warnings.push(`tools.${tool.name}.headers.${h} holds a literal value; prefer "\${env:${envName(tool.name, h)}}" so keys stay out of the file.`);
        continue;
      }
      const fromEnv = env[m[1]];
      if (fromEnv !== undefined && fromEnv !== "") resolved[h] = fromEnv;
      else if (have?.headers?.[h] !== undefined) resolved[h] = have.headers[h];
      else errors.push(`tools.${tool.name}.headers.${h}: set the environment variable ${m[1]} (the tool is new here, so there is no stored value to keep).`);
    }
    headers.set(tool.name, resolved);
    try {
      validateTool({ ...tool, headers: resolved });
    } catch (e: any) {
      errors.push(`tools.${tool.name}: ${e.message}`);
    }
    const want = { description: tool.description.trim(), method: tool.method, url: tool.url, parameters: tool.parameters, headers: resolved, active: tool.active, context: tool.context, claim: tool.claim ?? null };
    const now = have && {
      description: have.description, method: have.method, url: have.url, active: have.active, context: have.context, claim: have.claim ?? null, headers: have.headers,
      parameters: have.parameters.map((p) => ({ ...p, required: p.required !== false, description: p.description ?? "" })),
    };
    changes.push({ kind: "tool", name: tool.name, action: !have ? "create" : same(now, want) ? "unchanged" : "update" });
  }
  const toolNames = new Set(file.tools.map((x) => x.name));
  for (const name of stored.keys()) {
    if (!toolNames.has(name)) {
      changes.push({ kind: "tool", name, action: opts.prune ? "delete" : "unchanged", detail: opts.prune ? undefined : "kept (not in file)" });
      if (!opts.prune) toolNames.add(name);
    }
  }

  // Flows: each must pass the same checks as `flow validate`, against the tools that will exist.
  const flows: Flow[] = [];
  const storedFlows = new Map((tenant ? await listFlows(tenant.id) : []).map((f) => [f.flow_id, f]));
  file.flows.forEach((entry, i) => {
    const check = checkFlow(entry.definition, { tools: [...toolNames] });
    const id = (entry.definition as any)?.id ?? `#${i + 1}`;
    for (const e of check.errors) errors.push(`flows.${id}: ${e}`);
    for (const w of check.warnings) warnings.push(`flows.${id}: ${w}`);
    if (!check.flow) return;
    flows.push(check.flow);
    const have = storedFlows.get(check.flow.id);
    const action = !have ? "create" : same(have.definition, check.flow) && have.active === entry.active ? "unchanged" : "update";
    changes.push({ kind: "flow", name: check.flow.id, action });
  });
  const flowIds = new Set(flows.map((f) => f.id));
  for (const id of storedFlows.keys()) {
    if (!flowIds.has(id)) {
      changes.push({ kind: "flow", name: id, action: opts.prune ? "delete" : "unchanged", detail: opts.prune ? undefined : "kept (not in file)" });
      if (!opts.prune) flowIds.add(id);
    }
  }
  const entry = t.settings.entry_flow;
  if (typeof entry === "string" && !flowIds.has(entry)) errors.push(`tenant.settings.entry_flow: there is no flow "${entry}".`);

  // Evals are identified by their question.
  const storedEvals = new Map((tenant ? await listCases(tenant.id) : []).map((c) => [c.question, c]));
  for (const c of file.evals) {
    const have = storedEvals.get(c.question.trim());
    changes.push({ kind: "eval", name: c.question.trim(), action: !have ? "create" : same(evalShape(have), evalShape(c)) ? "unchanged" : "update" });
  }
  const questions = new Set(file.evals.map((c) => c.question.trim()));
  for (const q of storedEvals.keys()) {
    if (!questions.has(q)) changes.push({ kind: "eval", name: q, action: opts.prune ? "delete" : "unchanged", detail: opts.prune ? undefined : "kept (not in file)" });
  }

  if (file.goals) {
    const existing = new Map((tenant ? await listGoals(tenant.id) : []).map((g) => [g.goal, g]));
    const seen = new Set<string>();
    for (const g of file.goals) {
      if (seen.has(g.goal)) errors.push(`goals: duplicate goal code "${g.goal}".`);
      seen.add(g.goal);
      const have = existing.get(g.goal);
      changes.push({ kind: "goal", name: g.goal, action: !have ? "create" : same(have, g) ? "unchanged" : "update" });
    }
    for (const g of existing.values()) {
      if (seen.has(g.goal)) continue;
      const retire = opts.prune && g.active;
      changes.push({ kind: "goal", name: g.goal, action: retire ? "update" : "unchanged", detail: retire ? "retire" : "kept (not in file)" });
    }
  }

  // Knowledge only when the file carries it.
  if (file.knowledge) {
    const docs = tenant ? await listDocuments(tenant.id) : [];
    const key = (d: { source: string; source_ref?: string | null; title: string }) => `${d.source}|${d.source_ref ?? `title:${d.title}`}`;
    const byKey = new Map(docs.map((d: any) => [key(d), d]));
    const wanted = new Set<string>();
    for (const d of file.knowledge) {
      wanted.add(key(d));
      const have: any = byKey.get(key(d));
      const action = !have ? "create"
        : have.title === d.title && have.content === d.content && same(have.tags, d.tags) && have.active === d.active ? "unchanged" : "update";
      changes.push({ kind: "document", name: key(d), detail: d.title, action });
    }
    for (const [k, d] of byKey) {
      if (!wanted.has(k)) changes.push({ kind: "document", name: k, action: opts.prune ? "delete" : "unchanged", detail: `${(d as any).title}${opts.prune ? "" : " — kept (not in file)"}` });
    }
  }

  return {
    file, tenant, headers, flows,
    plan: { tenant: slug, creates_tenant: !tenant, changes, errors, warnings, summary: count(changes) },
  };
}

const evalShape = (c: Partial<EvalCase> & { source?: string | null }) => ({
  expect: c.expect ?? "answer", must_include: c.must_include ?? [], must_not_include: c.must_not_include ?? [],
  source: (c as any).expected_source ?? c.source ?? null,
});

const count = (changes: Change[]) => {
  const s = { create: 0, update: 0, delete: 0, unchanged: 0 };
  for (const c of changes) s[c.action]++;
  return s;
};

// ---------------- apply ----------------

/**
 * Makes the tenant match the file. Everything is validated first: if the plan has errors nothing is written.
 * Applying is idempotent, so running it again after an interruption finishes the job.
 */
export async function applyConfig(input: unknown, opts: { slug?: string; prune?: boolean; env?: Record<string, string | undefined> } = {}): Promise<Plan> {
  const r = await planConfig(input, opts);
  const { plan, file } = r;
  if (plan.errors.length) return plan;
  const t = file.tenant;
  const todo = (kind: Change["kind"], name: string) => plan.changes.find((c) => c.kind === kind && c.name === name)?.action;

  let tenant = r.tenant ?? await createTenant({
    slug: plan.tenant, name: t.name, chatwootUrl: t.chatwoot_url ?? undefined, accountId: t.chatwoot_account_id ?? undefined,
    systemPrompt: t.system_prompt ?? undefined, searchLanguage: t.search_language,
  });
  if (r.tenant && todo("tenant", plan.tenant) === "update") {
    await updateTenant(plan.tenant, {
      name: t.name, system_prompt: t.system_prompt ?? undefined, chatwoot_url: t.chatwoot_url ?? undefined,
      chatwoot_account_id: t.chatwoot_account_id ?? undefined,
    });
    // Clearing a field is explicit in the file (null), which updateTenant skips.
    for (const k of ["system_prompt", "chatwoot_url", "chatwoot_account_id"] as const) {
      if (t[k] === null && (r.tenant as any)[k] !== null) await query(`UPDATE tenants SET ${k} = NULL WHERE id = $1`, [r.tenant.id]);
    }
    if (r.tenant.search_language !== t.search_language) await setSearchLanguage(plan.tenant, t.search_language);
  }

  await withTenant(tenant, async () => {
    for (const g of file.goals ?? []) {
      if (todo("goal", g.goal) !== "unchanged") await saveGoal(tenant.id, g);
    }
    const retired = plan.changes.filter((c) => c.kind === "goal" && c.detail === "retire").map((c) => c.name);
    if (retired.length) await query("UPDATE outcome_goals SET active=false WHERE tenant_id=$1 AND goal=ANY($2::text[])", [tenant.id, retired]);
    for (const tool of file.tools) {
      const action = todo("tool", tool.name);
      if (action === "unchanged") continue;
      // A Studio proposal must never become callable between two statements.
      await addTool(tenant.id, { ...tool, headers: r.headers.get(tool.name) ?? {} }, tool.active);
    }
    for (const [i, flow] of r.flows.entries()) {
      if (todo("flow", flow.id) === "unchanged") continue;
      await saveFlow(tenant.id, flow);
      await setFlowActive(tenant.id, flow.id, file.flows[i]?.active ?? true);
    }
    // Settings go after the flows they may point to (entry_flow).
    const dropSettings = opts.prune ? Object.keys(tenant.settings ?? {}).filter((k) => !(k in t.settings)) : [];
    const changed = Object.fromEntries(Object.entries(t.settings).filter(([k]) => todo("setting", k) !== "unchanged"));
    if (Object.keys(changed).length || dropSettings.length) {
      tenant = await updateSettings(plan.tenant, { ...changed, ...Object.fromEntries(dropSettings.map((k) => [k, null])) });
    }
    const storedEvals = new Map((await listCases(tenant.id)).map((c) => [c.question, c]));
    for (const c of file.evals) {
      const action = todo("eval", c.question.trim());
      const have = storedEvals.get(c.question.trim());
      if (have && action === "unchanged") continue;
      if (have) await deleteCase(tenant.id, have.id);
      await addCase(tenant.id, {
        question: c.question, expect: c.expect, mustInclude: c.must_include, mustNotInclude: c.must_not_include, expectedSource: c.source ?? null,
      });
    }
    if (file.knowledge) {
      for (const d of file.knowledge) {
        const sourceRef = d.source_ref ?? `title:${d.title}`;
        if (todo("document", `${d.source}|${sourceRef}`) === "unchanged") continue;
        const res = await upsertDocument(tenant.id, { title: d.title, content: d.content, tags: d.tags, source: d.source, sourceRef, idPrefix: d.id });
        await updateDocument(tenant.id, res.id, { active: d.active });
      }
    }
    if (opts.prune) {
      const want = {
        tools: new Set(file.tools.map((x) => x.name)), flows: new Set(r.flows.map((f) => f.id)),
        evals: new Set(file.evals.map((c) => c.question.trim())),
      };
      for (const x of await listTools(tenant.id)) if (!want.tools.has(x.name)) await deleteTool(tenant.id, x.name);
      for (const f of await listFlows(tenant.id)) if (!want.flows.has(f.flow_id)) await deleteFlow(tenant.id, f.flow_id);
      for (const c of await listCases(tenant.id)) if (!want.evals.has(c.question)) await deleteCase(tenant.id, c.id);
      if (file.knowledge) {
        const keep = new Set(file.knowledge.map((d) => `${d.source}|${d.source_ref ?? `title:${d.title}`}`));
        for (const d of await listDocuments(tenant.id) as any[]) {
          if (!keep.has(`${d.source}|${d.source_ref ?? `title:${d.title}`}`)) await deleteDocument(tenant.id, d.id);
        }
      }
    }
  });
  return plan;
}
