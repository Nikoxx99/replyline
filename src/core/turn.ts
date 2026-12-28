// One turn of a conversation: the customer wrote (maybe several messages); decide who answers and deliver it.
// Order: a flow trigger, a flow keyword, an active flow, the tenant's entry flow, and otherwise the AI agent.
// Everything goes out through a Channel, so Chatwoot is one implementation and tests or the CLI are others.
//
// A turn has two halves. Thinking reads the burst and produces a plan: the messages, the Chatwoot changes, the
// handoff and what to store at the end. Delivering sends the plan step by step. For durable turns the plan is
// saved before the first step and the progress after each one, so a retry (after a failure, a crash or a deploy)
// continues the same plan where it stopped: it never asks the model again, never repeats a tool call, and never
// sends twice what Chatwoot confirmed it received.
import { createHash, randomUUID } from "node:crypto";
import { answer, classifyOption, DEFAULT_HANDOFF_MESSAGE } from "./agent.js";
import {
  clean, commitTurn, logEvent, pendingMedia, redact, setMessageText, withConversationLock, withConversationTurn,
  type BurstMessage, type Turn, type TurnCommit,
} from "./conversations.js";
import { isModelRefusal } from "./llm.js";
import { messageText } from "./media.js";
import { runTool, toolFromRow, type AgentTool, type ToolContext } from "./tools.js";
import { config } from "./config.js";
import {
  channelHasButtons, describeVars, extract, isKeyword, isTriggered, matchOption, stepFlow,
  type Flow, type FlowContext, type FlowEffect, type Session,
} from "./flows.js";
import type { Tenant } from "./tenants.js";
import { BudgetExceededError, withTenant } from "./budget.js";
import { forgetClaim, loadState, saveState, type Delivery, type TurnContext, type TurnJob, type TurnPlan } from "./jobs.js";
import type { SelectItem, Priority } from "../channels/chatwoot.js";

export type MessageTemplate = { name: string; language: string; category?: string; params?: Record<string, unknown> };
export type ConversationState = { status?: string; can_reply?: boolean };

export interface Channel {
  /** `ref` identifies the message in its plan; channels that report the bot's own messages back return it (receipts). */
  sendMessage(conversationId: number, content: string, items?: SelectItem[], ref?: string): Promise<unknown>;
  sendPrivateNote(conversationId: number, content: string): Promise<unknown>;
  setStatus(conversationId: number, status: "open" | "pending" | "resolved" | "snoozed"): Promise<unknown>;
  /** A pre-approved message (a WhatsApp template), for when the channel no longer takes free text. */
  sendTemplate?(conversationId: number, content: string, template: MessageTemplate): Promise<unknown>;
  /** The conversation as the channel sees it now; undefined when it cannot tell. */
  state?(conversationId: number): Promise<ConversationState | undefined>;
  typing?(conversationId: number, on: boolean): Promise<unknown>;
  updateLabels?(conversationId: number, add: string[], remove: string[], current?: string[]): Promise<unknown>;
  assign?(conversationId: number, to: { team_id?: number; assignee_id?: number }): Promise<unknown>;
  setPriority?(conversationId: number, priority: Priority): Promise<unknown>;
  setConversationAttributes?(conversationId: number, attrs: Record<string, unknown>, current?: Record<string, unknown>): Promise<unknown>;
}

export type TurnResult =
  | { action: "grouped" }
  | { action: "cancelled"; why: string }
  | { action: "answered"; messages: number; flow?: string }
  | { action: "handoff"; reason: string; category: string; messages: number; flow?: string };
/** What a turn returns, with the messages it answered (the HTTP API stores its reply on them). */
export type TurnOutcome = TurnResult & { burstIds?: number[]; tools?: string[] };

/** Tenant-wide routing for every handoff (agent or flow): team, labels and priority in Chatwoot. */
export type HandoffRouting = { team_id?: number; labels?: string[]; priority?: Priority };
export type TurnOptions = {
  /** The durable turn being run: the plan, the progress and tool results are saved in it. */
  job?: TurnJob;
  /** For turns without a durable job (HTTP API): checked before delivering; false when a person took over. */
  stillOurs?: () => Promise<boolean>;
  /** Whether another attempt follows if this one fails: until the last one, a temporary media error retries. */
  finalAttempt?: boolean;
};

type Plan = TurnPlan & { commit: TurnCommit; result: TurnResult };

const CANCELLED = { action: "cancelled", why: "a person took the conversation" } as const;

export const handoffRouting = (tenant: Tenant): HandoffRouting => {
  const s = tenant.settings ?? {};
  return {
    team_id: typeof s.handoff_team_id === "number" ? s.handoff_team_id : undefined,
    labels: Array.isArray(s.handoff_labels) ? (s.handoff_labels as string[]) : undefined,
    priority: (s.handoff_priority as Priority | undefined) ?? undefined,
  };
};

/** Bot turns allowed per conversation in 10 minutes before Replyline suspects a loop (another bot, an auto-reply). */
export const maxBotTurns = (tenant: Tenant) => Number(tenant.settings?.max_bot_turns ?? 15);
const tenantHandoffText = (tenant: Tenant) => tenant.settings?.handoff_message as string | undefined;

/**
 * Applies Chatwoot changes on top of the labels and attributes the webhook carried.
 * They are best effort: a wrong team id or an old Chatwoot must not stop the customer's reply.
 */
export async function applyEffects(tenant: Tenant, channel: Channel, conversationId: number, ctx: TurnContext, effects: FlowEffect[]) {
  for (const e of effects) {
    try {
      if (e.type === "labels") {
        await channel.updateLabels?.(conversationId, e.add, e.remove, ctx.labels);
        ctx.labels = [...new Set([...(ctx.labels ?? []), ...e.add])].filter((l) => !e.remove.includes(l));
      } else if (e.type === "attributes") {
        await channel.setConversationAttributes?.(conversationId, e.values, ctx.attributes);
        ctx.attributes = { ...(ctx.attributes ?? {}), ...e.values };
      } else if (e.type === "assign") await channel.assign?.(conversationId, { team_id: e.team_id, assignee_id: e.assignee_id });
      else if (e.type === "priority") await channel.setPriority?.(conversationId, e.priority);
      else if (e.type === "status") await channel.setStatus(conversationId, e.status);
    } catch (err: any) {
      await logEvent(tenant.id, conversationId, "error", { action: e.type, message: String(err?.message ?? err).slice(0, 500) });
    }
  }
}

/**
 * The steps of a handoff. The status goes first: if it fails nothing was promised yet and the turn retries.
 * Then the customer's message; the routing and the note are best effort.
 */
function handoffDeliveries(tenant: Tenant, h: { text: string; note: string; routing?: HandoffRouting }, bestEffortMessage = false): Delivery[] {
  const own = Object.fromEntries(Object.entries(h.routing ?? {}).filter(([, v]) => v !== undefined && v !== null));
  const r: HandoffRouting = { ...handoffRouting(tenant), ...own };
  const effects: FlowEffect[] = [];
  if (r.labels?.length) effects.push({ type: "labels", add: r.labels, remove: [] });
  if (r.team_id) effects.push({ type: "assign", team_id: r.team_id });
  if (r.priority) effects.push({ type: "priority", priority: r.priority });
  return [
    { kind: "open" },
    { kind: "message", text: h.text, ...(bestEffortMessage ? { bestEffort: true } : {}) },
    ...(effects.length ? [{ kind: "effects" as const, effects }] : []),
    { kind: "note", text: h.note },
  ];
}

/** Picks the flow that owns this turn, if any. */
function pickFlow(tenant: Tenant, flows: Flow[], session: Session | null, lastMessage: string, triggered?: Flow) {
  if (triggered) return { flow: triggered, session: null };
  if (!flows.length) return { flow: undefined, session: null as Session | null };
  if (session?.updated_at && Date.now() - new Date(session.updated_at).getTime() > config.flowTimeoutMinutes * 60_000) session = null;
  const byKeyword = flows.find((f) => isKeyword(f, lastMessage));
  if (byKeyword) return { flow: byKeyword, session: null };
  if (session) {
    const flow = flows.find((f) => f.id === session!.flow_id);
    if (flow) return { flow, session };
  }
  const entry = tenant.settings?.entry_flow as string | undefined;
  return { flow: entry ? flows.find((f) => f.id === entry) : undefined, session: null };
}

/**
 * The message that answers the node the flow waits on: the latest one of the burst that fits it ("4521" in
 * "4521", "thanks"), otherwise the last one (R28).
 */
function flowInput(flow: Flow, session: Session | null, burst: BurstMessage[]): string {
  const node = session?.mode === "flow" && session.flow_id === flow.id ? flow.nodes[session.node] : undefined;
  const fits = node?.type === "ask" ? (t: string) => extract(t, node.validate) !== null
    : node?.type === "menu" ? (t: string) => matchOption(t, node.options) !== null : undefined;
  return (fits && burst.findLast((m) => fits(m.content))?.content) || burst.at(-1)!.content;
}

/** JSON with sorted keys: the same call always gets the same key. */
const stableJson = (v: unknown) => JSON.stringify(v, (_, x) =>
  x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x);

/**
 * Runs the tenant's tools for a durable turn. A call that changes data (POST) is made once per turn: its result is
 * saved, a retry reuses it, and the business's API gets an Idempotency-Key that stays the same across retries (R14).
 */
export function toolRunner(job: TurnJob | undefined, toolCtx: ToolContext) {
  return async (t: AgentTool, input: Record<string, unknown>): Promise<string> => {
    if (t.method !== "POST" || !job) return runTool(t, input, toolCtx);
    const key = createHash("sha256").update(`${t.name}\n${stableJson(input)}`).digest("base64url").slice(0, 22);
    const memo = job.state?.tools?.[key];
    if (memo !== undefined) return memo;
    let scope = job.state?.scope;
    if (!scope) await saveState(job, { scope: (scope = randomUUID()) });
    const out = await runTool(t, input, toolCtx, { idempotencyKey: `replyline-${scope}-${key}` });
    if (!out.startsWith("Error:")) await saveState(job, { tools: { ...(job.state?.tools ?? {}), [key]: out } });
    return out;
  };
}

/** Reads the burst and decides the answer. Sends nothing (except "typing..."); null when there is nothing to answer. */
async function think(tenant: Tenant, conversationId: number, ctx: TurnContext, channel: Channel, turn: Turn, opts: TurnOptions): Promise<Plan | null> {
  const { burst, history, botTurns, flows, session: rawSession, rawTools } = turn;
  if (burst.length === 0) return null;
  if (burst.some((b) => b.hasMedia)) {
    const resolved = await resolveMedia(tenant.id, conversationId, undefined, { finalAttempt: opts.finalAttempt });
    for (const b of burst) if (resolved.has(b.id)) b.content = resolved.get(b.id)!;
  }
  const burstIds = burst.map((b) => b.id);
  const question = burst.map((b) => b.content).join("\n");
  // Cut before redacting (a huge message must not stall the regexes) and clean after cutting (no half emoji).
  const base = { question: clean(redact(question.slice(0, 2_000)).slice(0, 500)), messages: burst.length };
  const deliveries: Delivery[] = [];
  const texts: string[] = [];
  const say = (text: string, items?: SelectItem[]) => {
    deliveries.push({ kind: "message", text, ...(items?.length ? { items } : {}) });
    texts.push(text);
  };
  const tools: string[] = [];
  const plan = (p: { commit: Omit<TurnCommit, "botReply" | "burstIds">; result: TurnResult; handoff?: boolean }): Plan => ({
    id: randomUUID(), deliveries, result: opts.job ? p.result : { ...p.result, tools }, ...(p.handoff ? { handoff: true } : {}),
    commit: { ...p.commit, botReply: texts.join("\n\n") || undefined, burstIds },
  });
  const handoff = (h: {
    text: string; note: string; category: string; reason: string; routing?: HandoffRouting; detail: object; flowId?: string;
  }): Plan => {
    deliveries.push(...handoffDeliveries(tenant, h));
    texts.push(h.text);
    return plan({
      commit: { session: null, event: { kind: "handoff", detail: { ...h.detail, reason: h.reason, category: h.category } } },
      result: { action: "handoff", reason: h.reason, category: h.category, messages: burst.length, ...(h.flowId ? { flow: h.flowId } : {}) },
      handoff: true,
    });
  };

  const triggered = flows.find((f) => (!ctx.only_triggers || f.trigger_with_human) && isTriggered(f, question));
  if (ctx.only_triggers && !triggered) return plan({ commit: {}, result: { action: "cancelled", why: "a person took the conversation" } });

  // A conversation that keeps bouncing between bots goes to a person instead of burning tokens.
  if (!triggered && botTurns >= maxBotTurns(tenant)) {
    const reason = `more than ${maxBotTurns(tenant)} bot replies in 10 minutes (an automated sender?)`;
    return handoff({
      text: tenantHandoffText(tenant) ?? DEFAULT_HANDOFF_MESSAGE, note: `Replyline stepped aside: ${reason}.`,
      category: "other", reason, detail: base,
    });
  }

  void channel.typing?.(conversationId, true);
  const execute = toolRunner(opts.job, toolContext(conversationId, ctx));
  const run: typeof execute = (tool, input) => {
    tools.push(tool.name);
    return execute(tool, input);
  };

  // ---- flows ----
  const { flow, session } = pickFlow(tenant, flows, rawSession, burst.at(-1)!.content, triggered);
  let agentQuestion = question;
  let agentInstructions: string | undefined;
  let agentTools = rawTools;
  /** The session to store after the agent answers: a flow's, or the agent-mode one, refreshed so it does not expire mid-chat (R31). */
  let agentSession: Session | null | undefined;

  if (flow && (!session || session.mode === "flow")) {
    const fctx: FlowContext = { conversation: { id: conversationId, channel: ctx.channel, inbox_id: ctx.inbox_id }, contact: ctx.contact ?? {} };
    const step = await stepFlow(flow, session, flowInput(flow, session, burst), fctx, {
      buttons: ctx.buttons ?? channelHasButtons(ctx.channel),
      // Only active tools: a deleted or turned-off tool is an error the flow can branch on (R34).
      runTool: async (name, args) => {
        const hit = rawTools.find((t) => t.name === name);
        return hit ? run(toolFromRow(hit), args) : `Error: the tool "${name}" does not exist or is turned off.`;
      },
      // Out of budget, a free-text reply is treated as no match: the menu asks again.
      classify: (reply, options) => classifyOption(reply, options).catch((e) => { if (e instanceof BudgetExceededError) return null; throw e; }),
    });
    const detail = { ...base, flow: flow.id, nodes: step.trace };
    for (const o of step.outputs) say(o.text, o.items);
    if (step.effects.length) deliveries.push({ kind: "effects", effects: step.effects });

    if (step.next.kind === "handoff") {
      const node = flow.nodes[step.trace.at(-1)!];
      return handoff({
        text: step.next.text ?? tenantHandoffText(tenant) ?? DEFAULT_HANDOFF_MESSAGE,
        note: `Replyline: ${step.next.note}`,
        category: step.next.category, reason: step.next.reason,
        routing: node?.type === "handoff" ? { team_id: node.team_id, labels: node.labels, priority: node.priority } : undefined,
        detail, flowId: flow.id,
      });
    }
    if (step.next.kind !== "agent" || !step.next.question) {
      // The flow answered (or an agent node took over and waits for the customer's question).
      return plan({ commit: { session: step.session, event: { kind: "answered", detail } }, result: { action: "answered", messages: burst.length, flow: flow.id } });
    }
    // A free-text question beside a menu (the AI agent answers it and the menu stays) or an agent node that answers.
    agentQuestion = step.session?.mode === "agent" ? question : step.next.question;
    agentInstructions = step.session?.vars?._instructions as string | undefined;
    agentSession = step.session;
  } else if (session?.mode === "agent") {
    agentInstructions = session.vars?._instructions as string | undefined;
    agentSession = session;
  }

  const only = (agentSession ?? undefined)?.vars?._tools;
  if (Array.isArray(only)) agentTools = rawTools.filter((t) => t.context || only.includes(t.name));

  // ---- AI agent ----
  let reply: Awaited<ReturnType<typeof answer>>;
  try {
    reply = await answer(tenant, history, agentQuestion, {
      instructions: agentInstructions, tool: toolContext(conversationId, ctx), tools: agentTools.map(toolFromRow), run,
      claims: rawTools.flatMap((t) => (t.claim ? [{ name: t.name, claim: t.claim }] : [])),
    });
  } catch (e) {
    if (!(e instanceof BudgetExceededError)) throw e;
    // The month's AI budget is used up: people answer, menus keep working, nothing else is spent.
    const reason = `monthly AI budget used up (${e.reason})`;
    return handoff({
      text: tenantHandoffText(tenant) ?? DEFAULT_HANDOFF_MESSAGE,
      note: `Replyline: the AI agent is paused because the ${reason}. Menu flows keep answering. Raise it with: replyline budget ${tenant.slug} --monthly-usd <amount>`,
      category: "budget", reason, detail: base,
    });
  }
  const agentBase = {
    ...base, ...(flow ? { flow: flow.id } : {}),
    // Reading everything says nothing about which documents get used.
    ...(reply.whole ? { whole_knowledge: true } : { sources: reply.sources.map((s) => s.document_id) }), tools: reply.tools.map((t) => t.name),
  };
  if (reply.kind === "handoff") {
    const captured = session?.vars ? describeVars(session.vars) : "";
    const note = `Replyline handed this conversation to a human (${reply.category}). Reason: ${reply.reason}${captured ? `\n${captured}` : ""}`;
    return handoff({ text: reply.text, note, category: reply.category, reason: reply.reason, detail: agentBase });
  }
  say(reply.text);
  return plan({
    commit: { ...(agentSession !== undefined ? { session: agentSession } : {}), event: { kind: "answered", detail: agentBase } },
    result: { action: "answered", messages: burst.length },
  });
}

/** Sends one step of a plan. */
async function send(tenant: Tenant, conversationId: number, ctx: TurnContext, channel: Channel, d: Delivery, ref: string) {
  const logged = (action: string) => (e: any) => logEvent(tenant.id, conversationId, "error", { action, message: String(e?.message ?? e).slice(0, 500) });
  if (d.kind === "message") {
    try {
      await channel.sendMessage(conversationId, d.text, d.items, ref);
    } catch (e) {
      if (!d.bestEffort) throw e;
      await logged("message")(e);
    }
  } else if (d.kind === "effects") await applyEffects(tenant, channel, conversationId, ctx, d.effects as FlowEffect[]);
  else if (d.kind === "open") await channel.setStatus(conversationId, "open");
  else await channel.sendPrivateNote(conversationId, d.text).catch(logged("note"));
}

/**
 * Delivers a plan from where it stopped and stores the turn. Before each step it records the step (which also
 * checks that the turn is still ours: a person may have stepped in between two messages, R19). A step whose
 * receipt arrived is not sent again, even if the attempt that sent it never got Chatwoot's response (R12).
 */
async function deliver(tenant: Tenant, conversationId: number, ctx: TurnContext, channel: Channel, plan: Plan, opts: TurnOptions, justSaved: boolean): Promise<TurnOutcome> {
  const job = opts.job;
  if (!job && opts.stillOurs && !(await opts.stillOurs())) return CANCELLED;
  const arrived = (i: number) => job?.state?.receipts?.includes(`${plan.id}:${i}`) ?? false;
  for (let i = job?.state?.next ?? 0; i < plan.deliveries.length; i++) {
    if (job) {
      if (arrived(i)) continue;
      if (!(justSaved && i === 0) && !(await saveState(job, { next: i }))) return CANCELLED;
    }
    try {
      await send(tenant, conversationId, ctx, channel, plan.deliveries[i], `${plan.id}:${i}`);
    } catch (e) {
      // A proxy timeout can hide a message that did arrive: its receipt may already be here.
      if (job && (await loadState(job), arrived(i))) continue;
      throw e;
    }
  }
  // The plan answers the messages of its own version: if newer ones arrived (even while it waited for a retry),
  // the turn stays for them instead of being deleted with this one.
  await commitTurn(tenant.id, conversationId, { ...plan.commit, job: job && { ...job, version: plan.version ?? job.version } });
  if (job) forgetClaim(job);
  return { ...plan.result, burstIds: plan.commit.burstIds };
}

/**
 * Runs one turn inside the conversation lock: thinks (or takes the plan an earlier attempt saved), then delivers.
 * Throws on delivery failures so the durable turn retries; the caller hands off after the last attempt.
 */
export async function processTurn(
  tenant: Tenant, conversationId: number, ctx: TurnContext, channel: Channel, opts: TurnOptions = {},
): Promise<TurnOutcome> {
  ctx = { ...ctx };
  const job = opts.job;
  return withTenant(tenant, async () => {
    const saved = job?.state?.plan as Plan | undefined;
    if (saved) return withConversationLock(tenant.id, conversationId, () => deliver(tenant, conversationId, ctx, channel, saved, opts, false));
    return withConversationTurn(tenant.id, conversationId, async (turn) => {
      const plan = await think(tenant, conversationId, ctx, channel, turn, opts);
      if (!plan) return { action: "grouped" } as const;
      if (job) {
        plan.version = job.version;
        if (!(await saveState(job, { plan, next: 0 }))) return CANCELLED;
      }
      return deliver(tenant, conversationId, ctx, channel, plan, opts, true);
    });
  });
}

/** Turns stored attachments into text (voice notes, images) before the turn reads the burst. */
export async function resolveMedia(tenantId: string, conversationId: number, tenant?: Tenant, opts: { finalAttempt?: boolean } = {}): Promise<Map<number, string>> {
  if (tenant) return withTenant(tenant, () => resolveMedia(tenantId, conversationId, undefined, opts));
  const out = new Map<number, string>();
  for (const m of await pendingMedia(tenantId, conversationId)) {
    const { text, notes } = await messageText({ content: m.content, attachments: m.attachments }, opts);
    await setMessageText(tenantId, m.id, clean(text));
    out.set(m.id, text);
    for (const n of notes) await logEvent(tenantId, conversationId, "media", n);
  }
  return out;
}

/** What tools may read from the conversation without the model choosing it (server-bound parameters). */
export const toolContext = (conversationId: number, ctx: TurnContext) => ({
  "conversation.id": String(conversationId),
  "conversation.channel": ctx.channel ?? "",
  "contact.id": ctx.contact?.id !== undefined ? String(ctx.contact.id) : "",
  "contact.name": ctx.contact?.name ?? "",
  "contact.email": ctx.contact?.email ?? "",
  "contact.phone": ctx.contact?.phone ?? "",
});

/**
 * Last resort after every attempt failed: a person takes the conversation. It is a plan like any other, saved
 * before acting, so the turn exists until the handoff is done (R07) and a Chatwoot outage only delays it (R02).
 * What matters is the status: once the conversation is Open, people see it, so the message and the note are best
 * effort (a channel that refuses messages, like a closed WhatsApp window, must not block it).
 */
export async function giveUp(tenant: Tenant, conversationId: number, ctx: TurnContext, channel: Channel, error: unknown, job?: TurnJob): Promise<TurnOutcome> {
  const message = String((error as any)?.message ?? error).slice(0, 300);
  const prior = job?.state?.plan as Plan | undefined;
  const delivered = prior ? prior.deliveries.slice(0, job!.state?.next ?? 0).flatMap((d) => (d.kind === "message" ? [d.text] : [])) : [];
  const text = tenantHandoffText(tenant) ?? DEFAULT_HANDOFF_MESSAGE;
  const reason = "Replyline failed to answer";
  const plan: Plan = {
    id: randomUUID(), handoff: true, fallback: true, version: job?.version,
    deliveries: handoffDeliveries(tenant, {
      text, note: isModelRefusal(error)
        ? `The AI provider refused the request, so the bot cannot answer until its credit, key or model is fixed (replyline doctor). Error: ${message}`
        : `Replyline could not answer after ${config.turnMaxAttempts} attempts and handed the conversation over. Last error: ${message}`,
    }, true),
    // Every unanswered message: the person reads them all.
    commit: { botReply: [...delivered, text].join("\n\n"), session: null, event: { kind: "handoff", detail: { category: "other", reason, error: message } } },
    result: { action: "handoff", category: "other", reason, messages: prior?.commit.burstIds?.length ?? 0 },
  };
  return withTenant(tenant, () => withConversationLock(tenant.id, conversationId, async () => {
    if (job && !(await saveState(job, { plan, next: 0 }))) return CANCELLED;
    return deliver(tenant, conversationId, { ...ctx }, channel, plan, { job }, true);
  }));
}
