// Durable turns: one pending turn per conversation, stored in Postgres.
// - A customer message creates the turn or postpones it (that is how bursts are grouped), up to a limit.
// - The instance that received the webhook usually answers it right away (fast path).
// - A poller in every instance picks up turns left behind by a crash, a deploy or a failure, with retries.
// - Claims are leases (locked_until) renewed while the turn runs, so a dead worker never blocks a conversation
//   for long and a slow one is never claimed twice. Each claim gets its own id (claimed_by): whoever holds an
//   older claim can no longer finish, fail or deliver the turn.
// - Versions come from a sequence and never repeat, so a turn deleted and created again is a different turn.
// - The turn's progress lives in `state` (its plan, what was delivered, tool results), so a retry continues
//   where the last attempt stopped instead of starting over.
// No Redis and no queue service: Postgres is already there.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { query } from "./db.js";
import { config } from "./config.js";
import { toJson } from "./conversations.js";
import type { Tenant } from "./tenants.js";

export type TurnContext = {
  inbox_id?: number;
  channel?: string;
  /** Whether menus go out as buttons; by default it depends on the channel. */
  buttons?: boolean;
  labels?: string[];
  /** A person has the conversation: only a flow whose triggers work with a person may answer. */
  only_triggers?: boolean;
  /** The message arrived while Replyline only observed: it gets a draft, even if the tenant goes live before it runs. */
  observe?: boolean;
  /** The conversation's custom attributes when the webhook arrived. */
  attributes?: Record<string, unknown>;
  contact?: { id?: number; name?: string; email?: string; phone?: string };
};

export type TurnJob = {
  tenant_id: string;
  conversation_id: number;
  version: number;
  attempts: number;
  context: TurnContext;
  claimed_by: string;
  state: TurnState | null;
  /** Seconds since the turn was created (its first unanswered message). */
  age_seconds: number;
  has_media?: boolean;
};

/** One thing to deliver, in order. A handoff is a status change, a message, routing and a note. */
export type Delivery =
  | { kind: "message"; text: string; items?: { title: string; value: string }[]; bestEffort?: boolean }
  | { kind: "effects"; effects: unknown[] }
  | { kind: "open" }
  | { kind: "note"; text: string };

/** A computed answer, saved before anything is sent. A retry delivers it again from where it stopped. */
export type TurnPlan = {
  id: string;
  /** The turn version the plan answers. Messages that arrived after it get their own turn once it is delivered. */
  version?: number;
  deliveries: Delivery[];
  /** What to store once everything was delivered (see commitTurn). */
  commit: Record<string, unknown>;
  /** What the turn returns once delivered. */
  result: Record<string, unknown>;
  /** The plan hands the conversation to a person: the status change it causes must not cancel it (R08). */
  handoff?: boolean;
  /** The last resort after every attempt failed: it keeps trying, without using up attempts, until a person has it. */
  fallback?: boolean;
};

export type TurnState = {
  plan?: TurnPlan;
  /** The delivery in progress: the ones before it are done; this one may or may not have arrived. */
  next?: number | null;
  /** Deliveries the channel confirmed, as "<plan id>:<index>" (Chatwoot reports the bot's own messages back). */
  receipts?: string[];
  /** Results of tool calls that change data, by call key, so a retry never makes them twice (R14). */
  tools?: Record<string, string>;
  /** A stable id for this turn's Idempotency-Key headers. */
  scope?: string;
};

/** Seconds to wait to group a burst: the tenant setting, or BURST_SECONDS. */
export const burstSecondsFor = (tenant: Pick<Tenant, "settings">) => {
  const own = tenant.settings?.burst_seconds;
  return own !== undefined && Number.isFinite(Number(own)) ? Number(own) : config.burstSeconds;
};

const HAS_MEDIA = "EXISTS(SELECT 1 FROM messages m WHERE m.tenant_id=j.tenant_id AND m.conversation_id=j.conversation_id AND m.attachments IS NOT NULL) AS has_media";
const RET = `j.tenant_id, j.conversation_id, j.version, j.attempts, j.context, j.claimed_by, j.state,
  extract(epoch FROM now() - j.created_at)::float AS age_seconds, ${HAS_MEDIA}`;

/** Claims made by this process and not finished yet, so a shutdown can give them back. */
const mine = new Set<string>();
const track = (jobs: TurnJob[]) => {
  for (const j of jobs) mine.add(j.claimed_by);
  return jobs;
};

/** Claims this exact version of a turn (the webhook's fast path). Null when a newer message postponed it or someone else has it. */
export async function claimTurn(tenantId: string, conversationId: number, version: number): Promise<TurnJob | null> {
  const { rows } = await query<TurnJob>(
    `UPDATE turn_jobs j SET locked_until = now() + make_interval(secs => $4), attempts = attempts + 1, claimed_by = $5
     WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3 AND (locked_until IS NULL OR locked_until < now())
     RETURNING ${RET}`,
    [tenantId, conversationId, version, config.turnLeaseSeconds, randomUUID()],
  );
  return track(rows)[0] ?? null;
}

/**
 * Claims turns that are due and free. The grace period leaves fresh turns to the instance that received them.
 * SKIP LOCKED lets many instances poll at once without taking the same turn.
 */
export async function claimDueTurns(limit: number, graceSeconds = 2): Promise<TurnJob[]> {
  if (limit <= 0) return [];
  return track((await query<TurnJob>(
    `UPDATE turn_jobs j SET locked_until = now() + make_interval(secs => $2), attempts = j.attempts + 1, claimed_by = gen_random_uuid()
     FROM (
       SELECT tenant_id, conversation_id FROM turn_jobs
       WHERE run_at <= now() - make_interval(secs => $3) AND (locked_until IS NULL OR locked_until < now())
       ORDER BY run_at LIMIT $1 FOR UPDATE SKIP LOCKED
     ) due
     WHERE j.tenant_id = due.tenant_id AND j.conversation_id = due.conversation_id
     RETURNING ${RET}`,
    [limit, config.turnLeaseSeconds, graceSeconds],
  )).rows);
}

/** Whether this claim still owns the turn: false once a person took over, or another claim replaced it. */
export async function stillClaimed(job: TurnJob): Promise<boolean> {
  const { rowCount } = await query(
    "SELECT 1 FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2 AND claimed_by=$3", [job.tenant_id, job.conversation_id, job.claimed_by]);
  return (rowCount ?? 0) > 0;
}

/** Keeps the lease while the turn runs (R27): a slow turn is never claimed by a second worker. */
export function holdLease(job: TurnJob): () => void {
  const every = Math.max(200, (config.turnLeaseSeconds * 1000) / 3);
  const timer = setInterval(() => {
    void query(
      "UPDATE turn_jobs SET locked_until = now() + make_interval(secs => $4) WHERE tenant_id=$1 AND conversation_id=$2 AND claimed_by=$3",
      [job.tenant_id, job.conversation_id, job.claimed_by, config.turnLeaseSeconds],
    ).catch(() => {});
  }, every);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Merges keys into the turn's state, only while this claim holds it. False when it no longer does: a person took
 * the conversation, it was resolved, or another worker has the turn. Receipts are written by the webhook alone.
 */
export async function saveState(job: TurnJob, patch: Omit<TurnState, "receipts">): Promise<boolean> {
  const { rowCount } = await query(
    "UPDATE turn_jobs SET state = coalesce(state, '{}'::jsonb) || $4::jsonb WHERE tenant_id=$1 AND conversation_id=$2 AND claimed_by=$3",
    [job.tenant_id, job.conversation_id, job.claimed_by, toJson(patch)],
  );
  job.state = { ...(job.state ?? {}), ...patch };
  return (rowCount ?? 0) > 0;
}

/** Reads the turn's state again (receipts arrive through webhooks while the turn waits for its retry). */
export async function loadState(job: TurnJob): Promise<TurnState> {
  const { rows } = await query<{ state: TurnState | null }>(
    "SELECT state FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2 AND claimed_by=$3", [job.tenant_id, job.conversation_id, job.claimed_by]);
  return (job.state = rows[0]?.state ?? job.state ?? {});
}

/** The channel reported a message the bot sent: `ref` ("<plan id>:<index>") arrived. */
export const recordReceipt = (tenantId: string, conversationId: number, ref: string) =>
  query(
    `UPDATE turn_jobs SET state = jsonb_set(state, '{receipts}', coalesce(state->'receipts', '[]'::jsonb) || to_jsonb($3::text))
     WHERE tenant_id=$1 AND conversation_id=$2 AND state->'plan'->>'id' = split_part($3, ':', 1)`,
    [tenantId, conversationId, ref],
  );

/**
 * The turn is done. If a newer message arrived meanwhile (version bumped), the row stays for it: unlocked,
 * with a clean state, because the plan was for the older messages.
 */
export async function finishTurn(job: TurnJob) {
  forgetClaim(job);
  await query(
    `WITH del AS (DELETE FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3 AND claimed_by=$4 RETURNING 1)
     UPDATE turn_jobs SET locked_until=NULL, claimed_by=NULL, state=NULL
     WHERE tenant_id=$1 AND conversation_id=$2 AND claimed_by=$4 AND NOT EXISTS (SELECT 1 FROM del)`,
    [job.tenant_id, job.conversation_id, job.version, job.claimed_by],
  );
}

/** The claim ended (commitTurn finished the turn in its own statement). */
export const forgetClaim = (job: TurnJob) => void mine.delete(job.claimed_by);

/** Seconds to wait before the next attempt: 5 s, 30 s, 2 min, then 5 min. */
export const backoffSeconds = (attempts: number) => [5, 30, 120, 300][Math.min(Math.max(attempts, 1) - 1, 3)];

/**
 * Schedules the next attempt and gives the turn back. It matches the claim, not the version: a turn that failed
 * while the customer wrote again is released at once for the backoff, not held until its lease ends (R20).
 * `countAttempt: false` is for outages (the channel or the model is down): they wait without using up attempts.
 */
export async function retryLater(job: TurnJob, error: unknown, opts: { countAttempt: boolean }) {
  mine.delete(job.claimed_by);
  const message = String((error as any)?.message ?? error).slice(0, 1000);
  const wait = opts.countAttempt ? backoffSeconds(job.attempts) : Math.min(backoffSeconds(job.attempts + 1), 120);
  await query(
    `UPDATE turn_jobs SET locked_until=NULL, claimed_by=NULL, last_error=$4, run_at = now() + make_interval(secs => $5),
       attempts = CASE WHEN $6::bool THEN attempts ELSE greatest(attempts - 1, 0) END
     WHERE tenant_id=$1 AND conversation_id=$2 AND claimed_by=$3`,
    [job.tenant_id, job.conversation_id, job.claimed_by, message, wait, opts.countAttempt],
  );
}

/**
 * A person took the conversation, or it was resolved: nothing left for the bot to answer.
 * A turn in the middle of handing the conversation over is kept: the status change may be its own (R08).
 */
export const cancelTurn = (tenantId: string, conversationId: number) =>
  query("DELETE FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2 AND NOT coalesce((state->'plan'->>'handoff')::bool, false)",
    [tenantId, conversationId]);

/** Gives back every turn this process still holds, so another instance takes them at once after a deploy. */
export async function releaseMine() {
  if (!mine.size) return;
  const ids = [...mine];
  mine.clear();
  await query("UPDATE turn_jobs SET locked_until=NULL, claimed_by=NULL WHERE claimed_by = ANY($1::uuid[])", [ids]).catch(() => {});
}

// ---------------- in-flight work, for graceful shutdowns ----------------

const inFlight = new Set<Promise<unknown>>();
let stopping = false;

/** Tracks a turn or a request in progress, so a shutdown waits for it. */
export function inProgress<T>(p: Promise<T>): Promise<T> {
  inFlight.add(p);
  void p.catch(() => {}).finally(() => inFlight.delete(p));
  return p;
}

/** Set when the process is shutting down: no new turn starts here; the worker of another instance takes it. */
export const isStopping = () => stopping;
export const startStopping = () => { stopping = true; };

/** Waits for the work in progress, up to `ms`. */
export const drained = (ms: number) =>
  Promise.race([Promise.allSettled([...inFlight]), sleep(ms, undefined, { ref: false })]);

/** What the queue looks like, for /ready and monitoring. */
export async function queueStats() {
  const { rows: [r] } = await query<{ pending: number; running: number; retrying: number; oldest_seconds: number | null }>(
    `SELECT count(*)::int AS pending,
       count(*) FILTER (WHERE locked_until > now())::int AS running,
       count(*) FILTER (WHERE last_error IS NOT NULL)::int AS retrying,
       extract(epoch FROM now() - min(created_at))::int AS oldest_seconds
     FROM turn_jobs`,
  );
  return { ...r, last_poll: lastPoll ? new Date(lastPoll).toISOString() : null, in_progress: inFlight.size, stopping };
}

let lastPoll = 0;

/** Polls for due turns and runs them with bounded concurrency. `stop()` waits for the turns in progress. */
export function startTurnWorker(run: (job: TurnJob) => Promise<void>, opts = { pollMs: config.workerPollMs, concurrency: config.workerConcurrency }) {
  const running = new Set<Promise<void>>();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    if (stopped) return;
    try {
      for (const job of await claimDueTurns(opts.concurrency - running.size)) {
        const p = run(job).catch((e) => console.error("[worker]", e)).finally(() => running.delete(p));
        running.add(p);
        inProgress(p);
      }
      lastPoll = Date.now();
    } catch (e) {
      console.error("[worker] poll failed:", (e as Error).message);
    }
    if (!stopped) timer = setTimeout(tick, opts.pollMs);
  };
  timer = setTimeout(tick, opts.pollMs);
  return {
    /** Stops polling and waits for the turns in progress (up to `timeoutMs`). */
    async stop(timeoutMs = 25_000) {
      stopped = true;
      clearTimeout(timer);
      await Promise.race([Promise.allSettled([...running]), sleep(timeoutMs, undefined, { ref: false })]);
    },
    get busy() { return running.size; },
  };
}
