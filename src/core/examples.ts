import { createHash } from "node:crypto";
import { query, withTx } from "./db.js";
import { clean } from "./conversations.js";
import { redact } from "./redact.js";

export const exampleStates = ["pending", "training", "evaluation", "rejected"] as const;
export type ExampleState = typeof exampleStates[number];
export type Pair = { question: string; answer: string; thread?: string };
type Source = "conversation" | "chatwoot" | "import" | "manual";
type Example = Pair & { id: string; source: Source; status: ExampleState; created_at: Date; split: ExampleState | null };
export class ExampleError extends Error {}

const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const key = (...s: string[]) => createHash("sha256").update(JSON.stringify(s)).digest("hex");

export function maskExample(input: unknown) {
  if (typeof input !== "string" || !input.trim() || input.length > 2000)
    throw new ExampleError("Use 1 to 2,000 characters for each message.");
  const text = redact(clean(input).trim().replace(/(?:https?:\/\/|www\.)\S+/gi, "[link]"))
    .replace(/\d{5,}/g, "[number]");
  if (!text) throw new ExampleError("Enter both messages.");
  return text;
}

export function parsePairs(input: unknown): Pair[] {
  if (!Array.isArray(input) || input.length > 1000) throw new ExampleError("Supply an array of up to 1,000 examples.");
  return input.map((p) => {
    if (!p || (p.thread !== undefined && (typeof p.thread !== "string" || !p.thread.trim() || p.thread.length > 200)))
      throw new ExampleError("Use a short anonymous thread reference.");
    return { question: maskExample(p.question), answer: maskExample(p.answer), thread: p.thread };
  });
}

/** Adjacent public turns only. Unknown authors, attachments and bots interrupt the pair. */
export type Turn = { role: string; content: string; at: number; thread: string };
export function selectPairs(turns: Turn[]): Pair[] {
  const pairs: Pair[] = [];
  for (let i = 1; i < turns.length; i++) {
    const q = turns[i - 1], a = turns[i];
    if (q.role !== "customer" || a.role !== "human" || q.thread !== a.thread ||
        !(a.at >= q.at && a.at - q.at <= 86_400_000)) continue;
    const question = q.content.trim(), answer = a.content.trim();
    if (question.length < 10 || answer.length < 20 || question.length > 2000 || answer.length > 2000 ||
        !/\p{L}/u.test(question) || !/\p{L}/u.test(answer)) continue;
    pairs.push({ question, answer, thread: q.thread });
  }
  return pairs;
}

export async function recentPairs(tenantId: string) {
  const { rows } = await query<{ role: string; content: string; created_at: Date; conversation_id: number }>(
    `SELECT * FROM (SELECT role, left(content,2001) AS content, created_at, conversation_id, id FROM messages
      WHERE tenant_id=$1 ORDER BY id DESC LIMIT 2000) recent ORDER BY conversation_id, id`, [tenantId]);
  return selectPairs(rows.map((m) => ({ ...m, at: m.created_at.getTime(), thread: String(m.conversation_id) })));
}

export async function queueExamples(tenantId: string, source: Source, input: unknown, dryRun = false) {
  const pairs = parsePairs(input);
  const items = pairs.map(({ question, answer, thread }) => ({
    question, answer, fingerprint: key(tenantId, normalize(question), normalize(answer)),
    thread_key: thread ? key(tenantId, source === "import" ? "import" : "conversation", thread.trim()) : null,
  }));
  const candidates = `WITH candidates AS (
    SELECT DISTINCT ON (fingerprint) * FROM jsonb_to_recordset($2::jsonb)
      AS x(question text,answer text,fingerprint text,thread_key text)
    WHERE NOT EXISTS (SELECT 1 FROM examples e WHERE e.tenant_id=$1 AND e.fingerprint=x.fingerprint)
    ORDER BY fingerprint,thread_key)`;
  const result = dryRun
    ? await query(candidates + " SELECT fingerprint FROM candidates", [tenantId, JSON.stringify(items)])
    : await query(candidates + ` INSERT INTO examples(tenant_id,source,question,answer,fingerprint,thread_key)
        SELECT $1,$3,question,answer,fingerprint,thread_key FROM candidates
        ON CONFLICT (tenant_id,fingerprint) DO NOTHING`, [tenantId, JSON.stringify(items), source]);
  const count = result.rowCount ?? 0;
  return { candidates: pairs.length, duplicates: pairs.length - count, new: count, queued: dryRun ? 0 : count };
}

export async function listExamples(tenantId: string, status: string, search = "", offset = 0) {
  if (!exampleStates.some(s => s === status)) throw new ExampleError("Choose pending, training, evaluation or rejected.");
  const counts = await query<{status: ExampleState; n: number}>(
    "SELECT status,count(*)::int n FROM examples WHERE tenant_id=$1 GROUP BY status", [tenantId]);
  const { rows } = await query<Example>(
    `SELECT e.id,e.question,e.answer,e.source,e.status,e.created_at,
       (SELECT s.status FROM examples s WHERE s.tenant_id=$1 AND s.thread_key=e.thread_key
          AND s.status IN ('training','evaluation') LIMIT 1) AS split
     FROM examples e WHERE e.tenant_id=$1 AND e.status=$2
       AND ($3='' OR strpos(lower(e.question || ' ' || e.answer),lower($3))>0)
     ORDER BY e.created_at,e.id LIMIT 21 OFFSET $4`, [tenantId,status,search,offset]);
  return { counts: Object.fromEntries(counts.rows.map(r => [r.status,r.n])), items: rows.slice(0,20), more: rows.length > 20 };
}

export async function reviewExample(tenantId: string, id: string, action: string, edits: Partial<Pair>, by: "cli" | "panel") {
  if (!["training","evaluation","rejected"].includes(action) || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    throw new ExampleError("Choose an example and a review action.");
  try {
    await withTx(async c => {
      // Serialize the split decision across different examples from the same conversation.
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["examples:" + tenantId]);
      const { rows: [row] } = await c.query("SELECT question,answer,thread_key FROM examples WHERE tenant_id=$1 AND id=$2 AND status='pending' FOR UPDATE", [tenantId,id]);
      if (!row) throw new ExampleError("This example is no longer pending.");
      const reject = action === "rejected";
      if (!reject && row.thread_key && (await c.query(
        "SELECT 1 FROM examples WHERE tenant_id=$1 AND thread_key=$2 AND status IN ('training','evaluation') AND status<>$3 LIMIT 1",
        [tenantId,row.thread_key,action])).rowCount) throw new ExampleError("Keep this conversation in one set.");
      const question = reject ? "" : maskExample(edits.question ?? row.question);
      const answer = reject ? "" : maskExample(edits.answer ?? row.answer);
      await c.query(`UPDATE examples SET status=$3,question=$4,answer=$5,reviewed_at=now(),reviewed_by=$6,question_key=$7
        WHERE tenant_id=$1 AND id=$2`, [tenantId,id,action,question,answer,by,reject ? null : key(tenantId,normalize(question))]);
    });
  } catch (e: any) {
    if (e.code === "23505") throw new ExampleError("This question is already approved. Make the context specific or reject the duplicate.");
    throw e;
  }
}

export async function exportExamples(tenantId: string, split: string) {
  if (split !== "training" && split !== "evaluation") throw new ExampleError("Choose training or evaluation.");
  return (await query<Pair>("SELECT question,answer FROM examples WHERE tenant_id=$1 AND status=$2 ORDER BY reviewed_at,id", [tenantId,split])).rows;
}
