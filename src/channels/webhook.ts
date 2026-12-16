// Chatwoot channel: webhook receiver (Agent Bot and account webhooks) and the HTTP server.
// One URL per tenant: POST /webhooks/chatwoot/<slug>?secret=<webhook_secret>
// On Chatwoot 4.13+ every call is also signed (X-Chatwoot-Signature) and checked when the tenant has the secret.
import { createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { getTenant, getTenantById, TenantNotFoundError, type Tenant } from "../core/tenants.js";
import { saveMessage, logEvent } from "../core/conversations.js";
import { safeEqual } from "../core/secrets.js";
import { saveSession } from "../core/flows.js";
import { cancelTurn, claimTurn, failTurn, finishTurn, type TurnContext, type TurnJob } from "../core/jobs.js";
import { giveUp, processTurn, resolveMedia, type Channel, type TurnResult } from "../core/turn.js";
import { query } from "../core/db.js";
import { ChatwootClient } from "./chatwoot.js";
import { handleApiRoute } from "./api.js";
import { createHttpApp, DEFAULT_MAX_BODY_BYTES, jsonRes, textRes } from "./http.js";
import { config } from "../core/config.js";

/** Largest webhook body accepted. Chatwoot payloads are a few KB; attachments travel as URLs. */
const MAX_BODY_BYTES = DEFAULT_MAX_BODY_BYTES;
/** How old a signed webhook may be (replay protection). */
const SIGNATURE_WINDOW_SECONDS = 300;

/** Checks Chatwoot's signature: sha256=HMAC(secret, "<timestamp>.<raw body>"). */
export function verifyChatwootSignature(secret: string, raw: string, timestamp?: string, signature?: string, now = Date.now()): boolean {
  if (!timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > SIGNATURE_WINDOW_SECONDS) return false;
  return safeEqual(`sha256=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`, signature);
}

/** Seconds to wait to group a burst: the tenant setting, or BURST_SECONDS. */
export const burstSecondsFor = (tenant: Tenant) => {
  const own = tenant.settings?.burst_seconds;
  return own !== undefined && Number.isFinite(Number(own)) ? Number(own) : config.burstSeconds;
};

const numbers = (v: unknown) => (Array.isArray(v) ? v.map(Number).filter(Number.isFinite) : undefined);
const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

/** What the turn needs to know about the conversation, taken from the webhook. */
export function contextOf(payload: any): TurnContext {
  const conv = payload.conversation ?? {};
  const sender = payload.sender ?? conv.meta?.sender ?? {};
  return {
    inbox_id: Number(conv.inbox_id ?? payload.inbox?.id) || undefined,
    channel: conv.channel ?? payload.inbox?.channel_type,
    labels: strings(conv.labels),
    attributes: conv.custom_attributes ?? {},
    contact: { id: Number(sender.id) || undefined, name: sender.name ?? undefined, email: sender.email ?? undefined, phone: sender.phone_number ?? undefined },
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
  const hit = ctx.labels?.find((l) => strings(tenant.settings?.skip_labels).includes(l));
  return hit ? { ok: false, why: `label "${hit}" keeps the bot out` } : { ok: true };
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
    return text ? receive(tenant, { ...payload, event: "message_created", message_type: "incoming", content: text, attachments: [] }, client) : done({ action: "ignored", why: "empty selection" });
  }

  if (event === "message_created") {
    if (payload.private) return done({ action: "ignored", why: "private note" });
    if (payload.message_type === "outgoing") {
      const content = String(payload.content ?? "").trim();
      if (payload.sender?.type === "agent_bot") return done({ action: "ignored", why: "bot message" });
      if (!content) return done({ action: "ignored", why: "empty message" });
      if (!isHumanReply(payload)) return done({ action: "ignored", why: "automated message" });
      // A person answered: store it to learn from it, close what the customer had written and cancel any pending turn.
      await query(
        `WITH ins AS (INSERT INTO messages (tenant_id, conversation_id, chatwoot_message_id, role, content, handled)
           VALUES ($1,$2,$3,'human',$4,true) ON CONFLICT (tenant_id, chatwoot_message_id) DO NOTHING),
         h AS (UPDATE messages SET handled=true WHERE tenant_id=$1 AND conversation_id=$2 AND NOT handled)
         DELETE FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2`,
        [tenant.id, conversationId, payload.id ?? null, content],
      );
      // Chatwoot does not move Agent Bot conversations to Open when a person replies, so Replyline does.
      if (conversation.status === "pending" && tenant.settings?.human_takeover !== false) {
        await (client ?? new ChatwootClient(tenant)).setStatus(conversationId, "open").catch((e: any) =>
          logEvent(tenant.id, conversationId, "error", { action: "takeover", message: String(e?.message ?? e).slice(0, 300) }));
      }
      return done({ action: "stored" });
    }
    if (payload.message_type !== "incoming") return done({ action: "ignored", why: payload.message_type });

    const context = contextOf(payload);
    const allowed = botAllowed(tenant, context);
    // In Chatwoot, "pending" means the bot is handling the conversation.
    const botActive = (!conversation.status || conversation.status === "pending") && allowed.ok;
    const attachments: any[] = Array.isArray(payload.attachments) ? payload.attachments : [];
    const typed = String(payload.content ?? "").trim();
    if (!typed && !attachments.length) return done({ action: "ignored", why: "empty message" });
    if (!botActive) {
      const id = await saveMessage(tenant.id, { conversationId, chatwootMessageId: payload.id, role: "customer", content: typed, handled: true, attachments });
      if (id === null) return done({ action: "ignored", why: "duplicate message" });
      // Not the bot's turn; attachments still become text for the history and for learning.
      if (attachments.length) void resolveMedia(tenant.id, conversationId, tenant).catch(() => {});
      return done({ action: "stored", why: allowed.ok ? "a human is handling it" : allowed.why });
    }
    // Insert the message and schedule/bump its turn job atomically; duplicate message ids no-op both CTEs.
    const { rows: [row] } = await query<{ id: string | null; version: number | null }>(
      `WITH ins AS (
         INSERT INTO messages (tenant_id, conversation_id, chatwoot_message_id, role, content, handled, attachments)
         VALUES ($1,$2,$3,'customer',$4,false,$5) ON CONFLICT (tenant_id, chatwoot_message_id) DO NOTHING RETURNING id
       ), job AS (
         INSERT INTO turn_jobs (tenant_id, conversation_id, run_at, context)
         SELECT $1, $2, now() + make_interval(secs => $6), $7 FROM ins
         ON CONFLICT (tenant_id, conversation_id) DO UPDATE
           SET run_at = EXCLUDED.run_at, context = EXCLUDED.context, version = turn_jobs.version + 1, attempts = 0, last_error = NULL
         RETURNING version
       )
       SELECT (SELECT id FROM ins) AS id, (SELECT version FROM job) AS version`,
      [tenant.id, conversationId, payload.id ?? null, typed, attachments.length ? JSON.stringify(attachments) : null, burstSecondsFor(tenant), JSON.stringify(context)],
    );
    if (!row.id || row.version === null) return done({ action: "ignored", why: "duplicate message" });
    return { kind: "turn", conversationId, version: row.version, context };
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
        "SELECT 1 FROM agent_events WHERE tenant_id=$1 AND conversation_id=$2 AND kind='resolved' AND created_at > now() - interval '2 minutes'",
        [tenant.id, conversationId],
      );
      if (rowCount) return done({ action: "ignored", why: "already resolved" });
      await logEvent(tenant.id, conversationId, "resolved");
      if (!config.learnOnResolve) return done({ action: "resolved", why: "learning is off" });
      const { learnOnce } = await import("../core/learning.js");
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
    if (job.has_media !== false) await resolveMedia(tenant.id, job.conversation_id, tenant);
    const result = await processTurn(tenant, job.conversation_id, job.context, channel, {
      // If a human stepped in while the model was running, cancelTurn deleted our job row; abort before sending.
      stillOurs: async () => ((await query("SELECT 1 FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2", [tenant.id, job.conversation_id])).rowCount ?? 0) > 0,
      finishJob: job,
    });
    if (result.action === "grouped") await finishTurn(job);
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
  await runChatwootTurn(await getTenantById(job.tenant_id), job);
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
  // If null, a newer message postponed the turn (it answers for all of them), or another worker has it.
  return job ? runChatwootTurn(tenant, job, client) : { action: "grouped" };
}

let panelMod: Promise<typeof import("../panel/panel.js")> | undefined;

export function createApp() {
  return createHttpApp(async (req) => {
    if (req.method === "GET" && req.path === "/health") return jsonRes({ ok: true });
    // Ready to take traffic: the database answers.
    if (req.method === "GET" && req.path === "/ready") {
      try { await query("SELECT 1"); return jsonRes({ ok: true }); } catch { return jsonRes({ ok: false }, 503); }
    }
    if (req.path.startsWith("/v1/")) return handleApiRoute(req);
    if (req.path.startsWith("/panel/")) return (await (panelMod ??= import("../panel/panel.js"))).handlePanelRoute(req);

    const m = req.method === "POST" ? req.path.match(/^\/webhooks\/chatwoot\/([^/]+)$/) : null;
    if (!m) return textRes("Not Found", 404);
    const slug = decodeURIComponent(m[1]);
    if (Number(req.header("content-length") ?? 0) > MAX_BODY_BYTES) return jsonRes({ error: "payload too large" }, 413);
    let tenant: Tenant;
    try { tenant = await getTenant(slug); } catch (e) {
      if (e instanceof TenantNotFoundError) return jsonRes({ error: "unknown tenant" }, 404);
      // A decryption or database error: the tenant exists, so Chatwoot should retry later.
      console.error(`[${slug}]`, e);
      return jsonRes({ error: "server error" }, 500);
    }
    if (!safeEqual(req.query.get("secret") ?? "", tenant.webhook_secret)) return jsonRes({ error: "unauthorized" }, 401);

    const raw = await req.text(MAX_BODY_BYTES);
    if (tenant.chatwoot_hmac_secret && !verifyChatwootSignature(tenant.chatwoot_hmac_secret, raw, req.header("x-chatwoot-timestamp"), req.header("x-chatwoot-signature"))) {
      return jsonRes({ error: "invalid signature" }, 401);
    }
    let payload: any;
    try { payload = JSON.parse(raw); } catch { return jsonRes({ error: "invalid body" }, 400); }
    if (!payload || typeof payload !== "object") return jsonRes({ error: "invalid body" }, 400);

    // Stored before answering: if this fails Chatwoot gets a 500 and retries (then opens the conversation for people).
    try {
      const intake = await receive(tenant, payload);
      if (intake.kind === "turn") answerNow(tenant, intake).catch((e) => console.error(`[${tenant.slug}]`, e));
      return jsonRes({ received: true });
    } catch (e) {
      console.error(`[${tenant.slug}]`, e);
      return jsonRes({ error: "server error" }, 500);
    }
  });
}
