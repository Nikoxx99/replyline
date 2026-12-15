// Chatwoot channel: webhook receiver (Agent Bot and account webhooks) and the HTTP server.
// One URL per tenant: POST /webhooks/chatwoot/<slug>?secret=<webhook_secret>
// On Chatwoot 4.13+ every call is also signed (X-Chatwoot-Signature) and checked when the tenant has the secret.
import { Hono } from "hono";
import { createHmac, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { getTenant, getTenantById, TenantNotFoundError, type Tenant } from "../core/tenants.js";
import { saveMessage, logEvent, markHandled, messageExists } from "../core/conversations.js";
import { learnOnce } from "../core/learning.js";
import { saveSession } from "../core/flows.js";
import { cancelTurn, claimTurn, failTurn, finishTurn, scheduleTurn, type TurnContext, type TurnJob } from "../core/jobs.js";
import { giveUp, processTurn, resolveMedia, type Channel, type TurnResult } from "../core/turn.js";
import { query } from "../core/db.js";
import { ChatwootClient } from "./chatwoot.js";
import { createApiChannel } from "./api.js";
import { config } from "../core/config.js";
import { createPanel } from "../panel/panel.js";

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Largest webhook body accepted. Chatwoot payloads are a few KB; attachments travel as URLs. */
const MAX_BODY_BYTES = 1024 * 1024;
/** How old a signed webhook may be (replay protection). */
const SIGNATURE_WINDOW_SECONDS = 300;

/** Checks Chatwoot's signature: sha256=HMAC(secret, "<timestamp>.<raw body>"). */
export function verifyChatwootSignature(secret: string, raw: string, timestamp?: string, signature?: string, now = Date.now()): boolean {
  if (!timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > SIGNATURE_WINDOW_SECONDS) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`;
  return safeEqual(expected, signature);
}

/** Seconds to wait to group a burst: the tenant setting, or BURST_SECONDS. */
export const burstSecondsFor = (tenant: Tenant) => {
  const own = tenant.settings?.burst_seconds;
  return own !== undefined && Number.isFinite(Number(own)) ? Number(own) : config.burstSeconds;
};

const numbers = (v: unknown): number[] | undefined => (Array.isArray(v) ? v.map(Number).filter(Number.isFinite) : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

/** What the turn needs to know about the conversation, taken from the webhook. */
export function contextOf(payload: any): TurnContext {
  const conversation = payload.conversation ?? {};
  const sender = payload.sender ?? conversation.meta?.sender ?? {};
  return {
    inbox_id: Number(conversation.inbox_id ?? payload.inbox?.id) || undefined,
    channel: conversation.channel ?? payload.inbox?.channel_type,
    labels: strings(conversation.labels),
    attributes: conversation.custom_attributes ?? {},
    contact: {
      id: Number(sender.id) || undefined,
      name: sender.name ?? undefined,
      email: sender.email ?? undefined,
      phone: sender.phone_number ?? undefined,
    },
  };
}

/**
 * Whether an outgoing message was written by a person (agent in Chatwoot, or the business replying from
 * the WhatsApp phone app). Automations and campaigns are not people (same rule Chatwoot uses).
 */
export function isHumanReply(payload: any): boolean {
  const attrs = payload.content_attributes ?? {};
  if (attrs.automation_rule_id || payload.campaign_id || attrs.campaign_id) return false;
  return payload.sender?.type === "user" || attrs.external_echo === true;
}

/** Whether the tenant lets the bot answer in this conversation (inbox filter, labels that keep it out). */
function botAllowed(tenant: Tenant, ctx: TurnContext): { ok: true } | { ok: false; why: string } {
  const inboxes = numbers(tenant.settings?.inboxes);
  if (inboxes?.length && (!ctx.inbox_id || !inboxes.includes(ctx.inbox_id))) return { ok: false, why: "inbox not handled by the bot" };
  const skip = strings(tenant.settings?.skip_labels);
  const hit = ctx.labels?.find((l) => skip.includes(l));
  if (hit) return { ok: false, why: `label "${hit}" keeps the bot out` };
  return { ok: true };
}

type Intake =
  | { kind: "done"; result: Record<string, unknown> }
  | { kind: "turn"; conversationId: number; version: number; context: TurnContext };

/**
 * The part of an event that must be stored before Chatwoot gets its 200: the message and its turn.
 * Everything slow (attachments, model, replies) happens in the turn, which survives restarts.
 */
export async function receive(tenant: Tenant, payload: any, client?: Channel): Promise<Intake> {
  const done = (result: Record<string, unknown>): Intake => ({ kind: "done", result });
  const event: string = payload.event;
  const conversation = payload.conversation ?? {};
  const conversationId: number | undefined = Number(conversation.id ?? payload.id) || undefined;
  if (!conversationId) return done({ action: "ignored", why: "no conversation" });

  // The web widget answers a menu by updating the bot's message with the picked values.
  if (event === "message_updated") {
    const picked = payload.content_attributes?.submitted_values;
    if (!Array.isArray(picked) || !picked.length) return done({ action: "ignored", why: event });
    const text = picked.map((v: any) => v?.title ?? v?.value ?? "").filter(Boolean).join(", ");
    if (!text) return done({ action: "ignored", why: "empty selection" });
    return receive(tenant, { ...payload, event: "message_created", message_type: "incoming", content: text, attachments: [] }, client);
  }

  if (event === "message_created") {
    if (payload.private) return done({ action: "ignored", why: "private note" });

    if (payload.message_type === "outgoing") {
      const content = String(payload.content ?? "").trim();
      if (payload.sender?.type === "agent_bot") return done({ action: "ignored", why: "bot message" });
      if (!content) return done({ action: "ignored", why: "empty message" });
      if (!isHumanReply(payload)) return done({ action: "ignored", why: "automated message" });
      // A person answered: store it to learn from it, close what the customer had written and step aside.
      await saveMessage(tenant.id, { conversationId, chatwootMessageId: payload.id, role: "human", content });
      await markHandled(tenant.id, conversationId);
      await cancelTurn(tenant.id, conversationId);
      // Chatwoot does not move Agent Bot conversations to Open when a person replies, so Replyline does.
      if (conversation.status === "pending" && tenant.settings?.human_takeover !== false) {
        try {
          await (client ?? new ChatwootClient(tenant)).setStatus(conversationId, "open");
        } catch (e: any) {
          await logEvent(tenant.id, conversationId, "error", { action: "takeover", message: String(e?.message ?? e).slice(0, 300) });
        }
      }
      return done({ action: "stored" });
    }
    if (payload.message_type !== "incoming") return done({ action: "ignored", why: payload.message_type });

    // In Chatwoot, "pending" means the bot is handling the conversation.
    const context = contextOf(payload);
    const allowed = botAllowed(tenant, context);
    const botActive = (!conversation.status || conversation.status === "pending") && allowed.ok;
    if (await messageExists(tenant.id, payload.id)) return done({ action: "ignored", why: "duplicate message" });
    const attachments: any[] = Array.isArray(payload.attachments) ? payload.attachments : [];
    const typed = String(payload.content ?? "").trim();
    if (!typed && !attachments.length) return done({ action: "ignored", why: "empty message" });
    const id = await saveMessage(tenant.id, {
      conversationId, chatwootMessageId: payload.id, role: "customer", content: typed, handled: !botActive, attachments,
    });
    if (id === null) return done({ action: "ignored", why: "duplicate message" });
    if (!botActive) {
      // Not the bot's turn; attachments still become text for the history and for learning.
      if (attachments.length) void resolveMedia(tenant.id, conversationId, tenant).catch(() => {});
      return done({ action: "stored", why: allowed.ok ? "a human is handling it" : allowed.why });
    }
    const version = await scheduleTurn(tenant.id, conversationId, burstSecondsFor(tenant), context);
    return { kind: "turn", conversationId, version, context };
  }

  if (event === "conversation_status_changed") {
    const status = payload.status ?? conversation.status;
    if (status === "open" || status === "snoozed") {
      // A person took it: whatever the bot was about to say is dropped.
      await cancelTurn(tenant.id, conversationId);
      return done({ action: "stepped_aside", status });
    }
    if (status === "resolved") {
      await cancelTurn(tenant.id, conversationId);
      await saveSession(tenant.id, conversationId, null);
      // The bot and an account webhook can both report it: learn once.
      const { rowCount } = await query(
        `SELECT 1 FROM agent_events WHERE tenant_id=$1 AND conversation_id=$2 AND kind='resolved' AND created_at > now() - interval '2 minutes'`,
        [tenant.id, conversationId],
      );
      if (rowCount) return done({ action: "ignored", why: "already resolved" });
      await logEvent(tenant.id, conversationId, "resolved");
      if (!config.learnOnResolve) return done({ action: "resolved", why: "learning is off" });
      const faqs = await learnOnce(tenant, conversationId);
      return faqs === null ? done({ action: "resolved", why: "the AI budget is used up" }) : done({ action: "learned", faqs: faqs.length });
    }
  }

  return done({ action: "ignored", why: event });
}

/** Runs a claimed turn against Chatwoot: retries on failure and hands off after the last attempt. */
export async function runChatwootTurn(tenant: Tenant, job: TurnJob, client?: Channel): Promise<TurnResult | { action: "failed"; retry: boolean; error: string }> {
  const channel = client ?? new ChatwootClient(tenant);
  try {
    await resolveMedia(tenant.id, job.conversation_id, tenant);
    const result = await processTurn(tenant, job.conversation_id, job.context, channel, {
      stillOurs: async () => {
        const { rowCount } = await query("SELECT 1 FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2", [tenant.id, job.conversation_id]);
        return (rowCount ?? 0) > 0;
      },
    });
    await finishTurn(job);
    return result;
  } catch (e: any) {
    const error = String(e?.message ?? e);
    console.error(`[${tenant.slug}] turn ${job.conversation_id} failed (attempt ${job.attempts}):`, error);
    await logEvent(tenant.id, job.conversation_id, "error", { message: error.slice(0, 500), attempt: job.attempts }).catch(() => {});
    const outcome = await failTurn(job, e);
    if (outcome === "give_up") await giveUp(tenant, job.conversation_id, job.context, channel, e);
    return { action: "failed", retry: outcome === "retry", error };
  }
}

/** The worker's entry point: a turn left behind by a crash, a deploy or a failure. */
export async function runQueuedTurn(job: TurnJob) {
  const tenant = await getTenantById(job.tenant_id);
  await runChatwootTurn(tenant, job);
}

/** What the bot does with each event: store it, wait for the burst and answer. Exported to test without a server. */
export async function handleEvent(tenant: Tenant, payload: any, client?: Channel) {
  const intake = await receive(tenant, payload, client);
  if (intake.kind === "done") return intake.result;
  return answerNow(tenant, intake, client);
}

/** Fast path: the instance that received the message waits out the burst and answers. */
async function answerNow(tenant: Tenant, intake: Extract<Intake, { kind: "turn" }>, client?: Channel) {
  const wait = burstSecondsFor(tenant);
  if (wait > 0) await sleep(wait * 1000);
  const job = await claimTurn(tenant.id, intake.conversationId, intake.version);
  // A newer message postponed the turn (it answers for all of them), or another worker has it.
  if (!job) return { action: "grouped" };
  return runChatwootTurn(tenant, job, client);
}

export function createApp() {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true }));
  // Ready to take traffic: the database answers.
  app.get("/ready", async (c) => {
    try {
      await query("SELECT 1");
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });

  app.post("/webhooks/chatwoot/:slug", async (c) => {
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > MAX_BODY_BYTES) return c.json({ error: "payload too large" }, 413);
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

    const raw = await c.req.text();
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return c.json({ error: "payload too large" }, 413);
    if (tenant.chatwoot_hmac_secret &&
      !verifyChatwootSignature(tenant.chatwoot_hmac_secret, raw, c.req.header("x-chatwoot-timestamp"), c.req.header("x-chatwoot-signature"))) {
      return c.json({ error: "invalid signature" }, 401);
    }
    let payload: any;
    try {
      payload = JSON.parse(raw);
    } catch {
      return c.json({ error: "invalid body" }, 400);
    }
    if (!payload || typeof payload !== "object") return c.json({ error: "invalid body" }, 400);

    // Stored before answering: if this fails Chatwoot gets a 500 and retries (then opens the conversation for people).
    let intake: Intake;
    try {
      intake = await receive(tenant, payload);
    } catch (e: any) {
      console.error(`[${tenant.slug}]`, e);
      return c.json({ error: "server error" }, 500);
    }
    if (intake.kind === "turn") {
      answerNow(tenant, intake).catch((e) => console.error(`[${tenant.slug}]`, e));
    }
    return c.json({ received: true });
  });

  app.route("/v1", createApiChannel());
  app.route("/panel", createPanel());
  return app;
}
