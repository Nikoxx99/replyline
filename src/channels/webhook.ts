// Receptor de webhooks de Chatwoot (Agent Bot y webhooks de la cuenta).
// URL por empresa: POST /webhooks/chatwoot/<slug>?secret=<webhook_secret>
import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { getTenant, type Tenant } from "../core/tenants.js";
import { answer } from "../core/agent.js";
import { saveMessage, recentHistory, logEvent } from "../core/conversations.js";
import { learnFromConversation } from "../core/learning.js";
import { ChatwootClient } from "./chatwoot.js";
import { config } from "../core/config.js";

const safeEqual = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Lo que hace el bot con cada evento. Exportado para poder probarlo sin servidor. */
export async function handleEvent(tenant: Tenant, payload: any, client?: ChatwootClient) {
  const event: string = payload.event;
  const conversation = payload.conversation ?? {};
  const conversationId: number | undefined = conversation.id ?? payload.id;
  if (!conversationId) return { action: "ignored", why: "sin conversación" };

  if (event === "message_created") {
    if (payload.private) return { action: "ignored", why: "nota privada" };
    const content = String(payload.content ?? "").trim();
    if (!content) return { action: "ignored", why: "mensaje sin texto" };

    if (payload.message_type === "outgoing") {
      // Respuestas de asesores humanos: se guardan para aprender de ellas.
      const fromBot = payload.sender?.type === "agent_bot";
      if (!fromBot) await saveMessage(tenant.id, { conversationId, chatwootMessageId: payload.id, role: "human", content });
      return { action: "stored" };
    }
    if (payload.message_type !== "incoming") return { action: "ignored", why: payload.message_type };

    const history = await recentHistory(tenant.id, conversationId);
    await saveMessage(tenant.id, { conversationId, chatwootMessageId: payload.id, role: "customer", content });

    // En Chatwoot, "pending" significa que la conversación la atiende el bot.
    if (conversation.status && conversation.status !== "pending") return { action: "stored", why: "la atiende un humano" };

    const reply = await answer(tenant, history, content);
    const cw = client ?? new ChatwootClient(tenant);
    await cw.sendMessage(conversationId, reply.text);
    await saveMessage(tenant.id, { conversationId, role: "bot", content: reply.text });
    if (reply.kind === "handoff") {
      await cw.sendPrivateNote(conversationId, `Replyline pasó la conversación a un humano. Motivo: ${reply.reason}`);
      await cw.handoff(conversationId);
      await logEvent(tenant.id, conversationId, "handoff", { reason: reply.reason });
      return { action: "handoff", reason: reply.reason };
    }
    await logEvent(tenant.id, conversationId, "answered", { sources: reply.sources.map((s) => s.document_id) });
    return { action: "answered" };
  }

  if (event === "conversation_status_changed" && (payload.status ?? conversation.status) === "resolved") {
    if (!config.learnOnResolve) return { action: "ignored", why: "aprendizaje apagado" };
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
    } catch {
      return c.json({ error: "empresa desconocida" }, 404);
    }
    if (!safeEqual(c.req.query("secret") ?? "", tenant.webhook_secret)) return c.json({ error: "no autorizado" }, 401);

    const payload: any = await c.req.json();
    // Chatwoot espera una respuesta rápida: se procesa en segundo plano.
    handleEvent(tenant, payload).catch(async (e) => {
      console.error(`[${tenant.slug}]`, e);
      await logEvent(tenant.id, payload.conversation?.id ?? null, "error", { message: String(e?.message ?? e) }).catch(() => {});
    });
    return c.json({ received: true });
  });
  return app;
}
