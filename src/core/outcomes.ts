import { createHash } from "node:crypto";
import { query, withTx } from "./db.js";
import { validateSchema, type JsonSchema } from "./schema.js";

export type Goal = { goal: string; name: string; active: boolean };
export const GOAL_CODE = /^[a-z][a-z_-]{0,47}$/;
export const GOAL_NAME = /^[\p{L}\p{M}][\p{L}\p{M} &’'()/-]{0,79}$/u;

// These categories can appear in links and in Learn. Never accept a customer note here.
export const OUTCOME_REASONS: Record<string, string> = {
  no_reply: "No reply", no_show: "No-show", cancelled: "Cancelled", price: "Too expensive",
  unavailable: "Unavailable", payment_failed: "Payment failed", wrong_answer: "Wrong answer",
  missing_info: "Missing information", slow_response: "Slow response", unresolved: "Unresolved", other: "Other",
};

export class OutcomeError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export async function saveGoal(tenantId: string, goal: Goal) {
  const name = goal.name.trim();
  if (!GOAL_CODE.test(goal.goal)) throw new OutcomeError("Start the goal code with a letter. Use up to 48 lowercase letters, hyphens or underscores.");
  if (!GOAL_NAME.test(name)) throw new OutcomeError("Use a short goal name with letters and spaces, without personal details.");
  await query(
    `INSERT INTO outcome_goals (tenant_id,goal,name,active) VALUES ($1,$2,$3,$4)
     ON CONFLICT (tenant_id,goal) DO UPDATE SET name=excluded.name, active=excluded.active`,
    [tenantId, goal.goal, name, goal.active],
  );
}

export const listGoals = async (tenantId: string) => (await query<Goal>(
  "SELECT goal,name,active FROM outcome_goals WHERE tenant_id=$1 ORDER BY goal", [tenantId],
)).rows;

type OutcomeInput = {
  id: string; conversation_id: string | number; goal: string;
  status: "pending" | "success" | "failure"; human_minutes: number; reason?: string;
};

const inputSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "goal", "conversation_id", "status", "human_minutes"],
  properties: {
    id: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,190}$" },
    goal: { type: "string", pattern: GOAL_CODE.source },
    conversation_id: { anyOf: [
      { type: "integer", minimum: -2147483648, maximum: 2147483647 },
      { type: "string", minLength: 1, maxLength: 200 },
    ] },
    status: { enum: ["pending", "success", "failure"] },
    reason: { enum: Object.keys(OUTCOME_REASONS) },
    human_minutes: { type: "integer", minimum: 0, maximum: 525600 },
  },
};

const hash = (text: string) => createHash("sha256").update(text).digest();

export async function recordOutcome(tenantId: string, input: unknown, source: "public" | "panel" = "public") {
  const parsed = validateSchema<OutcomeInput>(inputSchema, input);
  if (!parsed.success) throw new OutcomeError("Check the event ID, goal, conversation, status, reason and whole minutes.");
  const { id, conversation_id: ref, goal, status, human_minutes, reason } = parsed.data;
  if (typeof ref === "string" ? !ref.trim() || ref.includes("\0") || !ref.isWellFormed() : ref === 0 || (ref < 0 && source !== "panel")) {
    throw new OutcomeError("Use the original conversation ID.");
  }
  if ((status === "failure") !== Boolean(reason)) throw new OutcomeError("Choose a reason only for a failed outcome.");

  const key = hash(id), fingerprint = hash(JSON.stringify([ref, goal, status, human_minutes, reason]));
  return withTx(async (c) => {
    // A concurrent retry waits for the winner to commit. A rejected event consumes no key.
    const receipt = await c.query(
      `INSERT INTO outcome_receipts (tenant_id,key_hash,request_hash) VALUES ($1,$2,$3)
       ON CONFLICT (tenant_id,key_hash) DO NOTHING`, [tenantId, key, fingerprint]);
    if (!receipt.rowCount) {
      const match = await c.query("SELECT 1 FROM outcome_receipts WHERE tenant_id=$1 AND key_hash=$2 AND request_hash=$3",
        [tenantId, key, fingerprint]);
      if (!match.rowCount) throw new OutcomeError("This event ID was used for another update. Use a new ID.", 409);
      return { result: "duplicate" as const };
    }

    const found = await c.query(
      `SELECT g.goal, m.conversation_id FROM outcome_goals g
       CROSS JOIN LATERAL (SELECT conversation_id FROM messages WHERE tenant_id=$1 AND conversation_id=${typeof ref === "string" ?
          "(SELECT conversation_id FROM channel_conversations WHERE tenant_id=$1 AND channel='api' AND external_id=$3)" : "$3"}
         LIMIT 1) m
       WHERE g.tenant_id=$1 AND g.goal=$2 AND g.active FOR SHARE OF g`, [tenantId, goal, ref]);
    if (!found.rowCount) throw new OutcomeError("Check that the goal is active and the conversation has messages in this workspace.", 404);

    await c.query(
      `INSERT INTO outcomes (tenant_id,goal,conversation_id,status,reason,human_minutes)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (tenant_id,goal,conversation_id) DO UPDATE SET
         status=excluded.status, reason=excluded.reason, human_minutes=excluded.human_minutes, updated_at=clock_timestamp()
       WHERE (outcomes.status,outcomes.reason,outcomes.human_minutes)
         IS DISTINCT FROM (excluded.status,excluded.reason,excluded.human_minutes)`,
      [tenantId, goal, found.rows[0].conversation_id, status, reason, human_minutes]);
    return { result: "recorded" as const };
  });
}

type FailureGroup = { goal: string; name: string; reason: string; count: number; last: Date };

function checkPeriod(days: number) {
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new OutcomeError("Choose a period of 1 to 3,650 days.");
}

/** Aggregated failure reasons per goal for the selected period, without conversation IDs. */
export async function outcomeFailures(tenantId: string, days = 30, limit = 20): Promise<FailureGroup[]> {
  checkPeriod(days);
  return (await query<FailureGroup>(
    `WITH groups AS (
       SELECT goal,reason,count(*)::int AS count,max(updated_at) AS last FROM outcomes
       WHERE tenant_id=$1 AND status='failure' AND updated_at >= now() - make_interval(days => $2)
       GROUP BY goal,reason ORDER BY count DESC,last DESC,goal,reason LIMIT $3
     )
     SELECT f.*,g.name
     FROM groups f JOIN outcome_goals g ON g.tenant_id=$1 AND g.goal=f.goal
     ORDER BY f.count DESC,f.last DESC,f.goal,f.reason`, [tenantId, days, limit],
  )).rows;
}

type Counts = { pending: number; success: number; failure: number; human_minutes: number };
export async function appConversationRef(tenantId: string, id: number) {
  const { rows } = await query<{ external_id: string }>(
    "SELECT external_id FROM channel_conversations WHERE tenant_id=$1 AND conversation_id=$2 AND channel='api'", [tenantId, id]);
  return rows[0]?.external_id;
}
export async function conversationOutcomes(tenantId: string, conversation: number) {
  if (!Number.isInteger(conversation) || conversation < -2147483648 || conversation > 2147483647 || !conversation) return [];
  return (await query<Pick<OutcomeInput, "goal" | "status" | "reason" | "human_minutes">>(
    "SELECT goal,status,reason,human_minutes FROM outcomes WHERE tenant_id=$1 AND conversation_id=$2",
    [tenantId, conversation],
  )).rows;
}

type ReportRow = Goal & { status: OutcomeInput["status"] | null; reason: string | null; cnt: number | null; mins: number | null; last: Date | null };

export async function outcomeReport(tenantId: string, days = 30) {
  checkPeriod(days);
  const { rows } = await query<ReportRow>(
    `SELECT g.goal,g.name,g.active,s.status,s.reason,s.cnt,s.mins,s.last
     FROM outcome_goals g
     LEFT JOIN (
       SELECT goal,status,reason,count(*)::int AS cnt,coalesce(sum(human_minutes),0)::float8 AS mins,max(updated_at) AS last
       FROM outcomes
       WHERE tenant_id=$1 AND updated_at >= now() - make_interval(days => $2)
       GROUP BY goal,status,reason
     ) s ON s.goal=g.goal
     WHERE g.tenant_id=$1
     ORDER BY g.active DESC,g.name,g.goal`, [tenantId, days]);

  const byGoal = new Map<string, Goal & Counts>();
  const failures: FailureGroup[] = [];
  for (const r of rows) {
    let g = byGoal.get(r.goal);
    if (!g) {
      g = { goal: r.goal, name: r.name, active: r.active, pending: 0, success: 0, failure: 0, human_minutes: 0 };
      byGoal.set(r.goal, g);
    }
    if (r.status === "pending") g.pending += r.cnt ?? 0;
    else if (r.status === "success") g.success += r.cnt ?? 0;
    else if (r.status === "failure") {
      const count = r.cnt ?? 0;
      g.failure += count;
      if (r.reason && r.last) failures.push({ goal: r.goal, name: r.name, reason: r.reason, count, last: r.last });
    }
    if (r.mins) g.human_minutes += r.mins;
  }
  failures.sort((a, b) =>
    b.count - a.count || b.last.getTime() - a.last.getTime() ||
    (a.goal < b.goal ? -1 : a.goal > b.goal ? 1 : a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));

  return {
    days,
    goals: [...byGoal.values()].map((g) => ({
      ...g,
      close_rate: g.success + g.failure ? g.success / (g.success + g.failure) : null,
      closes_per_human_hour: g.human_minutes ? 60 * g.success / g.human_minutes : null,
    })),
    failures: failures.slice(0, 20),
  };
}
