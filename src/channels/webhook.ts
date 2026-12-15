// Receptor de webhooks de Chatwoot (Agent Bot y webhooks de la cuenta).
// URL por empresa: POST /webhooks/chatwoot/<slug>?secret=<webhook_secret>
import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { getTenant, type Tenant } from "../core/tenants.js";
import { answer } from "../core/agent.js";
import { saveMessage, logEvent, lastCustomerMessageId, markHandled, withConversationTurn, messageExists } from "../core/conversations.js";
import { learnFromConversation, redact } from "../core/learning.js";
import { messageText } from "../core/media.js";
import { ChatwootClient } from "./chatwoot.js";
import { config } from "../core/config.js";
import { createPanel } from "../panel/panel.js";

const safeEqual = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Segundos de espera para agrupar ráfagas: ajuste de la empresa o BURST_SECONDS. */
export const burstSecondsFor = (tenant: Tenant) => {
  const own = tenant.settings?.burst_seconds;
  return own !== undefined && Number.isFinite(Number(own)) ? Number(own) : config.burstSeconds;
};

/** Lo que hace el bot con cada evento. Exportado para poder probarlo sin servidor. */
export async function handleEvent(tenant: Tenant, payload: any, client?: ChatwootClient) {
  const event: string = payload.event;
  const conversation = payload.conversation ?? {};
  const conversationId: number | undefined = conversation.id ?? payload.id;
  if (!conversationId) return { action: "ignored", why: "sin conversación" };

  if (event === "message_created") {
    if (payload.private) return { action: "ignored", why: "nota privada" };

    if (payload.message_type === "outgoing") {
      const content = String(payload.content ?? "").trim();
      if (!content) return { action: "ignored", why: "mensaje sin texto" };
      // Respuestas de asesores humanos: se guardan para aprender de ellas y cierran lo que el cliente había escrito.
      if (payload.sender?.type === "agent_bot") return { action: "ignored", why: "mensaje del bot" };
      await saveMessage(tenant.id, { conversationId, chatwootMessageId: payload.id, role: "human", content });
      await markHandled(tenant.id, conversationId);
      return { action: "stored" };
    }
    if (payload.message_type !== "incoming") return { action: "ignored", why: payload.message_type };

    // En Chatwoot, "pending" significa que la conversación la atiende el bot.
    const botActive = !conversation.status || conversation.status === "pending";
    // Antes de transcribir o describir adjuntos: un webhook repetido no debe costar otra llamada al modelo.
    if (await messageExists(tenant.id, payload.id)) return { action: "ignored", why: "mensaje repetido" };
    const { text, notes } = await messageText(payload);
    if (!text) return { action: "ignored", why: "mensaje sin texto" };
    const id = await saveMessage(tenant.id, {
      conversationId, chatwootMessageId: payload.id, role: "customer", content: text, handled: !botActive,
    });
    if (id === null) return { action: "ignored", why: "mensaje repetido" };
    for (const n of notes) await logEvent(tenant.id, conversationId, "media", n);
    if (!botActive) return { action: "stored", why: "la atiende un humano" };

    // La gente escribe en ráfagas: se espera un poco y responde solo el último mensaje, por todos.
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
        await cw.sendPrivateNote(conversationId, `Replyline pasó la conversación a un humano (${reply.category}). Motivo: ${reply.reason}`);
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
    if (!config.learnOnResolve) return { action: "resolved", why: "aprendizaje apagado" };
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

    const payload: any = await c.req.json().catch(() => null);
    if (!payload) return c.json({ error: "cuerpo inválido" }, 400);
    // Chatwoot espera una respuesta rápida: se procesa en segundo plano.
    handleEvent(tenant, payload).catch(async (e) => {
      console.error(`[${tenant.slug}]`, e);
      await logEvent(tenant.id, payload.conversation?.id ?? null, "error", { message: String(e?.message ?? e) }).catch(() => {});
    });
    return c.json({ received: true });
  });

  app.route("/panel", createPanel());
  return app;
}
