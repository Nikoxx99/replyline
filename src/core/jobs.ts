// Durable turns: one pending turn per conversation, stored in Postgres.
// - A customer message creates the turn or postpones it (that is how bursts are grouped).
// - The instance that received the webhook usually answers it right away (fast path).
// - A poller in every instance picks up turns left behind by a crash, a deploy or a failure, with retries.
// - Claims are leases (locked_until), so a dead worker never blocks a conversation for long.
// No Redis and no queue service: Postgres is already there.
import { query } from "./db.js";
import { config } from "./config.js";

export type TurnContext = {
  inbox_id?: number;
  channel?: string;
  /** Whether menus go out as buttons; by default it depends on the channel. */
  buttons?: boolean;
  labels?: string[];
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
};

const COLUMNS = "tenant_id, conversation_id, version, attempts, context";

/** Creates the conversation's turn, or postpones it when a newer message arrives. Returns its version. */
export async function scheduleTurn(tenantId: string, conversationId: number, delaySeconds: number, context: TurnContext): Promise<number> {
  const { rows } = await query<{ version: number }>(
    `INSERT INTO turn_jobs (tenant_id, conversation_id, run_at, context)
     VALUES ($1, $2, now() + make_interval(secs => $3), $4)
     ON CONFLICT (tenant_id, conversation_id) DO UPDATE
       SET run_at = EXCLUDED.run_at, context = EXCLUDED.context, version = turn_jobs.version + 1, attempts = 0, last_error = NULL
     RETURNING version`,
    [tenantId, conversationId, delaySeconds, JSON.stringify(context)],
  );
  return rows[0].version;
}

/** Claims this exact version of a turn (the webhook's fast path). Null when a newer message postponed it or someone else has it. */
export async function claimTurn(tenantId: string, conversationId: number, version: number): Promise<TurnJob | null> {
  const { rows } = await query<TurnJob>(
    `UPDATE turn_jobs SET locked_until = now() + make_interval(secs => $4), attempts = attempts + 1
     WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3 AND (locked_until IS NULL OR locked_until < now())
     RETURNING ${COLUMNS}`,
    [tenantId, conversationId, version, config.turnLeaseSeconds],
  );
  return rows[0] ?? null;
}

/**
 * Claims turns that are due and free. The grace period leaves fresh turns to the instance that received them.
 * SKIP LOCKED lets many instances poll at once without taking the same turn.
 */
export async function claimDueTurns(limit: number, graceSeconds = 2): Promise<TurnJob[]> {
  if (limit <= 0) return [];
  const { rows } = await query<TurnJob>(
    `UPDATE turn_jobs j SET locked_until = now() + make_interval(secs => $2), attempts = j.attempts + 1
     FROM (
       SELECT tenant_id, conversation_id FROM turn_jobs
       WHERE run_at <= now() - make_interval(secs => $3) AND (locked_until IS NULL OR locked_until < now())
       ORDER BY run_at LIMIT $1 FOR UPDATE SKIP LOCKED
     ) due
     WHERE j.tenant_id = due.tenant_id AND j.conversation_id = due.conversation_id
     RETURNING ${COLUMNS.split(", ").map((c) => `j.${c}`).join(", ")}`,
    [limit, config.turnLeaseSeconds, graceSeconds],
  );
  return rows;
}

/** The turn is done. If a newer message arrived meanwhile, the turn stays for it. */
export async function finishTurn(job: TurnJob) {
  const { rowCount } = await query(
    "DELETE FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3",
    [job.tenant_id, job.conversation_id, job.version],
  );
  if (!rowCount) {
    await query("UPDATE turn_jobs SET locked_until=NULL WHERE tenant_id=$1 AND conversation_id=$2", [job.tenant_id, job.conversation_id]);
  }
}

/** Seconds to wait before the next attempt: 5 s, 30 s, 2 min... */
export const backoffSeconds = (attempts: number) => [5, 30, 120, 600][Math.min(attempts - 1, 3)] ?? 600;

/** The turn failed. Returns "retry" (scheduled again) or "give_up" (the caller hands the conversation to a person). */
export async function failTurn(job: TurnJob, error: unknown): Promise<"retry" | "give_up"> {
  const message = String((error as any)?.message ?? error).slice(0, 1000);
  if (job.attempts >= config.turnMaxAttempts) {
    await query(
      "DELETE FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3",
      [job.tenant_id, job.conversation_id, job.version],
    );
    return "give_up";
  }
  await query(
    `UPDATE turn_jobs SET locked_until=NULL, last_error=$4, run_at = now() + make_interval(secs => $5)
     WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3`,
    [job.tenant_id, job.conversation_id, job.version, message, backoffSeconds(job.attempts)],
  );
  return "retry";
}

/** A person took the conversation, or it was resolved: nothing left for the bot to answer. */
export async function cancelTurn(tenantId: string, conversationId: number) {
  await query("DELETE FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2", [tenantId, conversationId]);
}

export type TurnQueueStats = { pending: number; retrying: number; oldest_seconds: number | null };

export async function turnQueueStats(tenantId?: string): Promise<TurnQueueStats> {
  const { rows } = await query<TurnQueueStats>(
    `SELECT count(*)::int AS pending, count(*) FILTER (WHERE last_error IS NOT NULL)::int AS retrying,
       extract(epoch FROM now() - min(created_at))::int AS oldest_seconds
     FROM turn_jobs WHERE ($1::uuid IS NULL OR tenant_id = $1)`,
    [tenantId ?? null],
  );
  return rows[0];
}

/** Polls for due turns and runs them with bounded concurrency. `stop()` waits for the turns in progress. */
export function startTurnWorker(run: (job: TurnJob) => Promise<void>, opts = { pollMs: config.workerPollMs, concurrency: config.workerConcurrency }) {
  const running = new Set<Promise<void>>();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const tick = async () => {
    if (stopped) return;
    try {
      const jobs = await claimDueTurns(opts.concurrency - running.size);
      for (const job of jobs) {
        const p = run(job).catch((e) => console.error("[worker]", e)).finally(() => running.delete(p));
        running.add(p);
      }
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
      await Promise.race([Promise.allSettled([...running]), new Promise((ok) => setTimeout(ok, timeoutMs))]);
    },
    get busy() {
      return running.size;
    },
  };
}
