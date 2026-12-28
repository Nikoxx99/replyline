// Messages the business starts: a reminder, a notice, or a flow that asks something ("Can you make it tomorrow?").
// They respect what is going on in the conversation: they wait while the customer is chatting, stay out while a
// person handles it, and need an approved template once the channel stops taking free text (WhatsApp, 24 hours).
import { query } from "./db.js";
import { clean, logEvent, withConversationTurn } from "./conversations.js";
import { channelHasButtons, saveSession, stepFlow, type FlowEffect } from "./flows.js";
import { applyEffects, toolContext, toolRunner, type Channel, type MessageTemplate } from "./turn.js";
import { toolFromRow } from "./tools.js";
import { withTenant } from "./budget.js";
import type { TurnContext } from "./jobs.js";
import type { Tenant } from "./tenants.js";

export type OutboundInput = {
  /** The caller's id for this message: the same id is never sent twice to a conversation. */
  id: string;
  conversation_id: number;
  text?: string;
  /** Starts this flow instead of sending `text`; the customer's reply continues it. */
  flow?: string;
  vars?: Record<string, unknown>;
  /** Sent instead when the channel no longer takes free text. */
  template?: MessageTemplate;
  contact?: TurnContext["contact"];
  channel?: string;
  /** Hours the channel takes free text after the customer's last message. */
  window_hours?: number;
  /** "send" also writes while a person has the conversation. */
  when_human?: "skip" | "send";
};
export type OutboundResult =
  | { result: "sent"; template?: boolean }
  | { result: "duplicate" }
  | { result: "skipped"; why: "customer_writing" | "human_handling" | "window_closed" };

export class OutboundError extends Error {}

/** A customer who wrote this recently is in the middle of something. */
const QUIET_SECONDS = 120;
/** And one halfway through a flow gets longer: the message would replace the question they are answering. */
const FLOW_QUIET_SECONDS = 600;

export async function sendOutbound(tenant: Tenant, input: OutboundInput, channel: Channel): Promise<OutboundResult> {
  if (tenant.settings?.observe === true) throw new OutboundError("this tenant only observes: Replyline sends nothing");
  const id = input.conversation_id, key = `out:${input.id}`;
  return withTenant(tenant, () => withConversationTurn(tenant.id, id, async (turn): Promise<OutboundResult> => {
    const { rows: [s] } = await query<{ known: boolean; sent: boolean; idle: number | null; human: boolean; busy: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM messages WHERE tenant_id=$1 AND conversation_id=$2) AS known,
         EXISTS (SELECT 1 FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND external_id=$3) AS sent,
         (SELECT extract(epoch FROM now() - max(created_at))::float8 FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='customer') AS idle,
         EXISTS (SELECT 1 FROM conversation_state WHERE tenant_id=$1 AND conversation_id=$2 AND human_since IS NOT NULL) AS human,
         EXISTS (SELECT 1 FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2) AS busy`,
      [tenant.id, id, key],
    );
    // Only conversations a customer started: an id typed by mistake must not reach a stranger.
    if (!s.known) throw new OutboundError(`conversation ${id} is unknown to this tenant`);
    if (s.sent) return { result: "duplicate" };
    const quiet = turn.session?.mode === "flow" ? FLOW_QUIET_SECONDS : QUIET_SECONDS;
    if (s.busy || turn.burst.length || (s.idle !== null && s.idle < quiet)) return { result: "skipped", why: "customer_writing" };

    const now = await channel.state?.(id);
    const human = now?.status ? now.status === "open" || now.status === "snoozed" : s.human;
    if (human && input.when_human !== "send") return { result: "skipped", why: "human_handling" };
    const open = now?.can_reply ?? (s.idle !== null && s.idle < (input.window_hours ?? 24) * 3600);
    if (!open && !(input.template && channel.sendTemplate)) return { result: "skipped", why: "window_closed" };

    const ctx: TurnContext = { channel: input.channel, contact: input.contact };
    const flow = input.flow ? turn.flows.find((f) => f.id === input.flow) : undefined;
    if (input.flow && !flow) throw new OutboundError(`there is no active flow "${input.flow}"`);
    const run = toolRunner(undefined, toolContext(id, ctx));
    // A person's conversation keeps no flow: whatever the customer answers is for that person.
    const step = flow && await stepFlow(
      flow, null, "", { conversation: { id, channel: input.channel }, contact: input.contact ?? {} },
      {
        buttons: channelHasButtons(input.channel),
        runTool: async (name, args) => {
          const hit = turn.rawTools.find((t) => t.name === name);
          return hit ? run(toolFromRow(hit), args) : `Error: the tool "${name}" does not exist or is turned off.`;
        },
      }, input.vars);
    if (step && (step.next.kind === "handoff" || !step.outputs.length)) throw new OutboundError(`flow "${input.flow}" must start with a message or a question`);
    const outputs = step?.outputs ?? [{ text: input.text! }];
    const content = clean(outputs.map((o) => o.text).join("\n\n"));

    // Stored first: a crash after sending must not send the reminder again.
    await query("INSERT INTO messages (tenant_id, conversation_id, external_id, role, content, handled) VALUES ($1,$2,$3,'bot',$4,true)", [tenant.id, id, key, content]);
    let delivered = 0;
    try {
      // The answer to a message in a resolved conversation would open another one, without the flow.
      if (now?.status === "resolved") await channel.setStatus(id, "pending");
      if (open) for (const o of outputs) { await channel.sendMessage(id, o.text, o.items); delivered++; }
      else await channel.sendTemplate!(id, content, input.template!);
    } catch (e) {
      if (!delivered) await query("DELETE FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND external_id=$3", [tenant.id, id, key]);
      throw e;
    }
    if (step) {
      await applyEffects(tenant, channel, id, ctx, step.effects as FlowEffect[]);
      if (!human) await saveSession(tenant.id, id, step.session);
    }
    await logEvent(tenant.id, id, "outbound", { id: input.id, ...(flow ? { flow: flow.id } : {}), ...(open ? {} : { template: input.template!.name }) });
    return { result: "sent", ...(open ? {} : { template: true }) };
  }));
}
