// Durable turns: one pending turn per conversation in Postgres, claimed with leases and SKIP LOCKED.
import { query } from "./db.js";
import { config } from "./config.js";

export type TurnContext = {
  inbox_id?: number;
  channel?: string;
  buttons?: boolean;
  labels?: string[];
  attributes?: Record<string, unknown>;
  contact?: { id?: number; name?: string; email?: string; phone?: string };
};

export type TurnJob = {
  tenant_id: string;
  conversation_id: number;
  version: number;
  attempts: number;
  context: TurnContext;
  has_media?: boolean;
};

const HAS_MEDIA = "EXISTS(SELECT 1 FROM messages m WHERE m.tenant_id=j.tenant_id AND m.conversation_id=j.conversation_id AND m.attachments IS NOT NULL) AS has_media";
const RET = `j.tenant_id, j.conversation_id, j.version, j.attempts, j.context, ${HAS_MEDIA}`;

export async function claimTurn(tenantId: string, conversationId: number, version: number): Promise<TurnJob | null> {
  const { rows } = await query<TurnJob>(
    `UPDATE turn_jobs j SET locked_until = now() + make_interval(secs => $4), attempts = attempts + 1
     WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3 AND (locked_until IS NULL OR locked_until < now())
     RETURNING ${RET}`,
    [tenantId, conversationId, version, config.turnLeaseSeconds],
  );
  return rows[0] ?? null;
}

export async function claimDueTurns(limit: number, graceSeconds = 2): Promise<TurnJob[]> {
  if (limit <= 0) return [];
  return (await query<TurnJob>(
    `UPDATE turn_jobs j SET locked_until = now() + make_interval(secs => $2), attempts = j.attempts + 1
     FROM (
       SELECT tenant_id, conversation_id FROM turn_jobs
       WHERE run_at <= now() - make_interval(secs => $3) AND (locked_until IS NULL OR locked_until < now())
       ORDER BY run_at LIMIT $1 FOR UPDATE SKIP LOCKED
     ) due
     WHERE j.tenant_id = due.tenant_id AND j.conversation_id = due.conversation_id
     RETURNING ${RET}`,
    [limit, config.turnLeaseSeconds, graceSeconds],
  )).rows;
}

export const finishTurn = (job: TurnJob) =>
  query(
    `WITH del AS (DELETE FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3 RETURNING 1)
     UPDATE turn_jobs SET locked_until=NULL WHERE tenant_id=$1 AND conversation_id=$2 AND NOT EXISTS (SELECT 1 FROM del)`,
    [job.tenant_id, job.conversation_id, job.version],
  );

export const backoffSeconds = (attempts: number) => [5, 30, 120, 600][Math.min(attempts - 1, 3)] ?? 600;

export async function failTurn(job: TurnJob, error: unknown): Promise<"retry" | "give_up"> {
  if (job.attempts >= config.turnMaxAttempts) {
    await query("DELETE FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3",
      [job.tenant_id, job.conversation_id, job.version]);
    return "give_up";
  }
  const message = String((error as any)?.message ?? error).slice(0, 1000);
  await query(
    `UPDATE turn_jobs SET locked_until=NULL, last_error=$4, run_at = now() + make_interval(secs => $5)
     WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3`,
    [job.tenant_id, job.conversation_id, job.version, message, backoffSeconds(job.attempts)],
  );
  return "retry";
}

export const cancelTurn = (tenantId: string, conversationId: number) =>
  query("DELETE FROM turn_jobs WHERE tenant_id=$1 AND conversation_id=$2", [tenantId, conversationId]);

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
      }
    } catch (e) {
      console.error("[worker] poll failed:", (e as Error).message);
    }
    if (!stopped) timer = setTimeout(tick, opts.pollMs);
  };
  timer = setTimeout(tick, opts.pollMs);
  return {
    async stop(timeoutMs = 25_000) {
      stopped = true;
      clearTimeout(timer);
      await Promise.race([Promise.allSettled([...running]), new Promise((ok) => setTimeout(ok, timeoutMs))]);
    },
    get busy() { return running.size; },
  };
}
