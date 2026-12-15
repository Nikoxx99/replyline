// Menu flows: deterministic chatbots ("1. Orders, 2. Sales...") that run before, beside or instead of the AI agent.
// A flow is a JSON graph of nodes. The engine is pure: it takes the session and the customer's input and returns
// what to send, what to change in Chatwoot and what happens next. The caller delivers it, so the same engine
// runs in production, in `replyline flow test` and in the tests.
import { z } from "zod";
import { query } from "./db.js";
import type { SelectItem, Priority } from "../channels/chatwoot.js";

// ---------------- definition ----------------

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "use letters, numbers, _ and -");
const text = z.string().min(1).max(4096);
const labels = z.array(z.string().min(1).max(255)).max(20);
const priority = z.enum(["urgent", "high", "medium", "low"]).nullable();

const MessageNode = z.object({
  type: z.literal("message"),
  text,
  next: id.optional().describe("node to run next; none ends the flow"),
}).strict();

const MenuOption = z.object({
  label: z.string().min(1).max(200).describe("what the customer sees; buttons show its first 20 characters"),
  next: id,
  match: z.array(z.string().min(1)).optional().describe("extra words that pick this option, e.g. [\"price\", \"cost\"]"),
}).strict();

const MenuNode = z.object({
  type: z.literal("menu"),
  text,
  options: z.array(MenuOption).min(1).max(20),
  buttons: z.enum(["auto", "always", "never"]).default("auto")
    .describe("auto: buttons where the channel shows them (WhatsApp, web widget, Telegram) and a numbered list elsewhere"),
  fallback: z.enum(["retry", "agent", "classify"]).default("retry")
    .describe("when the reply matches no option. retry: ask again. agent: the AI agent answers it and the menu stays. classify: the AI picks the option"),
  retry_text: z.string().max(1024).optional(),
  max_retries: z.number().int().min(0).max(10).default(2),
  on_fail: id.optional().describe("node after max_retries; by default the conversation goes to a human"),
}).strict();

const Validation = z.union([
  z.enum(["text", "number", "email", "phone"]),
  z.object({ pattern: z.string().min(1), flags: z.string().regex(/^[imsu]*$/).optional() }).strict(),
]);

const AskNode = z.object({
  type: z.literal("ask"),
  text,
  var: z.string().regex(/^[a-z_][a-z0-9_]{0,47}$/),
  validate: Validation.default("text"),
  error_text: z.string().max(1024).optional(),
  max_retries: z.number().int().min(0).max(10).default(2),
  on_fail: id.optional(),
  save_to_attribute: z.string().regex(/^[a-z_][a-z0-9_]{0,47}$/).optional().describe("also saves it as a conversation custom attribute"),
  next: id,
}).strict();

const ToolNode = z.object({
  type: z.literal("tool"),
  tool: z.string().regex(/^[a-z][a-z0-9_]{1,47}$/).describe("name of one of the tenant's tools"),
  args: z.record(z.string(), z.string()).default({}).describe("values with {{templates}}"),
  var: z.string().regex(/^[a-z_][a-z0-9_]{0,47}$/),
  next: id,
  on_error: id.optional(),
}).strict();

const BranchCase = z.object({
  value: z.string().describe("a {{template}}, e.g. {{vars.plan}}"),
  equals: z.string().optional(),
  contains: z.string().optional(),
  matches: z.string().optional(),
  exists: z.boolean().optional(),
  next: id,
}).strict();

const BranchNode = z.object({
  type: z.literal("branch"),
  cases: z.array(BranchCase).min(1),
  else: id,
}).strict();

const ActionNode = z.object({
  type: z.literal("action"),
  add_labels: labels.optional(),
  remove_labels: labels.optional(),
  attributes: z.record(z.string(), z.string()).optional().describe("conversation custom attributes; values take {{templates}}"),
  team_id: z.number().int().positive().optional(),
  assignee_id: z.number().int().positive().optional(),
  priority: priority.optional(),
  status: z.enum(["open", "pending", "resolved", "snoozed"]).optional(),
  next: id.optional(),
}).strict();

const AgentNode = z.object({
  type: z.literal("agent"),
  text: z.string().max(4096).optional().describe("sent before the AI agent takes over"),
  instructions: z.string().max(4096).optional().describe("extra instructions for the AI agent in this conversation"),
}).strict();

const HandoffNode = z.object({
  type: z.literal("handoff"),
  text: z.string().max(4096).optional().describe("for the customer; by default the tenant's handoff message"),
  category: z.enum(["no_info", "asked_for_human", "complaint", "payment", "upset", "other"]).default("asked_for_human"),
  reason: z.string().max(500).optional(),
  note: z.string().max(4096).optional().describe("private note for the agents; by default what the flow captured"),
  team_id: z.number().int().positive().optional(),
  assignee_id: z.number().int().positive().optional(),
  labels: labels.optional(),
  priority: priority.optional(),
}).strict();

const EndNode = z.object({
  type: z.literal("end"),
  text: z.string().max(4096).optional(),
}).strict();

export const FlowNode = z.discriminatedUnion("type", [
  MessageNode, MenuNode, AskNode, ToolNode, BranchNode, ActionNode, AgentNode, HandoffNode, EndNode,
]);

export const FlowDefinition = z.object({
  $schema: z.string().optional(),
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, "lowercase letters, numbers, _ and -"),
  name: z.string().max(200).optional(),
  description: z.string().max(2000).optional(),
  start: id,
  keywords: z.array(z.string().min(1)).default([])
    .describe("messages that start this flow at any time, e.g. [\"menu\", \"0\"]"),
  nodes: z.record(id, FlowNode),
}).strict();

export type Flow = z.infer<typeof FlowDefinition>;
export type Node = z.infer<typeof FlowNode>;
export type MenuNodeT = z.infer<typeof MenuNode>;

/** JSON Schema of a flow, so editors and AI assistants can write valid flows. */
export const flowJsonSchema = () => z.toJSONSchema(FlowDefinition, { io: "input" });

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
  const parsed = FlowDefinition.safeParse(input);
  if (!parsed.success) {
    return {
      errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
      warnings: [],
    };
  }
  const flow = parsed.data;
  const errors: string[] = [];
  const warnings: string[] = [];
  const names = Object.keys(flow.nodes);
  if (!flow.nodes[flow.start]) errors.push(`start: there is no node "${flow.start}"`);
  for (const [name, node] of Object.entries(flow.nodes)) {
    for (const next of nextsOf(node)) {
      if (!flow.nodes[next]) errors.push(`nodes.${name}: goes to "${next}", which does not exist`);
    }
    if (node.type === "menu") {
      if (node.buttons !== "never") {
        for (const o of node.options) {
          if (o.label.length > 20) warnings.push(`nodes.${name}: "${o.label}" is longer than 20 characters; WhatsApp buttons cut it`);
        }
      }
      if (node.buttons === "always" && node.options.length > 10) errors.push(`nodes.${name}: WhatsApp lists take at most 10 options`);
    }
    if (node.type === "tool" && opts.tools && !opts.tools.includes(node.tool)) {
      errors.push(`nodes.${name}: the tool "${node.tool}" does not exist for this tenant (replyline tool list)`);
    }
    if (node.type === "branch") {
      for (const c of node.cases) {
        if (c.matches) {
          try {
            new RegExp(c.matches, "i");
          } catch {
            errors.push(`nodes.${name}: invalid regular expression ${c.matches}`);
          }
        }
      }
    }
    if (node.type === "ask" && typeof node.validate === "object") {
      try {
        new RegExp(node.validate.pattern, node.validate.flags);
      } catch {
        errors.push(`nodes.${name}: invalid regular expression ${node.validate.pattern}`);
      }
    }
  }
  if (!errors.length) {
    const seen = new Set<string>();
    const stack = [flow.start];
    while (stack.length) {
      const n = stack.pop()!;
      if (seen.has(n)) continue;
      seen.add(n);
      stack.push(...nextsOf(flow.nodes[n]));
    }
    for (const n of names) if (!seen.has(n)) warnings.push(`nodes.${n}: never reached from "${flow.start}"`);
  }
  return { flow: errors.length ? undefined : flow, errors, warnings };
}

// ---------------- storage ----------------

export type StoredFlow = { flow_id: string; definition: Flow; active: boolean; version: number; updated_at: Date };

export async function saveFlow(tenantId: string, flow: Flow): Promise<StoredFlow> {
  const { rows } = await query<StoredFlow>(
    `INSERT INTO flows (tenant_id, flow_id, definition) VALUES ($1,$2,$3)
     ON CONFLICT (tenant_id, flow_id) DO UPDATE SET definition=EXCLUDED.definition, version=flows.version+1, updated_at=now()
     RETURNING flow_id, definition, active, version, updated_at`,
    [tenantId, flow.id, JSON.stringify(flow)],
  );
  return rows[0];
}

export async function listFlows(tenantId: string, onlyActive = false): Promise<StoredFlow[]> {
  return (await query<StoredFlow>(
    `SELECT flow_id, definition, active, version, updated_at FROM flows
     WHERE tenant_id=$1 AND ($2 = false OR active) ORDER BY flow_id`,
    [tenantId, onlyActive],
  )).rows;
}

export async function getFlow(tenantId: string, flowId: string): Promise<StoredFlow> {
  const { rows } = await query<StoredFlow>(
    "SELECT flow_id, definition, active, version, updated_at FROM flows WHERE tenant_id=$1 AND flow_id=$2", [tenantId, flowId],
  );
  if (!rows[0]) throw new Error(`Flow "${flowId}" does not exist. Import it with: replyline flow import <file.json>`);
  return rows[0];
}

export async function setFlowActive(tenantId: string, flowId: string, active: boolean) {
  await getFlow(tenantId, flowId);
  await query("UPDATE flows SET active=$3, updated_at=now() WHERE tenant_id=$1 AND flow_id=$2", [tenantId, flowId, active]);
}

export async function deleteFlow(tenantId: string, flowId: string) {
  await getFlow(tenantId, flowId);
  await query("DELETE FROM flows WHERE tenant_id=$1 AND flow_id=$2", [tenantId, flowId]);
  await query("DELETE FROM flow_sessions WHERE tenant_id=$1 AND flow_id=$2", [tenantId, flowId]);
}

// ---------------- sessions ----------------

export type Session = { flow_id: string; node: string; mode: "flow" | "agent"; vars: Record<string, unknown>; retries: number; updated_at?: Date };

export async function getSession(tenantId: string, conversationId: number): Promise<Session | null> {
  const { rows } = await query<Session>(
    "SELECT flow_id, node, mode, vars, retries, updated_at FROM flow_sessions WHERE tenant_id=$1 AND conversation_id=$2",
    [tenantId, conversationId],
  );
  return rows[0] ?? null;
}

export async function saveSession(tenantId: string, conversationId: number, s: Session | null) {
  if (!s) {
    await query("DELETE FROM flow_sessions WHERE tenant_id=$1 AND conversation_id=$2", [tenantId, conversationId]);
    return;
  }
  await query(
    `INSERT INTO flow_sessions (tenant_id, conversation_id, flow_id, node, mode, vars, retries, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now())
     ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET flow_id=EXCLUDED.flow_id, node=EXCLUDED.node, mode=EXCLUDED.mode,
       vars=EXCLUDED.vars, retries=EXCLUDED.retries, updated_at=now()`,
    [tenantId, conversationId, s.flow_id, s.node, s.mode, JSON.stringify(s.vars), s.retries],
  );
}

// ---------------- engine ----------------

export type FlowContext = {
  conversation: { id: number; channel?: string; inbox_id?: number };
  contact: { id?: number; name?: string; email?: string; phone?: string };
};

export type FlowOutput = { text: string; items?: SelectItem[] };

export type FlowEffect =
  | { type: "labels"; add: string[]; remove: string[] }
  | { type: "attributes"; values: Record<string, string> }
  | { type: "assign"; team_id?: number; assignee_id?: number }
  | { type: "priority"; priority: Priority }
  | { type: "status"; status: "open" | "pending" | "resolved" | "snoozed" };

export type FlowNext =
  | { kind: "wait" }
  | { kind: "end" }
  | { kind: "agent"; question?: string; instructions?: string }
  | { kind: "handoff"; category: string; reason: string; note: string; text?: string };

export type FlowStep = { outputs: FlowOutput[]; effects: FlowEffect[]; next: FlowNext; session: Session | null; trace: string[] };

export type FlowDeps = {
  /** Runs one of the tenant's tools. */
  runTool: (name: string, args: Record<string, string>) => Promise<string>;
  /** Picks the menu option that matches a free-text reply (AI), or null. */
  classify?: (reply: string, options: string[]) => Promise<number | null>;
  /** Whether the channel shows buttons. */
  buttons: boolean;
};

/** Lowercase, no accents, keycap digits as digits, no surrounding punctuation. */
export const normalize = (s: string) => s
  .replace(/([0-9])️?⃣/g, "$1")
  .toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/\s+/g, " ").trim()
  .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

const wordIn = (word: string, text: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(text);

/** Index of the option the customer picked: by number, by label (also a cut button title) or by keyword. */
export function matchOption(reply: string, options: { label: string; match?: string[] }[]): number | null {
  const r = normalize(reply);
  if (!r) return null;
  const num = r.match(/^(?:#|n|no|nro|option|opcion|opcao)?\s*(\d{1,2})$/);
  if (num) {
    const i = Number(num[1]) - 1;
    return i >= 0 && i < options.length ? i : null;
  }
  const exact = options.findIndex((o) => normalize(o.label) === r || normalize(o.label.slice(0, 20)) === r);
  if (exact >= 0) return exact;
  const hits = new Set<number>();
  options.forEach((o, i) => {
    if (o.match?.some((m) => wordIn(normalize(m), r))) hits.add(i);
    const label = normalize(o.label);
    if (label.length >= 4 && wordIn(label, r)) hits.add(i);
  });
  return hits.size === 1 ? [...hits][0] : null;
}

/** "{{vars.order.status}}", "{{contact.name}}", "{{input}}" → values; unknown paths become "". */
export function render(template: string, scope: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([a-zA-Z_][\w.]*)\s*\}\}/g, (_, path: string) => {
    let v: any = scope;
    for (const k of path.split(".")) v = v == null ? undefined : v[k];
    if (v == null) return "";
    return typeof v === "object" ? JSON.stringify(v) : String(v);
  });
}

const EMAIL_RE = /[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>().,;:]{2,}/;
const PHONE_RE = /\+?\d[\d\s().-]{5,18}\d/;
const NUMBER_RE = /-?\d+(?:[.,]\d+)?/;

/** Pulls the value out of a reply ("my order is 4521" → "4521"), or null when it is not valid. */
export function extract(reply: string, v: z.infer<typeof Validation>): string | null {
  const s = reply.trim();
  if (!s) return null;
  if (v === "text") return s;
  if (v === "number") return s.match(NUMBER_RE)?.[0] ?? null;
  if (v === "email") return s.match(EMAIL_RE)?.[0] ?? null;
  if (v === "phone") {
    const m = s.match(PHONE_RE)?.[0];
    return m && m.replace(/\D/g, "").length >= 7 ? m.replace(/[\s().-]/g, "") : null;
  }
  const m = s.match(new RegExp(v.pattern, v.flags));
  return m ? (m[1] ?? m[0]) : null;
}

const parseMaybeJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

const MAX_NODES_PER_TURN = 30;

function menuOutput(node: MenuNodeT, text: string, deps: FlowDeps): FlowOutput {
  const useButtons = node.buttons === "always" || (node.buttons === "auto" && deps.buttons && node.options.length <= 10);
  // The numbered list stays in the text: some channels drop the buttons and show only the text.
  const listed = `${text}\n\n${node.options.map((o, i) => `${i + 1}. ${o.label}`).join("\n")}`;
  if (useButtons) return { text: listed, items: node.options.map((o) => ({ title: o.label.slice(0, 20), value: o.label })) };
  return { text: listed };
}

/** What the flow captured, for the agents' private note. */
export const describeVars = (vars: Record<string, unknown>) => Object.entries(vars)
  .filter(([k]) => !k.startsWith("_"))
  .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`.slice(0, 300))
  .join("\n");

/**
 * Advances a conversation through a flow.
 * With no session the flow starts at `start` and the customer's message is not taken as an answer.
 * With a session waiting on a menu or a question, `input` answers it.
 */
export async function stepFlow(flow: Flow, session: Session | null, input: string, ctx: FlowContext, deps: FlowDeps): Promise<FlowStep> {
  const outputs: FlowOutput[] = [];
  const effects: FlowEffect[] = [];
  const trace: string[] = [];
  // A session on a node that no longer exists (the flow was edited) starts over.
  if (session && !flow.nodes[session.node]) session = null;
  const s: Session = session && session.flow_id === flow.id
    ? { ...session, vars: { ...session.vars } }
    : { flow_id: flow.id, node: flow.start, mode: "flow", vars: {}, retries: 0 };
  const scope = () => ({ vars: s.vars, contact: ctx.contact, conversation: ctx.conversation, input });
  const done = (next: FlowNext, keep: Session | null): FlowStep => ({ outputs, effects, next, session: keep, trace });
  const toHuman = (reason: string): FlowStep => done({
    kind: "handoff", category: "other", reason, note: `Flow "${flow.id}": ${reason}.\n${describeVars(s.vars)}`.trim(),
  }, null);

  let current: string | undefined = s.node;
  // Whether the customer's input still has to be consumed by the node we are on.
  let pendingInput = session !== null && session.flow_id === flow.id && session.mode === "flow";

  for (let steps = 0; current; steps++) {
    if (steps >= MAX_NODES_PER_TURN) throw new Error(`Flow "${flow.id}" ran ${MAX_NODES_PER_TURN} nodes without waiting for the customer (a loop?)`);
    const node: Node | undefined = flow.nodes[current];
    if (!node) throw new Error(`Flow "${flow.id}" has no node "${current}"`);
    trace.push(current);
    s.node = current;

    switch (node.type) {
      case "message":
        outputs.push({ text: render(node.text, scope()) });
        current = node.next;
        break;

      case "menu": {
        if (!pendingInput) {
          s.retries = 0;
          outputs.push(menuOutput(node, render(node.text, scope()), deps));
          return done({ kind: "wait" }, s);
        }
        pendingInput = false;
        let pick = matchOption(input, node.options);
        if (pick === null && node.fallback === "agent") {
          // A question outside the menu: the AI answers it and the menu stays where it was.
          return done({ kind: "agent", question: input }, s);
        }
        if (pick === null && node.fallback === "classify" && deps.classify) {
          pick = await deps.classify(input, node.options.map((o) => o.label));
        }
        if (pick === null) {
          s.retries += 1;
          if (s.retries > node.max_retries) {
            s.retries = 0;
            if (node.on_fail) {
              current = node.on_fail;
              break;
            }
            return toHuman("the customer did not pick a menu option");
          }
          const retry = node.retry_text ? render(node.retry_text, scope()) : render(node.text, scope());
          outputs.push(menuOutput(node, retry, deps));
          return done({ kind: "wait" }, s);
        }
        s.retries = 0;
        s.vars[`${current}`] = node.options[pick].label;
        current = node.options[pick].next;
        break;
      }

      case "ask": {
        if (!pendingInput) {
          s.retries = 0;
          outputs.push({ text: render(node.text, scope()) });
          return done({ kind: "wait" }, s);
        }
        pendingInput = false;
        const value = extract(input, node.validate);
        if (value === null) {
          s.retries += 1;
          if (s.retries > node.max_retries) {
            s.retries = 0;
            if (node.on_fail) {
              current = node.on_fail;
              break;
            }
            return toHuman(`the customer did not give a valid ${node.var}`);
          }
          outputs.push({ text: render(node.error_text ?? node.text, scope()) });
          return done({ kind: "wait" }, s);
        }
        s.retries = 0;
        s.vars[node.var] = value;
        if (node.save_to_attribute) effects.push({ type: "attributes", values: { [node.save_to_attribute]: value } });
        current = node.next;
        break;
      }

      case "tool": {
        const args = Object.fromEntries(Object.entries(node.args).map(([k, v]) => [k, render(v, scope())]));
        const out = await deps.runTool(node.tool, args);
        const failed = /^(Error:|Not found \(404\))/.test(out);
        s.vars[node.var] = parseMaybeJson(out);
        current = failed && node.on_error ? node.on_error : node.next;
        break;
      }

      case "branch": {
        const hit = node.cases.find((c) => {
          const v = render(c.value, scope());
          if (c.exists !== undefined) return c.exists === (v.trim() !== "");
          if (c.equals !== undefined) return normalize(v) === normalize(c.equals);
          if (c.contains !== undefined) return normalize(v).includes(normalize(c.contains));
          if (c.matches !== undefined) return new RegExp(c.matches, "i").test(v);
          return v.trim() !== "";
        });
        current = hit ? hit.next : node.else;
        break;
      }

      case "action": {
        if (node.add_labels?.length || node.remove_labels?.length) {
          effects.push({ type: "labels", add: node.add_labels ?? [], remove: node.remove_labels ?? [] });
        }
        if (node.attributes) {
          effects.push({ type: "attributes", values: Object.fromEntries(Object.entries(node.attributes).map(([k, v]) => [k, render(v, scope())])) });
        }
        if (node.team_id || node.assignee_id) effects.push({ type: "assign", team_id: node.team_id, assignee_id: node.assignee_id });
        if (node.priority !== undefined) effects.push({ type: "priority", priority: node.priority });
        if (node.status) effects.push({ type: "status", status: node.status });
        current = node.next;
        break;
      }

      case "agent": {
        if (node.text) outputs.push({ text: render(node.text, scope()) });
        const instructions = node.instructions ? render(node.instructions, scope()) : undefined;
        if (instructions) s.vars._instructions = instructions;
        else delete s.vars._instructions;
        return done({ kind: "agent", instructions }, { ...s, mode: "agent" });
      }

      case "handoff": {
        // Its team, labels and priority are applied by the caller, on top of the tenant's handoff routing.
        const reason = node.reason ? render(node.reason, scope()) : `flow "${flow.id}" sent it to a person`;
        const note = node.note ? render(node.note, scope()) : `Flow "${flow.id}": ${reason}.\n${describeVars(s.vars)}`.trim();
        return done({ kind: "handoff", category: node.category, reason, note, text: node.text ? render(node.text, scope()) : undefined }, null);
      }

      case "end":
        if (node.text) outputs.push({ text: render(node.text, scope()) });
        return done({ kind: "end" }, null);
    }
  }
  // A message or action with no next node ends the flow.
  return done({ kind: "end" }, null);
}

/** Whether a message is one of the flow's restart keywords. */
export const isKeyword = (flow: Flow, message: string) => {
  const m = normalize(message);
  return m.length > 0 && flow.keywords.some((k) => normalize(k) === m);
};

/** Channels where Chatwoot turns input_select into native buttons or lists. */
const BUTTON_CHANNELS = ["Channel::Whatsapp", "Channel::WebWidget", "Channel::Telegram", "Channel::FacebookPage"];
export const channelHasButtons = (channel?: string) => !!channel && BUTTON_CHANNELS.includes(channel);
