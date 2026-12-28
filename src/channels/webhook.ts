// Chatwoot channel: webhook receiver (Agent Bot and account webhooks) and the HTTP server.
// One URL per tenant: POST /webhooks/chatwoot/<slug>?secret=<webhook_secret>
// On Chatwoot 4.13+ every call is also signed (X-Chatwoot-Signature) and checked when the tenant has the secret.
import { createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { getTenant, getTenantById, TenantNotFoundError, type Tenant } from "../core/tenants.js";
import { clean, commitTurn, logEvent, saveMessage } from "../core/conversations.js";
import { safeEqual } from "../core/secrets.js";
import { isCompleteReply, isTriggered, saveSession, type Flow, type Session } from "../core/flows.js";
import {
  burstSecondsFor, claimTurn, finishTurn, forgetClaim, holdLease, inProgress, isStopping, queueStats, recordReceipt, retryLater,
  type TurnContext, type TurnJob,
} from "../core/jobs.js";
import { observing, runDraftTurn, type DraftOutcome } from "../core/drafts.js";
import { giveUp, processTurn, resolveMedia, type Channel, type TurnOutcome } from "../core/turn.js";
import { isModelOutage, isModelRefusal } from "../core/llm.js";
import { query, withTx } from "../core/db.js";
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

/**
 * How long this message waits for the rest of its burst. With `quick_reply_seconds`, a menu pick, a keyword or a
 * trigger waits only that: it is a whole answer, so the general wait can be long enough for people who type in pieces.
 */
async function burstWait(tenant: Tenant, conversationId: number, text: string): Promise<number> {
  const burst = burstSecondsFor(tenant), own = tenant.settings?.quick_reply_seconds;
  const quick = own === undefined || own === null ? NaN : Number(own);
  if (!text || !(quick >= 0 && quick < burst)) return burst;
  const { rows: [r] } = await query<{ flows: Flow[]; session: Pick<Session, "flow_id" | "node" | "mode"> | null }>(
    `SELECT (SELECT coalesce(json_agg(definition ORDER BY flow_id), '[]'::json) FROM flows WHERE tenant_id=$1 AND active) AS flows,
       (SELECT row_to_json(s) FROM (SELECT flow_id, node, mode FROM flow_sessions WHERE tenant_id=$1 AND conversation_id=$2) s) AS session`,
    [tenant.id, conversationId],
  );
  return isCompleteReply(r.flows, r.session, text) ? quick : burst;
}

const numbers = (v: unknown) => (Array.isArray(v) ? v.map(Number).filter(Number.isFinite) : undefined);
const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

/** What the turn needs to know about the conversation, taken from the webhook. */
export function contextOf(payload: any): TurnContext {
  const conv = payload.conversation ?? {};
  // The customer, not the bot: a menu tapped in the web widget arrives as the bot's own message (R30).
  const own = payload.sender && (!payload.sender.type || payload.sender.type === "contact") ? payload.sender : undefined;
  const sender = own ?? conv.meta?.sender ?? {};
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

const digits = (s: string) => s.replace(/\D/g, "");
/** Pilot mode: with a list of phone numbers, everyone else is left exactly as if there were no bot. */
export function outsidePilot(tenant: Tenant, phone?: string): boolean {
  const only = strings(tenant.settings?.only_contacts).map(digits).filter(Boolean);
  return only.length > 0 && !only.includes(digits(phone ?? ""));
}

/** Whether a flow must answer although a person has the conversation (an emergency), at most once every 30 minutes. */
async function triggersWithHuman(tenant: Tenant, conversationId: number, text: string): Promise<boolean> {
  if (!text) return false;
  const { rows } = await query<{ definition: Flow }>(
    `SELECT definition FROM flows f WHERE tenant_id=$1 AND active AND (definition->>'trigger_with_human')::bool
       AND NOT EXISTS (SELECT 1 FROM agent_events e WHERE e.tenant_id=$1 AND e.conversation_id=$2
         AND e.detail->>'flow' = f.flow_id AND e.created_at > now() - interval '30 minutes')`,
    [tenant.id, conversationId],
  );
  return rows.some((r) => isTriggered(r.definition, text));
}

/**
 * Whether a person is handling the conversation, by Replyline's own memory rather than Chatwoot's status:
 * a webhook that arrives late or out of order (R16), or a move to Open that failed (R17), must not wake the bot.
 * - A message older than a person's last reply was already answered by that person.
 * - A person who wrote in the last 30 minutes keeps the conversation, unless it went back to the bot (Pending).
 */
async function humanHasIt(tenant: Tenant, conversationId: number, messageId?: number): Promise<boolean> {
  const { rows: [s] } = await query<{ recent: boolean | null; answered: boolean }>(
    `SELECT human_since > now() - interval '30 minutes' AS recent, coalesce($3::bigint <= last_human_message_id, false) AS answered
     FROM conversation_state WHERE tenant_id=$1 AND conversation_id=$2`,
    [tenant.id, conversationId, messageId ?? null],
  );
  return Boolean(s && (s.answered || (s.recent && tenant.settings?.human_takeover !== false)));
}

/**
 * The conversation left the bot (Open, Snoozed, Resolved) or came back to it (Pending). Leaving cancels the pending
 * turn and closes what the customer wrote, so it is not answered days later (R33). A turn that is handing the
 * conversation over is kept: the status change is its own (R08).
 */
const statusChanged = (tenantId: string, conversationId: number, toHuman: boolean, closeTurn = true) => query(
  `WITH st AS (
     INSERT INTO conversation_state (tenant_id, conversation_id, human_since) VALUES ($1, $2, CASE WHEN $3::bool THEN now() END)
     ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET human_since = EXCLUDED.human_since, updated_at = now()
   ), h AS (
     UPDATE messages SET handled=true WHERE $4::bool AND tenant_id=$1 AND conversation_id=$2 AND NOT handled
   )
   DELETE FROM turn_jobs WHERE $4::bool AND tenant_id=$1 AND conversation_id=$2 AND NOT coalesce((state->'plan'->>'handoff')::bool, false)`,
  [tenantId, conversationId, toHuman, closeTurn],
);

type Intake =
  | { kind: "done"; result: Record<string, unknown> }
  | { kind: "turn"; conversationId: number; version: number; context: TurnContext; wait: number }
  | { kind: "learn"; conversationId: number };

/**
 * The part of an event that must be stored before Chatwoot gets its 200: the message and its turn.
 * Everything slow (attachments, model, replies, learning) happens afterwards; turns survive restarts.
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

  if (event === "message_created" || event === "conversation_status_changed") {
    const phone = conversation.meta?.sender?.phone_number ?? payload.meta?.sender?.phone_number ?? contextOf(payload).contact?.phone;
    if (outsidePilot(tenant, phone)) {
      if (observing(tenant)) return done({ action: "ignored", why: "not in the pilot" });
      // Nothing is stored. An inbox with a bot starts conversations as Pending, where agents do not see them.
      if (event === "message_created" && payload.message_type === "incoming" && conversation.status === "pending") {
        await (client ?? new ChatwootClient(tenant)).setStatus(conversationId, "open");
        return done({ action: "ignored", why: "not in the pilot", opened: true });
      }
      return done({ action: "ignored", why: "not in the pilot" });
    }
  }

  // Observing: an account webhook brings every inbox, and what happens outside the chosen ones is not even stored.
  if (observing(tenant)) {
    const allowed = botAllowed(tenant, contextOf(payload));
    if (!allowed.ok) return done({ action: "ignored", why: allowed.why });
  }

  if (event === "message_created") {
    const messageId = Number(payload.id) || undefined;
    if (payload.message_type === "outgoing" && payload.sender?.type === "agent_bot") {
      // The bot's own message, reported back: proof that it arrived, for the plan that sent it (R12).
      const ref = payload.content_attributes?.replyline;
      if (typeof ref === "string" && /^[\w-]+:\d+$/.test(ref)) await recordReceipt(tenant.id, conversationId, ref);
      return done({ action: "ignored", why: "bot message" });
    }
    if (payload.private) return done({ action: "ignored", why: "private note" });
    const attachments: any[] = Array.isArray(payload.attachments) ? payload.attachments : [];
    if (payload.message_type === "outgoing") {
      if (!isHumanReply(payload)) return done({ action: "ignored", why: "automated message" });
      // A photo or a voice note from a person is a reply too (R15).
      const content = clean(String(payload.content ?? "").trim()) || (attachments.length ? "[The agent sent a file]" : "");
      if (!content) return done({ action: "ignored", why: "empty message" });
      // Observing: the team's reply is kept beside the draft, which is still written from what came before it.
      if (observing(tenant)) {
        const id = await saveMessage(tenant.id, { conversationId, chatwootMessageId: messageId, role: "human", content });
        return done(id === null ? { action: "ignored", why: "duplicate message" } : { action: "stored" });
      }
      // A person answered: store it to learn from it, remember the takeover, close what the customer had written
      // and cancel any pending turn.
      await query(
        `WITH ins AS (
           INSERT INTO messages (tenant_id, conversation_id, chatwoot_message_id, role, content, handled)
           VALUES ($1,$2,$3,'human',$4,true) ON CONFLICT (tenant_id, chatwoot_message_id) DO NOTHING
         ), st AS (
           INSERT INTO conversation_state (tenant_id, conversation_id, human_since, last_human_message_id) VALUES ($1,$2,now(),$3)
           ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET human_since = now(), updated_at = now(),
             last_human_message_id = GREATEST(conversation_state.last_human_message_id, EXCLUDED.last_human_message_id)
         ), h AS (UPDATE messages SET handled=true WHERE tenant_id=$1 AND conversation_id=$2 AND NOT handled)
         DELETE FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2`,
        [tenant.id, conversationId, messageId ?? null, content],
      );
      // Chatwoot does not move Agent Bot conversations to Open when a person replies, so Replyline does.
      // If that fails, the takeover still holds (see humanHasIt).
      if (conversation.status === "pending" && tenant.settings?.human_takeover !== false) {
        try {
          const cw = client ?? new ChatwootClient(tenant);
          await cw.setStatus(conversationId, "open");
          // Tells the team how to give the conversation back; the takeover does not depend on it.
          const note = tenant.settings?.takeover_note;
          if (typeof note === "string" && note.trim()) await cw.sendPrivateNote(conversationId, note.trim());
        } catch (e: any) {
          await logEvent(tenant.id, conversationId, "error", { action: "takeover", message: String(e?.message ?? e).slice(0, 300) });
        }
      }
      return done({ action: "stored" });
    }
    if (payload.message_type !== "incoming") return done({ action: "ignored", why: payload.message_type });

    const context = contextOf(payload);
    const allowed = botAllowed(tenant, context);
    const typed = clean(String(payload.content ?? "").trim());
    if (!typed && !attachments.length) return done({ action: "ignored", why: "empty message" });
    // In Chatwoot, "pending" means the bot is handling the conversation.
    const pending = !conversation.status || conversation.status === "pending";
    // Observing: who has the conversation does not matter, because the draft goes to nobody.
    if (observing(tenant)) context.observe = true;
    const why = !allowed.ok ? allowed.why : context.observe ? null
      : !pending || (await humanHasIt(tenant, conversationId, messageId)) ? "a human is handling it" : null;
    if (allowed.ok && why && await triggersWithHuman(tenant, conversationId, typed)) context.only_triggers = true;
    else if (why) {
      const id = await saveMessage(tenant.id, { conversationId, chatwootMessageId: messageId, role: "customer", content: typed, handled: true, attachments });
      if (id === null) return done({ action: "ignored", why: "duplicate message" });
      // Not the bot's turn; attachments still become text for the history and for learning.
      if (attachments.length) void resolveMedia(tenant.id, conversationId, tenant).catch(() => {});
      return done({ action: "stored", why });
    }
    // Insert the message and schedule/bump its turn atomically; duplicate message ids no-op both. Each message
    // postpones the answer by the burst wait, up to a limit from the first one, so a customer who keeps writing
    // still gets an answer (R26). A message that arrives while a turn runs starts the next burst.
    const burst = await burstWait(tenant, conversationId, attachments.length ? "" : typed);
    const { rows: [row] } = await query<{ id: string | null; version: number | null; wait: number | null }>(
      `WITH ins AS (
         INSERT INTO messages (tenant_id, conversation_id, chatwoot_message_id, role, content, handled, attachments)
         VALUES ($1,$2,$3,'customer',$4,false,$5) ON CONFLICT (tenant_id, chatwoot_message_id) DO NOTHING RETURNING id
       ), job AS (
         INSERT INTO turn_jobs (tenant_id, conversation_id, run_at, context)
         SELECT $1, $2, now() + make_interval(secs => $6::float8), $7 FROM ins
         ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET
           created_at = CASE WHEN turn_jobs.locked_until > now() THEN now() ELSE turn_jobs.created_at END,
           run_at = LEAST(EXCLUDED.run_at,
             CASE WHEN turn_jobs.locked_until > now() THEN now() ELSE turn_jobs.created_at END + make_interval(secs => GREATEST($6::float8 * 4, 20))),
           context = EXCLUDED.context, version = nextval('turn_version_seq'), attempts = 0, last_error = NULL
         RETURNING version, GREATEST(extract(epoch FROM run_at - now()), 0)::float8 AS wait
       )
       SELECT (SELECT id FROM ins) AS id, (SELECT version FROM job) AS version, (SELECT wait FROM job) AS wait`,
      [tenant.id, conversationId, messageId ?? null, typed, attachments.length ? JSON.stringify(attachments) : null, burst, JSON.stringify(context)],
    );
    if (!row.id || row.version === null) return done({ action: "ignored", why: "duplicate message" });
    return { kind: "turn", conversationId, version: row.version, context, wait: row.wait ?? burst };
  }

  if (event === "conversation_status_changed") {
    const status = payload.status ?? conversation.status;
    // Observing: a status change neither gives nor takes the turn. Drafts in progress stay.
    if (observing(tenant) && status !== "resolved") return done({ action: "ignored", why: "observing" });
    if (status === "open" || status === "snoozed") {
      // A person took it: whatever the bot was about to say is dropped.
      await statusChanged(tenant.id, conversationId, true);
      return done({ action: "stepped_aside", status });
    }
    if (status === "pending") {
      // Back to the bot: a takeover Replyline remembered ends here.
      await statusChanged(tenant.id, conversationId, false, false);
      return done({ action: "back_to_bot" });
    }
    if (status === "resolved") {
      if (!observing(tenant)) await statusChanged(tenant.id, conversationId, false);
      await saveSession(tenant.id, conversationId, null);
      // The bot and an account webhook can both report it, even at the same moment: learn once (R36).
      const first = await withTx(async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`resolved:${tenant.id}:${conversationId}`]);
        const { rowCount } = await c.query(
          "SELECT 1 FROM agent_events WHERE tenant_id=$1 AND conversation_id=$2 AND kind='resolved' AND created_at > now() - interval '2 minutes'",
          [tenant.id, conversationId],
        );
        if (rowCount) return false;
        await c.query("INSERT INTO agent_events (tenant_id, conversation_id, kind, detail) VALUES ($1,$2,'resolved','{}')", [tenant.id, conversationId]);
        return true;
      });
      if (!first) return done({ action: "ignored", why: "already resolved" });
      if (!config.learnOnResolve) return done({ action: "resolved", why: "learning is off" });
      return { kind: "learn", conversationId };
    }
  }
  return done({ action: "ignored", why: event });
}

/** Proposes FAQs from a resolved conversation (they wait for approval in the panel). */
async function learn(tenant: Tenant, conversationId: number) {
  const { learnOnce } = await import("../core/learning.js");
  const faqs = await learnOnce(tenant, conversationId);
  return faqs === null ? { action: "resolved", why: "the AI budget is used up" } : { action: "learned", faqs: faqs.length };
}

type Failed = { action: "failed"; retry: boolean; error: string };

/** Nothing can reach a person (no Chatwoot setup, or a day of outage): record it and close the turn. */
async function drop(tenant: Tenant, job: TurnJob, error: string): Promise<Failed> {
  await logEvent(tenant.id, job.conversation_id, "error", { message: `dropped the turn: ${error}`.slice(0, 500), dropped: true });
  await commitTurn(tenant.id, job.conversation_id, { session: null, job });
  forgetClaim(job);
  return { action: "failed", retry: false, error };
}

/**
 * What a failed attempt leads to:
 * - The model provider is down or overloaded: wait it out for 10 minutes without using up attempts.
 * - The provider refuses the account (no credit, bad key, retired model): a person takes it now.
 * - Otherwise retry with backoff, and after the last attempt hand the conversation to a person (giveUp).
 * - The handoff itself failed (Chatwoot is down): keep trying, without using up attempts, for a day (R02).
 */
async function failed(tenant: Tenant, job: TurnJob, channel: Channel | undefined, e: any): Promise<Failed> {
  const error = String(e?.message ?? e);
  console.error(`[${tenant.slug}] turn ${job.conversation_id} failed (attempt ${job.attempts}):`, error);
  await logEvent(tenant.id, job.conversation_id, "error", { message: error.slice(0, 500), attempt: job.attempts }).catch(() => {});
  const retry = async (countAttempt: boolean): Promise<Failed> => {
    await retryLater(job, e, { countAttempt });
    return { action: "failed", retry: true, error };
  };
  try {
    if (job.state?.plan?.fallback) return job.age_seconds < 86_400 ? await retry(false) : await drop(tenant, job, error);
    if (isModelOutage(e) && job.age_seconds < 600) return await retry(false);
    if (job.attempts < config.turnMaxAttempts && !isModelRefusal(e)) return await retry(true);
    if (!channel) return await drop(tenant, job, error);
    const out = await giveUp(tenant, job.conversation_id, job.context, channel, e, job);
    if (out.action === "cancelled") await finishTurn(job);
    return { action: "failed", retry: false, error };
  } catch (e2: any) {
    // The handoff failed too. It is saved: the next attempt continues it.
    await retryLater(job, e2, { countAttempt: false }).catch(() => {});
    return { action: "failed", retry: true, error };
  }
}

/** Runs a claimed turn against Chatwoot: retries on failure and hands off after the last attempt. */
export async function runChatwootTurn(tenant: Tenant, job: TurnJob, client?: Channel): Promise<TurnOutcome | Failed | DraftOutcome> {
  // Decided before any channel exists: a draft never gets one.
  if (observing(tenant) || job.context.observe) return runDraftTurn(tenant, job);
  const release = holdLease(job);
  let channel: Channel | undefined;
  try {
    // Inside the try: a tenant without a bot token gets an error, a retry limit and an end (R22).
    channel = client ?? new ChatwootClient(tenant);
    const finalAttempt = job.attempts >= config.turnMaxAttempts;
    // A turn that kept killing the process never reached its failure handling: a person takes it now (R23).
    const result = job.attempts > config.turnMaxAttempts && !job.state?.plan?.fallback
      ? await giveUp(tenant, job.conversation_id, job.context, channel, new Error(`the turn was interrupted ${job.attempts - 1} times`), job)
      : await (async () => {
        if (!job.state?.plan && job.has_media !== false) await resolveMedia(tenant.id, job.conversation_id, tenant, { finalAttempt });
        return processTurn(tenant, job.conversation_id, job.context, channel!, { job, finalAttempt });
      })();
    if (result.action === "grouped" || result.action === "cancelled") await finishTurn(job);
    return result;
  } catch (e) {
    return await failed(tenant, job, channel, e);
  } finally {
    release();
  }
}

/** The worker's entry point: a turn left behind by a crash, a deploy or a failure. */
export async function runQueuedTurn(job: TurnJob) {
  await runChatwootTurn(await getTenantById(job.tenant_id), job);
}

/** What the bot does with each event: store it, wait for the burst and answer. Exported to test without a server. */
export async function handleEvent(tenant: Tenant, payload: any, client?: Channel): Promise<Record<string, unknown>> {
  const intake = await receive(tenant, payload, client);
  if (intake.kind === "done") return intake.result;
  if (intake.kind === "learn") return learn(tenant, intake.conversationId);
  return answerNow(tenant, intake, client);
}

/** Fast path: the instance that received the message waits out the burst and answers. */
async function answerNow(tenant: Tenant, intake: Extract<Intake, { kind: "turn" }>, client?: Channel): Promise<Record<string, unknown>> {
  if (intake.wait > 0) await sleep(intake.wait * 1000);
  // Shutting down: the turn is safe in the database; another instance, or this one after the deploy, answers it.
  if (isStopping()) return { action: "left_for_worker" };
  const job = await claimTurn(tenant.id, intake.conversationId, intake.version);
  // If null, a newer message postponed the turn (it answers for all of them), or another worker has it.
  return job ? runChatwootTurn(tenant, job, client) : { action: "grouped" };
}

let panelMod: Promise<typeof import("../panel/panel.js")> | undefined;

export function createApp() {
  return createHttpApp(async (req) => {
    if (req.method === "GET" && req.path === "/health") return jsonRes({ ok: true });
    // Ready to take traffic: the database answers and the process is not shutting down. With the queue, for monitoring (R44).
    if (req.method === "GET" && req.path === "/ready") {
      if (isStopping()) return jsonRes({ ok: false, stopping: true }, 503);
      try { return jsonRes({ ok: true, queue: await queueStats() }); } catch { return jsonRes({ ok: false }, 503); }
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
      // Answered after the 200, tracked so a shutdown waits for it.
      if (intake.kind === "turn") inProgress(answerNow(tenant, intake)).catch((e) => console.error(`[${tenant.slug}]`, e));
      if (intake.kind === "learn") inProgress(learn(tenant, intake.conversationId)).catch((e) => console.error(`[${tenant.slug}] learning`, e));
      return jsonRes({ received: true });
    } catch (e) {
      console.error(`[${tenant.slug}]`, e);
      return jsonRes({ error: "server error" }, 500);
    }
  });
}
