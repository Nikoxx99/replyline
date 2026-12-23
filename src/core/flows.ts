// Menu flows: deterministic chatbots ("1. Orders, 2. Sales...") that run before, beside or instead of the AI agent.
// A flow is a JSON graph of nodes. The engine is pure: it takes the session and the customer's input and returns
// what to send, what to change in Chatwoot and what happens next. The caller delivers it, so the same engine
// runs in production, in `replyline flow test` and in the tests.
import { query } from "./db.js";
import { validateSchema, type JsonSchema } from "./schema.js";
import type { SelectItem, Priority } from "../channels/chatwoot.js";

// ---------------- types & JSON Schema ----------------

export type ValidationT = "text" | "number" | "email" | "phone" | { pattern: string; flags?: string };
export type MenuNodeT = {
  type: "menu"; text: string; options: { label: string; next: string; match?: string[] }[];
  buttons: "auto" | "always" | "never"; fallback: "retry" | "agent" | "classify";
  retry_text?: string; max_retries: number; on_fail?: string; tools?: string[];
};
export type Node =
  | { type: "message"; text: string; next?: string }
  | MenuNodeT
  | { type: "ask"; text: string; var: string; validate: ValidationT; error_text?: string; max_retries: number; on_fail?: string; save_to_attribute?: string; next: string }
  | { type: "tool"; tool: string; args: Record<string, string>; var: string; next: string; on_error?: string }
  | { type: "branch"; cases: { value: string; equals?: string; contains?: string; matches?: string; exists?: boolean; next: string }[]; else: string }
  | { type: "action"; add_labels?: string[]; remove_labels?: string[]; attributes?: Record<string, string>; team_id?: number; assignee_id?: number; priority?: Priority; status?: "open" | "pending" | "resolved" | "snoozed"; next?: string }
  | { type: "agent"; text?: string; instructions?: string; tools?: string[]; answer?: boolean }
  | { type: "handoff"; text?: string; category: "no_info" | "asked_for_human" | "complaint" | "payment" | "upset" | "other"; reason?: string; note?: string; team_id?: number; assignee_id?: number; labels?: string[]; priority?: Priority }
  | { type: "end"; text?: string };

export type Flow = { $schema?: string; id: string; name?: string; description?: string; start: string; keywords: string[]; triggers?: string[]; trigger_with_human?: boolean; nodes: Record<string, Node> };

const str = (extra: JsonSchema = {}): JsonSchema => ({ type: "string", ...extra });
const idProp = (description?: string): JsonSchema => str({ ...(description ? { description } : {}), pattern: "^[A-Za-z0-9_-]{1,64}$" });
const varProp = (description?: string): JsonSchema => str({ ...(description ? { description } : {}), pattern: "^[a-z_][a-z0-9_]{0,47}$" });
const textReq = str({ minLength: 1, maxLength: 4096 });
const labelsProp: JsonSchema = { maxItems: 20, type: "array", items: str({ minLength: 1, maxLength: 255 }) };
const priorityProp: JsonSchema = { anyOf: [str({ enum: ["urgent", "high", "medium", "low"] }), { type: "null" }] };
const posInt: JsonSchema = { type: "integer", exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const retriesProp: JsonSchema = { default: 2, type: "integer", minimum: 0, maximum: 10 };
const strRecord = (extra: JsonSchema = {}): JsonSchema => ({ ...extra, type: "object", propertyNames: { type: "string" }, additionalProperties: { type: "string" } });
const strictObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const nodeObj = (type: string, properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema =>
  strictObj({ type: str({ const: type }), ...properties }, ["type", ...required]);

const FLOW_SCHEMA: JsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  ...strictObj({
    $schema: str(),
    id: str({ pattern: "^[a-z0-9][a-z0-9_-]{0,47}$" }),
    name: str({ maxLength: 200 }),
    description: str({ maxLength: 2000 }),
    start: idProp(),
    keywords: { default: [], description: 'messages that start this flow at any time, e.g. ["menu", "0"]', type: "array", items: str({ minLength: 1 }) },
    triggers: { description: 'regular expressions that start this flow when any part of the message matches, before anything else (lowercase, no accents), e.g. ["chest pain", "can(no|\'?)t breathe"]', type: "array", maxItems: 200, items: str({ minLength: 1, maxLength: 500 }) },
    trigger_with_human: { description: "triggers also work while a person has the conversation (at most once every 30 minutes)", type: "boolean" },
    nodes: {
      type: "object",
      propertyNames: idProp(),
      additionalProperties: {
        oneOf: [
          nodeObj("message", { text: textReq, next: idProp("node to run next; none ends the flow") }, ["text"]),
          nodeObj("menu", {
            text: textReq,
            options: {
              minItems: 1, maxItems: 20, type: "array",
              items: strictObj({
                label: str({ minLength: 1, maxLength: 200, description: "what the customer sees; buttons show its first 20 characters" }),
                next: idProp(),
                match: { description: 'extra words that pick this option, e.g. ["price", "cost"]', type: "array", items: str({ minLength: 1 }) },
              }, ["label", "next"]),
            },
            buttons: str({ default: "auto", description: "auto: buttons where the channel shows them (WhatsApp, web widget, Telegram) and a numbered list elsewhere", enum: ["auto", "always", "never"] }),
            fallback: str({ default: "retry", description: "when the reply matches no option. retry: ask again. agent: the AI agent answers it and the menu stays. classify: the AI picks the option", enum: ["retry", "agent", "classify"] }),
            retry_text: str({ maxLength: 1024 }),
            max_retries: retriesProp,
            on_fail: idProp("node after max_retries; by default the conversation goes to a human"),
            tools: { description: "with fallback agent, names of the only tools the AI agent may use for the side question", type: "array", maxItems: 50, items: str({ pattern: "^[a-z][a-z0-9_]{1,47}$" }) },
          }, ["text", "options"]),
          nodeObj("ask", {
            text: textReq, var: varProp(),
            validate: {
              default: "text",
              anyOf: [str({ enum: ["text", "number", "email", "phone"] }), strictObj({ pattern: str({ minLength: 1 }), flags: str({ pattern: "^[imsu]*$" }) }, ["pattern"])],
            },
            error_text: str({ maxLength: 1024 }), max_retries: retriesProp, on_fail: idProp(),
            save_to_attribute: varProp("also saves it as a conversation custom attribute"), next: idProp(),
          }, ["text", "var", "next"]),
          nodeObj("tool", {
            tool: str({ pattern: "^[a-z][a-z0-9_]{1,47}$", description: "name of one of the tenant's tools" }),
            args: strRecord({ default: {}, description: "values with {{templates}}" }),
            var: varProp(), next: idProp(), on_error: idProp(),
          }, ["tool", "var", "next"]),
          nodeObj("branch", {
            cases: {
              minItems: 1, type: "array",
              items: strictObj({
                value: str({ description: "a {{template}}, e.g. {{vars.plan}}" }),
                equals: str(), contains: str(), matches: str(), exists: { type: "boolean" }, next: idProp(),
              }, ["value", "next"]),
            },
            else: idProp(),
          }, ["cases", "else"]),
          nodeObj("action", {
            add_labels: labelsProp, remove_labels: labelsProp,
            attributes: strRecord({ description: "conversation custom attributes; values take {{templates}}" }),
            team_id: posInt, assignee_id: posInt, priority: priorityProp,
            status: str({ enum: ["open", "pending", "resolved", "snoozed"] }), next: idProp(),
          }),
          nodeObj("agent", {
            text: str({ description: "sent before the AI agent takes over", maxLength: 4096 }),
            instructions: str({ description: "extra instructions for the AI agent in this conversation", maxLength: 4096 }),
            answer: { description: "answers the message that got here right away, instead of waiting for the next one", type: "boolean" },
            tools: { description: "names of the only tools the AI agent may use here; by default all of them", type: "array", maxItems: 50, items: str({ pattern: "^[a-z][a-z0-9_]{1,47}$" }) },
          }),
          nodeObj("handoff", {
            text: str({ description: "for the customer; by default the tenant's handoff message", maxLength: 4096 }),
            category: str({ default: "asked_for_human", enum: ["no_info", "asked_for_human", "complaint", "payment", "upset", "other"] }),
            reason: str({ maxLength: 500 }),
            note: str({ description: "private note for the agents; by default what the flow captured", maxLength: 4096 }),
            team_id: posInt, assignee_id: posInt, labels: labelsProp, priority: priorityProp,
          }),
          nodeObj("end", { text: str({ maxLength: 4096 }) }),
        ],
      },
    },
  }, ["id", "start", "nodes"]),
};

/** JSON Schema of a flow, so editors and AI assistants can write valid flows. */
export const flowJsonSchema = () => FLOW_SCHEMA;

const nextsOf = (n: Node): string[] => {
  switch (n.type) {
    case "message": case "action": return n.next ? [n.next] : [];
    case "menu": return [...n.options.map((o) => o.next), ...(n.on_fail ? [n.on_fail] : [])];
    case "ask": return [n.next, ...(n.on_fail ? [n.on_fail] : [])];
    case "tool": return [n.next, ...(n.on_error ? [n.on_error] : [])];
    case "branch": return [...n.cases.map((c) => c.next), n.else];
    default: return [];
  }
};

export type FlowCheck = { flow?: Flow; errors: string[]; warnings: string[] };

/** Validates a flow: shape, links between nodes, unreachable nodes, button limits and tool names. */
export function checkFlow(input: unknown, opts: { tools?: string[] } = {}): FlowCheck {
  const parsed = validateSchema<Flow>(FLOW_SCHEMA, input);
  if (!parsed.success) return { errors: parsed.error.issues.map((i) => `${i.path || "(root)"}: ${i.message}`), warnings: [] };
  const flow = parsed.data, errors: string[] = [], warnings: string[] = [];
  const checkRe = (name: string, pat: string, flags?: string) => { try { new RegExp(pat, flags); } catch { errors.push(`nodes.${name}: invalid regular expression ${pat}`); } };

  for (const [i, t] of (flow.triggers ?? []).entries()) try { new RegExp(t, "u"); } catch { errors.push(`triggers.${i}: invalid regular expression ${t}`); }
  if (flow.trigger_with_human && !flow.triggers?.length) warnings.push("trigger_with_human does nothing without triggers");
  if (!flow.nodes[flow.start]) errors.push(`start: there is no node "${flow.start}"`);
  for (const [name, node] of Object.entries(flow.nodes)) {
    for (const next of nextsOf(node)) if (!flow.nodes[next]) errors.push(`nodes.${name}: goes to "${next}", which does not exist`);
    if (node.type === "menu") {
      if (node.buttons !== "never") for (const o of node.options) if (o.label.length > 20) warnings.push(`nodes.${name}: "${o.label}" is longer than 20 characters; WhatsApp buttons cut it`);
      if (node.buttons === "always" && node.options.length > 10) errors.push(`nodes.${name}: WhatsApp lists take at most 10 options`);
    }
    if ((node.type === "agent" || node.type === "menu") && opts.tools) for (const t of node.tools ?? []) {
      if (!opts.tools.includes(t)) errors.push(`nodes.${name}: the tool "${t}" does not exist for this tenant (replyline tool list)`);
    }
    if (node.type === "tool" && opts.tools && !opts.tools.includes(node.tool)) {
      errors.push(`nodes.${name}: the tool "${node.tool}" does not exist for this tenant (replyline tool list)`);
    }
    if (node.type === "branch") for (const c of node.cases) if (c.matches) checkRe(name, c.matches, "i");
    if (node.type === "ask" && typeof node.validate === "object") checkRe(name, node.validate.pattern, node.validate.flags);
  }
  if (!errors.length) {
    const seen = new Set<string>(), stack = [flow.start];
    while (stack.length) {
      const n = stack.pop()!;
      if (seen.has(n)) continue;
      seen.add(n);
      stack.push(...nextsOf(flow.nodes[n]));
    }
    for (const n of Object.keys(flow.nodes)) if (!seen.has(n)) warnings.push(`nodes.${n}: never reached from "${flow.start}"`);
  }
  return { flow: errors.length ? undefined : flow, errors, warnings };
}

// ---------------- storage & sessions ----------------

export type StoredFlow = { flow_id: string; definition: Flow; active: boolean; version: number; updated_at: Date };
export type Session = { flow_id: string; node: string; mode: "flow" | "agent"; vars: Record<string, unknown>; retries: number; updated_at?: Date };

export async function saveFlow(tenantId: string, flow: Flow): Promise<StoredFlow> {
  return (await query<StoredFlow>(
    `INSERT INTO flows (tenant_id, flow_id, definition) VALUES ($1,$2,$3)
     ON CONFLICT (tenant_id, flow_id) DO UPDATE SET definition=EXCLUDED.definition, version=flows.version+1, updated_at=now()
     RETURNING flow_id, definition, active, version, updated_at`,
    [tenantId, flow.id, JSON.stringify(flow)],
  )).rows[0];
}

export async function listFlows(tenantId: string, onlyActive = false): Promise<StoredFlow[]> {
  return (await query<StoredFlow>(
    "SELECT flow_id, definition, active, version, updated_at FROM flows WHERE tenant_id=$1 AND ($2 = false OR active) ORDER BY flow_id",
    [tenantId, onlyActive],
  )).rows;
}

export async function getFlow(tenantId: string, flowId: string): Promise<StoredFlow> {
  const { rows } = await query<StoredFlow>("SELECT flow_id, definition, active, version, updated_at FROM flows WHERE tenant_id=$1 AND flow_id=$2", [tenantId, flowId]);
  if (!rows[0]) throw new Error(`Flow "${flowId}" does not exist. Import it with: replyline flow import <file.json>`);
  return rows[0];
}

export async function setFlowActive(tenantId: string, flowId: string, active: boolean) {
  if (!(await query("UPDATE flows SET active=$3, updated_at=now() WHERE tenant_id=$1 AND flow_id=$2", [tenantId, flowId, active])).rowCount) {
    throw new Error(`Flow "${flowId}" does not exist. Import it with: replyline flow import <file.json>`);
  }
}

export async function deleteFlow(tenantId: string, flowId: string) {
  const { rowCount } = await query("WITH d AS (DELETE FROM flows WHERE tenant_id=$1 AND flow_id=$2 RETURNING 1), s AS (DELETE FROM flow_sessions WHERE tenant_id=$1 AND flow_id=$2) SELECT 1 FROM d", [tenantId, flowId]);
  if (!rowCount) throw new Error(`Flow "${flowId}" does not exist. Import it with: replyline flow import <file.json>`);
}

export async function saveSession(tenantId: string, conversationId: number, s: Session | null) {
  if (!s) { await query("DELETE FROM flow_sessions WHERE tenant_id=$1 AND conversation_id=$2", [tenantId, conversationId]); return; }
  await query(
    `INSERT INTO flow_sessions (tenant_id, conversation_id, flow_id, node, mode, vars, retries, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now())
     ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET flow_id=EXCLUDED.flow_id, node=EXCLUDED.node, mode=EXCLUDED.mode,
       vars=EXCLUDED.vars, retries=EXCLUDED.retries, updated_at=now()`,
    [tenantId, conversationId, s.flow_id, s.node, s.mode, JSON.stringify(s.vars), s.retries],
  );
}

// ---------------- pure step engine ----------------

export type FlowContext = { conversation: { id: number; channel?: string; inbox_id?: number }; contact: { id?: number; name?: string; email?: string; phone?: string } };
export type FlowOutput = { text: string; items?: SelectItem[] };
export type FlowEffect =
  | { type: "labels"; add: string[]; remove: string[] }
  | { type: "attributes"; values: Record<string, string> }
  | { type: "assign"; team_id?: number; assignee_id?: number }
  | { type: "priority"; priority: Priority }
  | { type: "status"; status: "open" | "pending" | "resolved" | "snoozed" };
export type FlowNext = { kind: "wait" } | { kind: "end" } | { kind: "agent"; question?: string; instructions?: string } | { kind: "handoff"; category: string; reason: string; note: string; text?: string };
export type FlowStep = { outputs: FlowOutput[]; effects: FlowEffect[]; next: FlowNext; session: Session | null; trace: string[] };
export type FlowDeps = {
  /** Runs one of the tenant's tools. */
  runTool: (name: string, args: Record<string, string>) => Promise<string>;
  /** Picks the menu option that matches a free-text reply (AI), or null. */
  classify?: (reply: string, options: string[]) => Promise<number | null>;
  /** Whether the channel shows buttons. */
  buttons: boolean;
};

export const stripAccents = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
/** Lowercase, no accents, keycap digits as digits, no surrounding punctuation. */
export const normalize = (s: string) => stripAccents(s.replace(/([0-9])\uFE0F?\u20E3/g, "$1")).replace(/\s+/g, " ").trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

const wordIn = (word: string, text: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(text);

const NEGATION = /(^| )(no|not|never|cannot|(?:do|ca|wo|is|does|did)n['’]?t|sin|nunca|jamas|tampoco|ningun[oa]?|none|nao|sem|nenhuma?)( |$)/;
const UNSURE = /^(?:no (?:lo )?se|nose|not sure|(?:i )?don['’]?t know|(?:eu )?nao sei)( |$)/;
const COURTESY = /(^| )(?:por favor|(?:muchas )?gracias|por ahora|claro(?: que)?|please|thank(?:s| you)|for now|(?:muito )?obrigad[oa]|por enquanto)(?= |$)/g;

/**
 * Index of the option the customer picked: by number, by label (also a cut button title) or by keyword.
 * A sentence that only mentions an option is not a pick when it denies it ("I don't feel good" is not "Good"), and a
 * bare yes or no counts only on its own ("no problem, I'll be there" is not "No").
 */
export function matchOption(reply: string, options: { label: string; match?: string[] }[]): number | null {
  const r = normalize(reply);
  if (!r) return null;
  const num = r.match(/^(?:#|n|no|nro|option|opcion|opcao)?\s*(\d{1,2})$/);
  if (num) { const i = Number(num[1]) - 1; return i >= 0 && i < options.length ? i : null; }
  const exact = options.findIndex((o) => normalize(o.label) === r || normalize(o.label.slice(0, 20)) === r);
  if (exact >= 0) return exact;
  const plain = (t: string) => t.replace(/[^\p{L}\p{N}'’]+/gu, " ");
  const words = plain(r);
  if (UNSURE.test(words)) return null;
  const alone = words.replace(COURTESY, " ").trim().split(/\s+/).length <= 2;
  const denied = NEGATION.test(words);
  const hits = new Set<number>();
  options.forEach((o, i) => {
    const label = normalize(o.label), terms = (o.match ?? []).map(normalize);
    if (denied && ![label, ...terms].some((t) => NEGATION.test(plain(t)))) return;
    if (terms.some((t) => (t.length > 3 || alone) && wordIn(t, r))) hits.add(i);
    if (label.length >= 4 && wordIn(label, r)) hits.add(i);
  });
  return hits.size === 1 ? [...hits][0] : null;
}

/** "{{vars.order.status}}", "{{contact.name}}", "{{input}}" → values; unknown paths become "". */
export function render(template: string, scope: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([a-zA-Z_][\w.]*)\s*\}\}/g, (_, path: string) => {
    let v: any = scope;
    for (const k of path.split(".")) v = v == null ? undefined : v[k];
    return v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  });
}

const EMAIL_RE = /[^\s@<>()]{1,64}@[^\s@<>()]{1,255}\.[^\s@<>().,;:]{2,63}/;
const PHONE_RE = /\+?\d[\d\s().-]{5,18}\d/;
const NUMBER_RE = /-?\d+(?:[.,]\d+)?/;

/** Pulls the value out of a reply ("my order is 4521" → "4521"), or null when it is not valid. */
export function extract(reply: string, v: ValidationT): string | null {
  const s = reply.trim();
  if (!s) return null;
  if (v === "text") return s;
  if (v === "number") return s.match(NUMBER_RE)?.[0] ?? null;
  if (v === "email") return s.match(EMAIL_RE)?.[0] ?? null;
  if (v === "phone") { const m = s.match(PHONE_RE)?.[0]; return m && m.replace(/\D/g, "").length >= 7 ? m.replace(/[\s().-]/g, "") : null; }
  const m = s.slice(0, 1_000).match(new RegExp(v.pattern, v.flags));
  return m ? (m[1] ?? m[0]) : null;
}

const parseMaybeJson = (s: string): unknown => { try { return JSON.parse(s); } catch { return s; } };

function menuOutput(node: MenuNodeT, text: string, deps: FlowDeps): FlowOutput {
  const useButtons = node.buttons === "always" || (node.buttons === "auto" && deps.buttons && node.options.length <= 10);
  // The numbered list stays in the text: some channels drop the buttons and show only the text.
  const listed = `${text}\n\n${node.options.map((o, i) => `${i + 1}. ${o.label}`).join("\n")}`;
  return useButtons ? { text: listed, items: node.options.map((o) => ({ title: o.label.slice(0, 20), value: o.label })) } : { text: listed };
}

/** What the flow captured, for the agents' private note. */
export const describeVars = (vars: Record<string, unknown>) =>
  Object.entries(vars).filter(([k]) => !k.startsWith("_")).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`.slice(0, 300)).join("\n");

/**
 * Advances a conversation through a flow.
 * With no session the flow starts at `start` and the customer's message is not taken as an answer.
 * `vars` are the values it starts with.
 * With a session waiting on a menu or a question, `input` answers it.
 */
export async function stepFlow(flow: Flow, session: Session | null, input: string, ctx: FlowContext, deps: FlowDeps, vars: Record<string, unknown> = {}): Promise<FlowStep> {
  const outputs: FlowOutput[] = [], effects: FlowEffect[] = [], trace: string[] = [];
  // A session on a node that no longer exists (the flow was edited) starts over.
  if (session && !flow.nodes[session.node]) session = null;
  const s: Session = session && session.flow_id === flow.id
    ? { ...session, vars: { ...session.vars } }
    : { flow_id: flow.id, node: flow.start, mode: "flow", vars: { ...vars }, retries: 0 };
  const tmpl = (t: string) => render(t, { vars: s.vars, contact: ctx.contact, conversation: ctx.conversation, input });
  const done = (next: FlowNext, keep: Session | null): FlowStep => ({ outputs, effects, next, session: keep, trace });
  const toHuman = (reason: string): FlowStep => done({ kind: "handoff", category: "other", reason, note: `Flow "${flow.id}": ${reason}.\n${describeVars(s.vars)}`.trim() }, null);

  let current: string | undefined = s.node;
  // Whether the customer's input still has to be consumed by the node we are on.
  let pendingInput = session !== null && session.flow_id === flow.id && session.mode === "flow";

  const onInvalid = (maxRetries: number, onFail: string | undefined, failReason: string, retryOut: FlowOutput): FlowStep | "branch" => {
    if (++s.retries > maxRetries) {
      s.retries = 0;
      if (onFail) { current = onFail; return "branch"; }
      return toHuman(failReason);
    }
    outputs.push(retryOut);
    return done({ kind: "wait" }, s);
  };

  for (let steps = 0; current; steps++) {
    if (steps >= 30) throw new Error(`Flow "${flow.id}" ran 30 nodes without waiting for the customer (a loop?)`);
    const node: Node | undefined = flow.nodes[current];
    if (!node) throw new Error(`Flow "${flow.id}" has no node "${current}"`);
    trace.push(current);
    s.node = current;

    switch (node.type) {
      case "message":
        outputs.push({ text: tmpl(node.text) });
        current = node.next;
        break;
      case "menu": {
        if (!pendingInput) { s.retries = 0; outputs.push(menuOutput(node, tmpl(node.text), deps)); return done({ kind: "wait" }, s); }
        pendingInput = false;
        let pick = matchOption(input, node.options);
        // A question outside the menu: the AI answers it and the menu stays where it was.
        if (node.tools) s.vars._tools = node.tools; else delete s.vars._tools;
        if (pick === null && node.fallback === "agent") return done({ kind: "agent", question: input }, s);
        if (pick === null && node.fallback === "classify" && deps.classify) pick = await deps.classify(input, node.options.map((o) => o.label));
        if (pick === null) {
          const r = onInvalid(node.max_retries, node.on_fail, "the customer did not pick a menu option", menuOutput(node, tmpl(node.retry_text ?? node.text), deps));
          if (r === "branch") break;
          return r;
        }
        s.retries = 0;
        s.vars[current] = node.options[pick].label;
        current = node.options[pick].next;
        break;
      }
      case "ask": {
        if (!pendingInput) { s.retries = 0; outputs.push({ text: tmpl(node.text) }); return done({ kind: "wait" }, s); }
        pendingInput = false;
        const value = extract(input, node.validate);
        if (value === null) {
          const r = onInvalid(node.max_retries, node.on_fail, `the customer did not give a valid ${node.var}`, { text: tmpl(node.error_text ?? node.text) });
          if (r === "branch") break;
          return r;
        }
        s.retries = 0;
        s.vars[node.var] = value;
        if (node.save_to_attribute) effects.push({ type: "attributes", values: { [node.save_to_attribute]: value } });
        current = node.next;
        break;
      }
      case "tool": {
        const args = Object.fromEntries(Object.entries(node.args).map(([k, v]) => [k, tmpl(v)]));
        const out = await deps.runTool(node.tool, args);
        s.vars[node.var] = parseMaybeJson(out);
        current = /^(Error:|Not found \(404\))/.test(out) && node.on_error ? node.on_error : node.next;
        break;
      }
      case "branch": {
        const hit = node.cases.find((c) => {
          const v = tmpl(c.value);
          if (c.exists !== undefined) return c.exists === (v.trim() !== "");
          if (c.equals !== undefined) return normalize(v) === normalize(c.equals);
          if (c.contains !== undefined) return normalize(v).includes(normalize(c.contains));
          if (c.matches !== undefined) return new RegExp(c.matches, "i").test(v.slice(0, 1_000));
          return v.trim() !== "";
        });
        current = hit ? hit.next : node.else;
        break;
      }
      case "action": {
        if (node.add_labels?.length || node.remove_labels?.length) effects.push({ type: "labels", add: node.add_labels ?? [], remove: node.remove_labels ?? [] });
        if (node.attributes) effects.push({ type: "attributes", values: Object.fromEntries(Object.entries(node.attributes).map(([k, v]) => [k, tmpl(v)])) });
        if (node.team_id || node.assignee_id) effects.push({ type: "assign", team_id: node.team_id, assignee_id: node.assignee_id });
        if (node.priority !== undefined) effects.push({ type: "priority", priority: node.priority });
        if (node.status) effects.push({ type: "status", status: node.status });
        current = node.next;
        break;
      }
      case "agent": {
        if (node.text) outputs.push({ text: tmpl(node.text) });
        const instructions = node.instructions ? tmpl(node.instructions) : undefined;
        if (instructions) s.vars._instructions = instructions; else delete s.vars._instructions;
        if (node.tools) s.vars._tools = node.tools; else delete s.vars._tools;
        return done({ kind: "agent", instructions, ...(node.answer && input ? { question: input } : {}) }, { ...s, mode: "agent" });
      }
      case "handoff": {
        // Its team, labels and priority are applied by the caller, on top of the tenant's handoff routing.
        const reason = node.reason ? tmpl(node.reason) : `flow "${flow.id}" sent it to a person`;
        const note = node.note ? tmpl(node.note) : `Flow "${flow.id}": ${reason}.\n${describeVars(s.vars)}`.trim();
        return done({ kind: "handoff", category: node.category, reason, note, text: node.text ? tmpl(node.text) : undefined }, null);
      }
      case "end":
        if (node.text) outputs.push({ text: tmpl(node.text) });
        return done({ kind: "end" }, null);
    }
  }
  // A message or action with no next node ends the flow.
  return done({ kind: "end" }, null);
}

/** Whether a message is one of the flow's restart keywords. */
export const isKeyword = (flow: Flow, message: string) => { const m = normalize(message); return m.length > 0 && flow.keywords.some((k) => normalize(k) === m); };
/** Whether any part of a message matches one of the flow's triggers. */
export const isTriggered = (flow: Flow, message: string) => {
  if (!flow.triggers?.length) return false;
  const m = stripAccents(message.slice(0, 5_000)).replace(/\s+/g, " ");
  return flow.triggers.some((t) => { try { return new RegExp(t, "u").test(m); } catch { return false; } });
};
/**
 * Whether a message is a complete answer by itself (a menu pick, a value the flow asked for, a keyword or a trigger),
 * so there is no point in waiting for the rest of a burst.
 */
export function isCompleteReply(flows: Flow[], session: Pick<Session, "flow_id" | "node" | "mode"> | null, message: string): boolean {
  if (flows.some((f) => isKeyword(f, message) || isTriggered(f, message))) return true;
  const node = session?.mode === "flow" ? flows.find((f) => f.id === session.flow_id)?.nodes[session.node] : undefined;
  if (node?.type === "menu") return matchOption(message, node.options) !== null;
  return node?.type === "ask" && node.validate !== "text" && extract(message, node.validate) === message.trim();
}
/** Channels where Chatwoot turns input_select into native buttons or lists. */
const BUTTON_CHANNELS = new Set(["Channel::Whatsapp", "Channel::WebWidget", "Channel::Telegram", "Channel::FacebookPage"]);
export const channelHasButtons = (channel?: string) => !!channel && BUTTON_CHANNELS.has(channel);
