// HTTP API channel: any app (a website chat, a mobile app, a WhatsApp or Telegram integration of your own)
// talks to Replyline without Chatwoot. One request per customer message; the replies come back in the response.
//
//   POST /v1/tenants/<slug>/messages                       Authorization: Bearer rlk_...
//   POST /v1/tenants/<slug>/conversations/<id>/status      {"status": "bot" | "human" | "resolved"}
//
// The same flows, agent, tools, handoffs, learning and metrics run as with Chatwoot.
import { Hono } from "hono";
import { z } from "zod";
import { getTenant, checkApiKey, TenantNotFoundError, type Tenant } from "../core/tenants.js";
import { query } from "../core/db.js";
import { logEvent, markHandled } from "../core/conversations.js";
import { learnFromConversation } from "../core/learning.js";
import { saveSession } from "../core/flows.js";
import { processTurn, resolveMedia, type Channel } from "../core/turn.js";
import { config } from "../core/config.js";
import type { SelectItem, Priority } from "./chatwoot.js";

const API_CHANNEL = "api";

export const MessageRequest = z.object({
  conversation_id: z.string().min(1).max(200).describe("your id for the conversation (a user id, a phone number...)"),
  message: z.object({
    id: z.string().min(1).max(200).optional().describe("your id for the message; a repeated id is not answered twice"),
    text: z.string().max(10_000).default(""),
    attachments: z.array(z.object({
      type: z.enum(["image", "audio", "file", "video", "location"]),
      url: z.string().url(),
    }).strict()).max(10).default([]),
  }).strict(),
  role: z.enum(["customer", "agent"]).default("customer").describe("agent: a person from the business replied in your app"),
  contact: z.object({
    id: z.string().max(200).optional(),
    name: z.string().max(200).optional(),
    email: z.string().max(320).optional(),
    phone: z.string().max(50).optional(),
  }).strict().optional(),
  buttons: z.boolean().default(true).describe("whether your app can show menu options as buttons"),
}).strict();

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

  async sendMessage(_: number, content: string, items?: SelectItem[]) {
    this.replies.push(items?.length ? { text: content, options: items } : { text: content });
  }
  async sendPrivateNote(_: number, content: string) {
    this.notes.push(content);
  }
  async setStatus(_: number, status: "open" | "pending" | "resolved" | "snoozed") {
    this.status = status === "pending" ? "bot" : status === "resolved" ? "resolved" : "human";
  }
  async updateLabels(_: number, add: string[], remove: string[]) {
    this.actions.push({ type: "labels", add, remove });
  }
  async assign(_: number, to: { team_id?: number; assignee_id?: number }) {
    this.actions.push({ type: "assign", ...to });
  }
  async setPriority(_: number, priority: Priority) {
    this.actions.push({ type: "priority", priority });
  }
  async setConversationAttributes(_: number, values: Record<string, unknown>) {
    this.actions.push({ type: "attributes", values });
  }
}

type ChannelConversation = { conversation_id: number; status: "bot" | "human" | "resolved" };

/** The internal (negative) id of an outside conversation, created on first use. */
export async function channelConversation(tenantId: string, externalId: string, channel = API_CHANNEL): Promise<ChannelConversation> {
  const { rows } = await query<ChannelConversation>(
    `INSERT INTO channel_conversations (tenant_id, channel, external_id) VALUES ($1,$2,$3)
     ON CONFLICT (tenant_id, channel, external_id) DO UPDATE SET updated_at = now()
     RETURNING conversation_id, status`,
    [tenantId, channel, externalId],
  );
  return rows[0];
}

async function setConversationStatus(tenantId: string, conversationId: number, status: "bot" | "human" | "resolved") {
  await query("UPDATE channel_conversations SET status=$3, updated_at=now() WHERE tenant_id=$1 AND conversation_id=$2",
    [tenantId, conversationId, status]);
}

/** Stores a message; returns its id and whether it was already there (and answered). */
async function storeMessage(tenantId: string, conversationId: number, m: {
  externalId?: string; role: "customer" | "human"; content: string; handled: boolean; attachments: unknown[];
}): Promise<{ id: number | null; repeated: boolean; answered: boolean }> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO messages (tenant_id, conversation_id, external_id, role, content, handled, attachments)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tenant_id, conversation_id, external_id) WHERE external_id IS NOT NULL DO NOTHING RETURNING id`,
    [tenantId, conversationId, m.externalId ?? null, m.role, m.content, m.handled, m.attachments.length ? JSON.stringify(m.attachments) : null],
  );
  if (rows[0]) return { id: Number(rows[0].id), repeated: false, answered: false };
  const prev = await query<{ id: string; handled: boolean }>(
    "SELECT id, handled FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND external_id=$3", [tenantId, conversationId, m.externalId],
  );
  return { id: prev.rows[0] ? Number(prev.rows[0].id) : null, repeated: true, answered: prev.rows[0]?.handled ?? true };
}

/** Handles one message from an outside app and returns what to show the customer. */
export async function handleApiMessage(tenant: Tenant, input: z.input<typeof MessageRequest>) {
  const req = MessageRequest.parse(input);
  const conv = await channelConversation(tenant.id, req.conversation_id);
  const id = conv.conversation_id;
  const base = { conversation_id: req.conversation_id, status: conv.status, replies: [] as ApiReply[], actions: [] as ApiAction[] };

  if (req.role === "agent") {
    const text = req.message.text.trim();
    if (text) await storeMessage(tenant.id, id, { externalId: req.message.id, role: "human", content: text, handled: true, attachments: [] });
    await markHandled(tenant.id, id);
    if (tenant.settings?.human_takeover !== false && conv.status === "bot") {
      await setConversationStatus(tenant.id, id, "human");
      base.status = "human";
    }
    return { ...base, result: "stored" };
  }

  const attachments = req.message.attachments.map((a) => ({ file_type: a.type, data_url: a.url }));
  const text = req.message.text.trim();
  if (!text && !attachments.length) return { ...base, result: "ignored" };
  // A resolved conversation that gets a new message is the bot's again.
  if (conv.status === "resolved") {
    await setConversationStatus(tenant.id, id, "bot");
    base.status = "bot";
  }
  const botActive = base.status === "bot";
  const stored = await storeMessage(tenant.id, id, {
    externalId: req.message.id, role: "customer", content: text, handled: !botActive, attachments,
  });
  if (stored.repeated && stored.answered) return { ...base, result: "duplicate" };
  if (!botActive) return { ...base, result: "stored" };

  const channel = new CollectingChannel();
  await resolveMedia(tenant.id, id);
  const result = await processTurn(tenant, id, {
    channel: API_CHANNEL,
    buttons: req.buttons,
    contact: { name: req.contact?.name, email: req.contact?.email, phone: req.contact?.phone },
  }, channel);
  if (channel.status && channel.status !== base.status) {
    await setConversationStatus(tenant.id, id, channel.status);
    base.status = channel.status;
  }
  return {
    ...base,
    replies: channel.replies,
    actions: channel.actions,
    ...(result.action === "handoff" ? { handoff: { category: result.category, reason: result.reason, note: channel.notes.at(-1) } } : {}),
    result: result.action,
  };
}

/** Changes who handles an outside conversation. "resolved" also proposes FAQs and closes any flow. */
export async function setApiConversationStatus(tenant: Tenant, externalId: string, status: "bot" | "human" | "resolved") {
  const conv = await channelConversation(tenant.id, externalId);
  await setConversationStatus(tenant.id, conv.conversation_id, status);
  if (status !== "bot") await markHandled(tenant.id, conv.conversation_id);
  let faqs = 0;
  if (status === "resolved") {
    await saveSession(tenant.id, conv.conversation_id, null);
    await logEvent(tenant.id, conv.conversation_id, "resolved");
    if (config.learnOnResolve) faqs = (await learnFromConversation(tenant.id, conv.conversation_id)).length;
  }
  return { conversation_id: externalId, status, faqs };
}

const bearer = (h?: string) => (h?.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : undefined);

export function createApiChannel() {
  const api = new Hono<{ Variables: { tenant: Tenant } }>();

  api.use("/tenants/:slug/*", async (c, next) => {
    let tenant: Tenant;
    try {
      tenant = await getTenant(c.req.param("slug")!);
    } catch (e) {
      if (e instanceof TenantNotFoundError) return c.json({ error: { code: "unknown_tenant", message: "Unknown tenant." } }, 404);
      console.error(e);
      return c.json({ error: { code: "server_error", message: "Server error, retry later." } }, 500);
    }
    if (!checkApiKey(tenant, bearer(c.req.header("authorization")))) {
      return c.json({ error: { code: "unauthorized", message: "Missing or wrong API key (Authorization: Bearer rlk_...)." } }, 401);
    }
    c.set("tenant", tenant);
    await next();
  });

  api.post("/tenants/:slug/messages", async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = MessageRequest.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: "invalid_request", message: "Invalid request.", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } }, 400);
    }
    try {
      return c.json(await handleApiMessage(c.get("tenant"), parsed.data));
    } catch (e: any) {
      // The message is stored and still unanswered: sending it again with the same id answers it.
      console.error(`[${c.get("tenant").slug}] api`, e);
      return c.json({ error: { code: "temporarily_unavailable", message: "Could not answer now; send the same message again.", retry: true } }, 503);
    }
  });

  api.post("/tenants/:slug/conversations/:conversation/status", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { status?: string } | null;
    const status = body?.status as "bot" | "human" | "resolved";
    if (!["bot", "human", "resolved"].includes(status)) {
      return c.json({ error: { code: "invalid_request", message: 'status must be "bot", "human" or "resolved".' } }, 400);
    }
    return c.json(await setApiConversationStatus(c.get("tenant"), c.req.param("conversation"), status));
  });

  return api;
}
