// HTTP API channel: any app (a website chat, a mobile app, a WhatsApp or Telegram integration of your own)
// talks to Replyline without Chatwoot. One request per customer message; the replies come back in the response.
//
//   POST /v1/tenants/<slug>/messages                       Authorization: Bearer rlk_...
//   POST /v1/tenants/<slug>/outbound                       a message the business starts (Chatwoot conversations)
//   POST /v1/tenants/<slug>/outcomes                       record a business result
//   POST /v1/tenants/<slug>/conversations/<id>/status      {"status": "bot" | "human" | "resolved"}
//
// The same flows, agent, tools, handoffs, learning and metrics run as with Chatwoot.
import { getTenant, checkApiKey, TenantNotFoundError, type Tenant } from "../core/tenants.js";
import { query } from "../core/db.js";
import { clean, logEvent, markHandled, toJson } from "../core/conversations.js";
import { saveSession } from "../core/flows.js";
import { inProgress } from "../core/jobs.js";
import { observing, queueDraft } from "../core/drafts.js";
import { processTurn, resolveMedia, type Channel } from "../core/turn.js";
import { validateSchema, type JsonSchema } from "../core/schema.js";
import { config } from "../core/config.js";
import { OutboundError, sendOutbound, type OutboundInput } from "../core/outbound.js";
import { OutcomeError, recordOutcome } from "../core/outcomes.js";
import { ChatwootClient } from "./chatwoot.js";
import { jsonRes, type HttpReq, type HttpRes } from "./http.js";
import type { SelectItem, Priority } from "./chatwoot.js";

const API_CHANNEL = "api";

type Attachment = { type: "image" | "audio" | "file" | "video" | "location"; url: string };
export type MessageInput = {
  conversation_id: string;
  message: { id?: string; text?: string; attachments?: Attachment[] };
  role?: "customer" | "agent";
  contact?: { id?: string; name?: string; email?: string; phone?: string };
  buttons?: boolean;
};
type ParsedMessage = Required<Pick<MessageInput, "conversation_id" | "role" | "buttons">> & {
  message: { id?: string; text: string; attachments: Attachment[] };
  contact?: MessageInput["contact"];
};

const MESSAGE_SCHEMA: JsonSchema = {
  type: "object", additionalProperties: false, required: ["conversation_id", "message"],
  properties: {
    conversation_id: { type: "string", minLength: 1, maxLength: 200 },
    message: {
      type: "object", additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, maxLength: 200 },
        text: { type: "string", maxLength: 10_000, default: "" },
        attachments: {
          type: "array", maxItems: 10, default: [],
          items: { type: "object", additionalProperties: false, required: ["type", "url"], properties: { type: { type: "string", enum: ["image", "audio", "file", "video", "location"] }, url: { type: "string", format: "uri" } } },
        },
      },
    },
    role: { type: "string", enum: ["customer", "agent"], default: "customer" },
    contact: { type: "object", additionalProperties: false, properties: { id: { type: "string", maxLength: 200 }, name: { type: "string", maxLength: 200 }, email: { type: "string", maxLength: 320 }, phone: { type: "string", maxLength: 50 } } },
    buttons: { type: "boolean", default: true },
  },
};

const OUTBOUND_SCHEMA: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "conversation_id"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 190 },
    conversation_id: { type: "integer", exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    text: { type: "string", minLength: 1, maxLength: 4096 },
    flow: { type: "string", minLength: 1, maxLength: 48 },
    vars: { type: "object" },
    template: {
      type: "object", additionalProperties: false, required: ["name", "language"],
      properties: { name: { type: "string", minLength: 1, maxLength: 512 }, language: { type: "string", minLength: 2, maxLength: 10 }, category: { type: "string", maxLength: 30 }, params: { type: "object" } },
    },
    contact: MESSAGE_SCHEMA.properties!.contact,
    channel: { type: "string", maxLength: 100 },
    window_hours: { type: "number", minimum: 0, maximum: 720 },
    when_human: { type: "string", enum: ["skip", "send"] },
  },
};

export type ApiReply = { text: string; options?: SelectItem[] };
export type ApiAction =
  | { type: "labels"; add: string[]; remove: string[] }
  | { type: "assign"; team_id?: number; assignee_id?: number }
  | { type: "priority"; priority: Priority }
  | { type: "attributes"; values: Record<string, unknown> };

/** A Channel that collects everything instead of sending it, so it can go back in the HTTP response. */
export class CollectingChannel implements Channel {
  replies: ApiReply[] = [];
  notes: string[] = [];
  actions: ApiAction[] = [];
  status: "bot" | "human" | "resolved" | undefined;
  async sendMessage(_: number, content: string, items?: SelectItem[]) { this.replies.push(items?.length ? { text: content, options: items } : { text: content }); }
  async sendPrivateNote(_: number, content: string) { this.notes.push(content); }
  async setStatus(_: number, s: "open" | "pending" | "resolved" | "snoozed") { this.status = s === "pending" ? "bot" : s === "resolved" ? "resolved" : "human"; }
  async updateLabels(_: number, add: string[], remove: string[]) { this.actions.push({ type: "labels", add, remove }); }
  async assign(_: number, to: { team_id?: number; assignee_id?: number }) { this.actions.push({ type: "assign", ...to }); }
  async setPriority(_: number, priority: Priority) { this.actions.push({ type: "priority", priority }); }
  async setConversationAttributes(_: number, values: Record<string, unknown>) { this.actions.push({ type: "attributes", values }); }
}

type Status = "bot" | "human" | "resolved";
type ChannelConv = { conversation_id: number; status: Status };

/** The internal (negative) id of an outside conversation, created on first use so it never collides with Chatwoot's. */
export const channelConversation = async (tenantId: string, externalId: string, channel = API_CHANNEL): Promise<ChannelConv> =>
  (await query<ChannelConv>(
    `INSERT INTO channel_conversations (tenant_id, channel, external_id) VALUES ($1,$2,$3)
     ON CONFLICT (tenant_id, channel, external_id) DO UPDATE SET updated_at=now() RETURNING conversation_id, status`,
    [tenantId, channel, externalId],
  )).rows[0];

const setConvStatus = (tenantId: string, conversationId: number, status: Status) =>
  query("UPDATE channel_conversations SET status=$3, updated_at=now() WHERE tenant_id=$1 AND conversation_id=$2", [tenantId, conversationId, status]);
const convStatus = async (tenantId: string, conversationId: number) =>
  (await query<{ status: Status }>("SELECT status FROM channel_conversations WHERE tenant_id=$1 AND conversation_id=$2", [tenantId, conversationId])).rows[0]?.status;

/** What the API answered for a message, stored so the same request sent again gets the same answer (R05). */
type StoredReply = { replies: ApiReply[]; actions: ApiAction[]; tools?: string[]; handoff?: { category: string; reason: string; note?: string } };

/** Handles one message from an outside app and returns what to show the customer. */
export async function handleApiMessage(tenant: Tenant, input: MessageInput) {
  const parsed = validateSchema<ParsedMessage>(MESSAGE_SCHEMA, input);
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path}: ${i.message}`).join("; "));
  const req = parsed.data, text = clean(req.message.text.trim());
  const base = { conversation_id: req.conversation_id, status: "bot" as Status, replies: [] as ApiReply[], actions: [] as ApiAction[] };

  const observe = observing(tenant);
  if (req.role === "agent") {
    const takeover = tenant.settings?.human_takeover !== false && !observe;
    const { rows: [c] } = await query<ChannelConv>(
      `WITH conv AS (
         INSERT INTO channel_conversations (tenant_id, channel, external_id, status)
         VALUES ($1, $2, $3, CASE WHEN $6::bool THEN 'human' ELSE 'bot' END)
         ON CONFLICT (tenant_id, channel, external_id) DO UPDATE SET
           status = CASE WHEN $6::bool AND channel_conversations.status='bot' THEN 'human' ELSE channel_conversations.status END,
           updated_at=now() RETURNING conversation_id, status
       ), ins AS (
         INSERT INTO messages (tenant_id, conversation_id, external_id, role, content, handled)
         SELECT $1, conv.conversation_id, $4::text, 'human', $5::text, true FROM conv WHERE $5::text <> ''
         ON CONFLICT (tenant_id, conversation_id, external_id) WHERE external_id IS NOT NULL DO NOTHING
       ), h AS (
         UPDATE messages SET handled=true FROM conv WHERE messages.tenant_id=$1 AND messages.conversation_id=conv.conversation_id AND NOT messages.handled AND NOT $7::bool
       )
       SELECT conversation_id, status FROM conv`,
      [tenant.id, API_CHANNEL, req.conversation_id, req.message.id ?? null, text, takeover, observe],
    );
    return { ...base, status: c.status, result: "stored" };
  }

  const attachments = req.message.attachments.map((a) => ({ file_type: a.type, data_url: a.url }));
  if (!text && !attachments.length) return { ...base, status: (await channelConversation(tenant.id, req.conversation_id)).status, result: "ignored" };

  // Upsert the conversation (a resolved conversation that gets a new message becomes the bot's again)
  // and store the customer message atomically; duplicate external_ids return the prior handled flag.
  const { rows: [row] } = await query<{ conversation_id: number; status: Status; id: string | null; prev_handled: boolean | null; prev_reply: StoredReply | null }>(
    `WITH conv AS (
       INSERT INTO channel_conversations (tenant_id, channel, external_id) VALUES ($1,$2,$3)
       ON CONFLICT (tenant_id, channel, external_id) DO UPDATE SET
         status = CASE WHEN channel_conversations.status='resolved' THEN 'bot' ELSE channel_conversations.status END,
         updated_at=now() RETURNING conversation_id, status
     ), ins AS (
       INSERT INTO messages (tenant_id, conversation_id, external_id, role, content, handled, attachments)
       SELECT $1, conv.conversation_id, $4, 'customer', $5, conv.status <> 'bot' AND NOT $7::bool, $6 FROM conv
       ON CONFLICT (tenant_id, conversation_id, external_id) WHERE external_id IS NOT NULL DO NOTHING RETURNING id
     )
     SELECT conv.conversation_id, conv.status, (SELECT id FROM ins) AS id, prev.handled AS prev_handled, prev.reply AS prev_reply
     FROM conv LEFT JOIN messages prev ON prev.tenant_id=$1 AND prev.conversation_id=conv.conversation_id AND prev.external_id=$4
       AND NOT EXISTS (SELECT 1 FROM ins)`,
    [tenant.id, API_CHANNEL, req.conversation_id, req.message.id ?? null, text, attachments.length ? JSON.stringify(attachments) : null, observe],
  );
  const id = row.conversation_id, repeated = !row.id;
  base.status = row.status;
  if (observe) {
    // The draft is written in the background. The app gets no reply to show.
    if (!repeated) await queueDraft(tenant, id, { channel: API_CHANNEL, contact: { name: req.contact?.name, email: req.contact?.email, phone: req.contact?.phone } });
    return { ...base, result: repeated ? "duplicate" : "observed" };
  }
  // Already answered: the app did not get the response (a timeout, a deploy), so it gets the same answer again.
  if (repeated && (row.prev_handled ?? true)) return { ...base, ...(row.prev_reply ?? {}), result: "duplicate" };
  if (base.status !== "bot") return { ...base, result: "stored" };

  const channel = new CollectingChannel();
  if (attachments.length || repeated) await resolveMedia(tenant.id, id, tenant);
  const result = await processTurn(tenant, id, { channel: API_CHANNEL, buttons: req.buttons, contact: { name: req.contact?.name, email: req.contact?.email, phone: req.contact?.phone } }, channel, {
    // An agent who took over while the model was thinking stops the answer (R18).
    stillOurs: async () => (await convStatus(tenant.id, id)) === "bot",
  });
  if (result.action === "cancelled") base.status = (await convStatus(tenant.id, id)) ?? base.status;
  if (channel.status && channel.status !== base.status) { await setConvStatus(tenant.id, id, channel.status); base.status = channel.status; }
  const reply: StoredReply = {
    replies: channel.replies, actions: channel.actions, tools: result.tools ?? [],
    ...(result.action === "handoff" ? { handoff: { category: result.category, reason: result.reason, note: channel.notes.at(-1) } } : {}),
  };
  if (result.burstIds?.length) {
    await query("UPDATE messages SET reply=$3 WHERE tenant_id=$1 AND id = ANY($2::bigint[])", [tenant.id, result.burstIds, toJson(reply)]);
  }
  return { ...base, ...reply, result: result.action };
}

/** Changes who handles an outside conversation. "resolved" also proposes FAQs and closes any flow. */
export async function setApiConversationStatus(tenant: Tenant, externalId: string, status: Status) {
  const conv = await channelConversation(tenant.id, externalId);
  await setConvStatus(tenant.id, conv.conversation_id, status);
  if (status !== "bot" && !observing(tenant)) await markHandled(tenant.id, conv.conversation_id);
  let faqs = 0;
  if (status === "resolved") {
    await saveSession(tenant.id, conv.conversation_id, null);
    await logEvent(tenant.id, conv.conversation_id, "resolved");
    if (config.learnOnResolve) faqs = (await (await import("../core/learning.js")).learnOnce(tenant, conv.conversation_id))?.length ?? 0;
  }
  return { conversation_id: externalId, status, faqs };
}

const bearer = (h?: string) => (h?.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : undefined);

export async function handleApiRoute(req: HttpReq): Promise<HttpRes> {
  if (req.method !== "POST") return jsonRes({ error: { code: "not_found", message: "Not found." } }, 404);
  const mMsg = req.path.match(/^\/v1\/tenants\/([^/]+)\/messages$/);
  const mStat = mMsg ? null : req.path.match(/^\/v1\/tenants\/([^/]+)\/conversations\/([^/]+)\/status$/);
  const mOut = req.path.match(/^\/v1\/tenants\/([^/]+)\/outbound$/);
  const mOutcome = req.path.match(/^\/v1\/tenants\/([^/]+)\/outcomes$/);
  const slug = decodeURIComponent((mMsg ?? mStat ?? mOut ?? mOutcome)?.[1] ?? "");
  if (!slug) return jsonRes({ error: { code: "not_found", message: "Not found." } }, 404);

  let tenant: Tenant;
  try { tenant = await getTenant(slug); } catch (e) {
    if (e instanceof TenantNotFoundError) return jsonRes({ error: { code: "unknown_tenant", message: "Unknown tenant." } }, 404);
    console.error(e);
    return jsonRes({ error: { code: "server_error", message: "Server error, retry later." } }, 500);
  }
  if (!checkApiKey(tenant, bearer(req.header("authorization")))) {
    return jsonRes({ error: { code: "unauthorized", message: "Missing or wrong API key (Authorization: Bearer rlk_...)." } }, 401);
  }

  // Read body outside JSON.parse's catch so BodyTooLargeError propagates as HTTP 413.
  const raw = await req.text(mOutcome ? 4096 : undefined);
  let body: any = null;
  try { body = JSON.parse(raw); } catch {}

  if (mOutcome) {
    try {
      return jsonRes(await inProgress(recordOutcome(tenant.id, body)));
    } catch (e) {
      if (e instanceof OutcomeError) {
        const code = e.status === 409 ? "id_conflict" : e.status === 404 ? "not_found" : "invalid_request";
        return jsonRes({ error: { code, message: e.message } }, e.status);
      }
      return jsonRes({ error: { code: "temporarily_unavailable", message: "Retry with the same event ID.", retry: true } }, 503);
    }
  }

  if (mOut) {
    const parsed = validateSchema<OutboundInput>(OUTBOUND_SCHEMA, body);
    if (!parsed.success) return jsonRes({ error: { code: "invalid_request", message: "Invalid request.", issues: parsed.error.issues } }, 400);
    if (Boolean(parsed.data.text) === Boolean(parsed.data.flow)) return jsonRes({ error: { code: "invalid_request", message: "Send either text or flow." } }, 400);
    const { contact, ...rest } = parsed.data;
    try {
      return jsonRes(await inProgress(sendOutbound(tenant, { ...rest, contact: contact && { name: contact.name, email: contact.email, phone: contact.phone } }, new ChatwootClient(tenant))));
    } catch (e: any) {
      if (e instanceof OutboundError) return jsonRes({ error: { code: "invalid_request", message: e.message } }, 422);
      console.error(`[${tenant.slug}] outbound`, e);
      return jsonRes({ error: { code: "temporarily_unavailable", message: "Could not send now; try the same id again.", retry: true } }, 503);
    }
  }

  if (mMsg) {
    const parsed = validateSchema<ParsedMessage>(MESSAGE_SCHEMA, body);
    if (!parsed.success) return jsonRes({ error: { code: "invalid_request", message: "Invalid request.", issues: parsed.error.issues } }, 400);
    // Tracked, so a shutdown lets the request get its answer (R37).
    try { return jsonRes(await inProgress(handleApiMessage(tenant, parsed.data))); } catch (e) {
      // The message is stored and still unanswered: sending it again with the same id answers it.
      console.error(`[${tenant.slug}] api`, e);
      return jsonRes({ error: { code: "temporarily_unavailable", message: "Could not answer now; send the same message again.", retry: true } }, 503);
    }
  }

  const status = body?.status as Status;
  if (!["bot", "human", "resolved"].includes(status)) return jsonRes({ error: { code: "invalid_request", message: 'status must be "bot", "human" or "resolved".' } }, 400);
  return jsonRes(await setApiConversationStatus(tenant, decodeURIComponent(mStat![2]), status));
}
