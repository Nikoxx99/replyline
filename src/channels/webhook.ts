// Chatwoot webhook receiver (Agent Bot and account webhooks).
// One URL per tenant: POST /webhooks/chatwoot/<slug>?secret=<webhook_secret>
import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { getTenant, TenantNotFoundError, type Tenant } from "../core/tenants.js";
import { answer } from "../core/agent.js";
import { saveMessage, logEvent, lastCustomerMessageId, markHandled, withConversationTurn, messageExists } from "../core/conversations.js";
import { learnFromConversation, redact } from "../core/learning.js";
import { messageText } from "../core/media.js";
import { ChatwootClient } from "./chatwoot.js";
import { config } from "../core/config.js";
import { createPanel } from "../panel/panel.js";

const safeEqual = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Seconds to wait to group a burst: the tenant setting, or BURST_SECONDS. */
export const burstSecondsFor = (tenant: Tenant) => {
  const own = tenant.settings?.burst_seconds;
  return own !== undefined && Number.isFinite(Number(own)) ? Number(own) : config.burstSeconds;
};

/** What the bot does with each event. Exported so it can be tested without a server. */
export async function handleEvent(tenant: Tenant, payload: any, client?: ChatwootClient) {
  const event: string = payload.event;
  const conversation = payload.conversation ?? {};
  const conversationId: number | undefined = conversation.id ?? payload.id;
  if (!conversationId) return { action: "ignored", why: "no conversation" };

  if (event === "message_created") {
    if (payload.private) return { action: "ignored", why: "private note" };

    if (payload.message_type === "outgoing") {
      const content = String(payload.content ?? "").trim();
      if (!content) return { action: "ignored", why: "empty message" };
      // Replies from human agents: stored to learn from them, and they close what the customer had written.
      if (payload.sender?.type === "agent_bot") return { action: "ignored", why: "bot message" };
      await saveMessage(tenant.id, { conversationId, chatwootMessageId: payload.id, role: "human", content });
      await markHandled(tenant.id, conversationId);
      return { action: "stored" };
    }
    if (payload.message_type !== "incoming") return { action: "ignored", why: payload.message_type };

    // In Chatwoot, "pending" means the bot is handling the conversation.
    const botActive = !conversation.status || conversation.status === "pending";
    // Before transcribing or describing attachments: a repeated webhook must not cost another model call.
    if (await messageExists(tenant.id, payload.id)) return { action: "ignored", why: "duplicate message" };
    const { text, notes } = await messageText(payload);
    if (!text) return { action: "ignored", why: "empty message" };
    const id = await saveMessage(tenant.id, {
      conversationId, chatwootMessageId: payload.id, role: "customer", content: text, handled: !botActive,
    });
    if (id === null) return { action: "ignored", why: "duplicate message" };
    for (const n of notes) await logEvent(tenant.id, conversationId, "media", n);
    if (!botActive) return { action: "stored", why: "a human is handling it" };

    // People type in bursts: wait a little, and only the latest message answers for all of them.
    const wait = burstSecondsFor(tenant);
    if (wait > 0) {
      await sleep(wait * 1000);
      if ((await lastCustomerMessageId(tenant.id, conversationId)) !== id) return { action: "grouped" };
    }

    return withConversationTurn(tenant.id, conversationId, async ({ burst, history }) => {
      if (burst.length === 0) return { action: "grouped" };
      const question = burst.map((b) => b.content).join("\n");
      const reply = await answer(tenant, history, question);
      const cw = client ?? new ChatwootClient(tenant);
      await cw.sendMessage(conversationId, reply.text);
      await saveMessage(tenant.id, { conversationId, role: "bot", content: reply.text });
      await markHandled(tenant.id, conversationId, burst.map((b) => b.id));
      const base = {
        question: redact(question).slice(0, 500), messages: burst.length,
        sources: reply.sources.map((s) => s.document_id), tools: reply.tools.map((t) => t.name),
      };
      if (reply.kind === "handoff") {
        await cw.sendPrivateNote(conversationId, `Replyline handed this conversation to a human (${reply.category}). Reason: ${reply.reason}`);
        await cw.handoff(conversationId);
        await logEvent(tenant.id, conversationId, "handoff", { ...base, reason: reply.reason, category: reply.category });
        return { action: "handoff", reason: reply.reason, category: reply.category, messages: burst.length };
      }
      await logEvent(tenant.id, conversationId, "answered", base);
      return { action: "answered", messages: burst.length };
    });
  }

  if (event === "conversation_status_changed" && (payload.status ?? conversation.status) === "resolved") {
    await logEvent(tenant.id, conversationId, "resolved");
    if (!config.learnOnResolve) return { action: "resolved", why: "learning is off" };
    const faqs = await learnFromConversation(tenant.id, conversationId);
    return { action: "learned", faqs: faqs.length };
  }

  return { action: "ignored", why: event };
}

export function createApp() {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true }));

  app.post("/webhooks/chatwoot/:slug", async (c) => {
    let tenant: Tenant;
    try {
      tenant = await getTenant(c.req.param("slug"));
    } catch (e) {
      if (e instanceof TenantNotFoundError) return c.json({ error: "unknown tenant" }, 404);
      // A decryption or database error: the tenant exists, so Chatwoot should retry later.
      console.error(`[${c.req.param("slug")}]`, e);
      return c.json({ error: "server error" }, 500);
    }
    if (!safeEqual(c.req.query("secret") ?? "", tenant.webhook_secret)) return c.json({ error: "unauthorized" }, 401);

    const payload: any = await c.req.json().catch(() => null);
    if (!payload) return c.json({ error: "invalid body" }, 400);
    // Chatwoot expects a fast response: the event is processed in the background.
    handleEvent(tenant, payload).catch(async (e) => {
      console.error(`[${tenant.slug}]`, e);
      await logEvent(tenant.id, payload.conversation?.id ?? null, "error", { message: String(e?.message ?? e) }).catch(() => {});
    });
    return c.json({ received: true });
  });

  app.route("/panel", createPanel());
  return app;
}
