// One turn of a conversation: the customer wrote (maybe several messages); decide who answers and deliver it.
// Order: a flow keyword, an active flow, the tenant's entry flow, and otherwise the AI agent.
// Everything goes out through a Channel, so Chatwoot is one implementation and tests or the CLI are others.
import { answer, classifyOption, DEFAULT_HANDOFF_MESSAGE } from "./agent.js";
import { saveMessage, logEvent, markHandled, withConversationTurn, pendingMedia, setMessageText } from "./conversations.js";
import { messageText } from "./media.js";
import { redact } from "./learning.js";
import { getTool, runTool } from "./tools.js";
import { query } from "./db.js";
import { config } from "./config.js";
import {
  channelHasButtons, describeVars, getSession, isKeyword, listFlows, saveSession, stepFlow,
  type Flow, type FlowContext, type FlowEffect, type FlowOutput, type Session,
} from "./flows.js";
import type { Tenant } from "./tenants.js";
import { BudgetExceededError, withTenant } from "./budget.js";
import type { TurnContext } from "./jobs.js";
import type { SelectItem, Priority } from "../channels/chatwoot.js";

export interface Channel {
  sendMessage(conversationId: number, content: string, items?: SelectItem[]): Promise<unknown>;
  sendPrivateNote(conversationId: number, content: string): Promise<unknown>;
  setStatus(conversationId: number, status: "open" | "pending" | "resolved" | "snoozed"): Promise<unknown>;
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

/** Tenant-wide routing for every handoff (agent or flow): team, labels and priority in Chatwoot. */
export type HandoffRouting = { team_id?: number; labels?: string[]; priority?: Priority };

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

const flowContext = (conversationId: number, ctx: TurnContext): FlowContext => ({
  conversation: { id: conversationId, channel: ctx.channel, inbox_id: ctx.inbox_id },
  contact: ctx.contact ?? {},
});

/**
 * Applies Chatwoot changes on top of the labels and attributes the webhook carried.
 * They are best effort: a wrong team id or an old Chatwoot must not stop the customer's reply.
 */
async function applyEffects(tenant: Tenant, channel: Channel, conversationId: number, ctx: TurnContext, effects: FlowEffect[]) {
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

async function send(channel: Channel, conversationId: number, outputs: FlowOutput[]) {
  for (const o of outputs) await channel.sendMessage(conversationId, o.text, o.items);
}

/**
 * Hands the conversation to a person. The status goes first: if it fails nothing was promised yet and
 * the turn retries. Then the customer's message; the note and the routing are best effort.
 */
async function handOff(tenant: Tenant, channel: Channel, conversationId: number, ctx: TurnContext, h: {
  text: string; note: string; routing?: HandoffRouting;
}) {
  const own = Object.fromEntries(Object.entries(h.routing ?? {}).filter(([, v]) => v !== undefined && v !== null));
  const r: HandoffRouting = { ...handoffRouting(tenant), ...own };
  await channel.setStatus(conversationId, "open");
  await channel.sendMessage(conversationId, h.text);
  const effects: FlowEffect[] = [];
  if (r.labels?.length) effects.push({ type: "labels", add: r.labels, remove: [] });
  if (r.team_id) effects.push({ type: "assign", team_id: r.team_id });
  if (r.priority) effects.push({ type: "priority", priority: r.priority });
  await applyEffects(tenant, channel, conversationId, ctx, effects);
  await channel.sendPrivateNote(conversationId, h.note).catch((e) =>
    logEvent(tenant.id, conversationId, "error", { action: "note", message: String(e?.message ?? e).slice(0, 500) }));
}

const tenantHandoffText = (tenant: Tenant) => tenant.settings?.handoff_message as string | undefined;

/** Picks the flow that owns this turn, if any. */
async function routeFlow(tenant: Tenant, conversationId: number, lastMessage: string) {
  const flows = (await listFlows(tenant.id, true)).map((f) => f.definition as Flow);
  if (!flows.length) return { flow: undefined, session: null as Session | null };
  let session = await getSession(tenant.id, conversationId);
  if (session?.updated_at && Date.now() - new Date(session.updated_at).getTime() > config.flowTimeoutMinutes * 60_000) session = null;
  const byKeyword = flows.find((f) => isKeyword(f, lastMessage));
  if (byKeyword) return { flow: byKeyword, session: null };
  if (session) {
    const flow = flows.find((f) => f.id === session!.flow_id);
    if (flow) return { flow, session };
    session = null;
  }
  const entry = tenant.settings?.entry_flow as string | undefined;
  return { flow: entry ? flows.find((f) => f.id === entry) : undefined, session: null };
}

async function recentBotTurns(tenantId: string, conversationId: number): Promise<number> {
  const { rows } = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM agent_events
     WHERE tenant_id=$1 AND conversation_id=$2 AND kind='answered' AND created_at > now() - interval '10 minutes'`,
    [tenantId, conversationId],
  );
  return rows[0].n;
}

export type TurnOptions = {
  /** Checked right before anything is sent: false when a person took the conversation meanwhile. */
  stillOurs?: () => Promise<boolean>;
};

/**
 * Runs one turn. Inside the conversation lock it gathers the unanswered messages (the burst), lets the
 * flow or the agent answer, delivers it and marks the burst handled. Throws on delivery failures so the
 * durable turn retries; the caller hands off after the last attempt.
 */
export async function processTurn(
  tenant: Tenant, conversationId: number, ctx: TurnContext, channel: Channel, opts: TurnOptions = {},
): Promise<TurnResult> {
  ctx = { ...ctx };
  return withTenant(tenant, () => withConversationTurn(tenant.id, conversationId, async ({ burst, history }) => {
    if (burst.length === 0) return { action: "grouped" } as const;
    const question = burst.map((b) => b.content).join("\n");
    const lastMessage = burst.at(-1)!.content;
    const sent: string[] = [];
    const finish = async () => {
      if (sent.length) await saveMessage(tenant.id, { conversationId, role: "bot", content: sent.join("\n\n") });
      await markHandled(tenant.id, conversationId, burst.map((b) => b.id));
    };
    const base = { question: redact(question).slice(0, 500), messages: burst.length };
    const cancelled = async (why: string) => {
      await markHandled(tenant.id, conversationId, burst.map((b) => b.id));
      return { action: "cancelled", why } as const;
    };

    // A conversation that keeps bouncing between bots goes to a person instead of burning tokens.
    if ((await recentBotTurns(tenant.id, conversationId)) >= maxBotTurns(tenant)) {
      if (opts.stillOurs && !(await opts.stillOurs())) return cancelled("a person took the conversation");
      const reason = `more than ${maxBotTurns(tenant)} bot replies in 10 minutes (an automated sender?)`;
      await handOff(tenant, channel, conversationId, ctx, {
        text: tenantHandoffText(tenant) ?? DEFAULT_HANDOFF_MESSAGE, note: `Replyline stepped aside: ${reason}.`,
      });
      await saveSession(tenant.id, conversationId, null);
      await finish();
      await logEvent(tenant.id, conversationId, "handoff", { ...base, category: "other", reason });
      return { action: "handoff", reason, category: "other", messages: burst.length } as const;
    }

    void channel.typing?.(conversationId, true);

    // ---- flows ----
    const { flow, session } = await routeFlow(tenant, conversationId, lastMessage);
    let agentQuestion = question;
    let agentInstructions: string | undefined;
    if (flow && (!session || session.mode === "flow")) {
      const step = await stepFlow(flow, session, lastMessage, flowContext(conversationId, ctx), {
        buttons: ctx.buttons ?? channelHasButtons(ctx.channel),
        runTool: async (name, args) => runTool(await getTool(tenant.id, name), args, toolContext(conversationId, ctx)),
        // Out of budget, a free-text reply is treated as no match: the menu asks again.
        classify: (reply, options) => classifyOption(reply, options).catch((e) => {
          if (e instanceof BudgetExceededError) return null;
          throw e;
        }),
      });
      if (opts.stillOurs && !(await opts.stillOurs())) return cancelled("a person took the conversation");
      const detail = { ...base, flow: flow.id, nodes: step.trace };

      if (step.next.kind === "handoff") {
        const text = step.next.text ?? tenantHandoffText(tenant) ?? DEFAULT_HANDOFF_MESSAGE;
        const node = flow.nodes[step.trace.at(-1)!];
        const routing = node?.type === "handoff" ? { team_id: node.team_id, labels: node.labels, priority: node.priority } : undefined;
        await send(channel, conversationId, step.outputs);
        sent.push(...step.outputs.map((o) => o.text));
        await applyEffects(tenant, channel, conversationId, ctx, step.effects);
        await handOff(tenant, channel, conversationId, ctx, { text, note: `Replyline: ${step.next.note}`, routing });
        sent.push(text);
        await saveSession(tenant.id, conversationId, null);
        await finish();
        await logEvent(tenant.id, conversationId, "handoff", { ...detail, reason: step.next.reason, category: step.next.category });
        return { action: "handoff", reason: step.next.reason, category: step.next.category, messages: burst.length, flow: flow.id } as const;
      }

      await send(channel, conversationId, step.outputs);
      sent.push(...step.outputs.map((o) => o.text));
      await applyEffects(tenant, channel, conversationId, ctx, step.effects);
      await saveSession(tenant.id, conversationId, step.session);
      if (step.next.kind !== "agent" || !step.next.question) {
        // The flow answered (or an agent node took over and waits for the customer's question).
        await finish();
        await logEvent(tenant.id, conversationId, "answered", detail);
        return { action: "answered", messages: burst.length, flow: flow.id } as const;
      }
      // A free-text question beside a menu: the AI agent answers it and the menu stays.
      agentQuestion = step.next.question;
      agentInstructions = step.session?.vars?._instructions as string | undefined;
    } else if (session?.mode === "agent") {
      agentInstructions = session.vars?._instructions as string | undefined;
    }

    // ---- AI agent ----
    let reply: Awaited<ReturnType<typeof answer>>;
    try {
      reply = await answer(tenant, history, agentQuestion, { instructions: agentInstructions, tool: toolContext(conversationId, ctx) });
    } catch (e) {
      if (!(e instanceof BudgetExceededError)) throw e;
      // The month's AI budget is used up: people answer, menus keep working, nothing else is spent.
      if (opts.stillOurs && !(await opts.stillOurs())) return cancelled("a person took the conversation");
      const reason = `monthly AI budget used up (${e.reason})`;
      await handOff(tenant, channel, conversationId, ctx, {
        text: tenantHandoffText(tenant) ?? DEFAULT_HANDOFF_MESSAGE,
        note: `Replyline: the AI agent is paused because the ${reason}. Menu flows keep answering. Raise it with: replyline budget ${tenant.slug} --monthly-usd <amount>`,
      });
      sent.push(tenantHandoffText(tenant) ?? DEFAULT_HANDOFF_MESSAGE);
      if (session) await saveSession(tenant.id, conversationId, null);
      await finish();
      await logEvent(tenant.id, conversationId, "handoff", { ...base, category: "budget", reason });
      return { action: "handoff", reason, category: "budget", messages: burst.length } as const;
    }
    if (opts.stillOurs && !(await opts.stillOurs())) return cancelled("a person took the conversation");
    const agentBase = {
      ...base, ...(flow ? { flow: flow.id } : {}),
      sources: reply.sources.map((s) => s.document_id), tools: reply.tools.map((t) => t.name),
    };
    if (reply.kind === "handoff") {
      const captured = session?.vars ? describeVars(session.vars) : "";
      const note = `Replyline handed this conversation to a human (${reply.category}). Reason: ${reply.reason}${captured ? `\n${captured}` : ""}`;
      await handOff(tenant, channel, conversationId, ctx, { text: reply.text, note });
      sent.push(reply.text);
      if (session) await saveSession(tenant.id, conversationId, null);
      await finish();
      await logEvent(tenant.id, conversationId, "handoff", { ...agentBase, reason: reply.reason, category: reply.category });
      return { action: "handoff", reason: reply.reason, category: reply.category, messages: burst.length } as const;
    }
    await channel.sendMessage(conversationId, reply.text);
    sent.push(reply.text);
    await finish();
    await logEvent(tenant.id, conversationId, "answered", agentBase);
    return { action: "answered", messages: burst.length } as const;
  }));
}

/** Turns stored attachments into text (voice notes, images) before the turn reads the burst. */
export async function resolveMedia(tenantId: string, conversationId: number, tenant?: Tenant): Promise<void> {
  if (tenant) return withTenant(tenant, () => resolveMedia(tenantId, conversationId));
  for (const m of await pendingMedia(tenantId, conversationId)) {
    const { text, notes } = await messageText({ content: m.content, attachments: m.attachments });
    await setMessageText(tenantId, m.id, text);
    for (const n of notes) await logEvent(tenantId, conversationId, "media", n);
  }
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

/** Last resort after every attempt failed: the customer is never left without an answer. */
export async function giveUp(tenant: Tenant, conversationId: number, ctx: TurnContext, channel: Channel, error: unknown) {
  const message = String((error as any)?.message ?? error).slice(0, 300);
  try {
    await handOff(tenant, channel, conversationId, ctx, {
      text: tenantHandoffText(tenant) ?? DEFAULT_HANDOFF_MESSAGE,
      note: `Replyline could not answer after ${config.turnMaxAttempts} attempts and handed the conversation over. Last error: ${message}`,
    });
    await logEvent(tenant.id, conversationId, "handoff", { category: "other", reason: "Replyline failed to answer", error: message });
  } catch (e: any) {
    // Chatwoot itself is unreachable. Its own fallback moves failed bot conversations to Open.
    await logEvent(tenant.id, conversationId, "error", { message: `gave up: ${message}; handoff failed: ${e?.message ?? e}` }).catch(() => {});
  } finally {
    await saveSession(tenant.id, conversationId, null).catch(() => {});
    await markHandled(tenant.id, conversationId).catch(() => {});
  }
}
