import { createHash, randomInt } from "node:crypto";
import { query } from "./db.js";
import type { Draft } from "./drafts.js";
import { ExampleError, maskExample } from "./examples.js";
import { assess, DIMENSIONS, ISSUES, preferencePairs, type Assessment, type Rating, type ReviewInput } from "./rubric.js";

export type FeedbackSource = "drafts" | "bot" | "comparisons";
/** "unscored": reviewed before scores existed, with a verdict and nothing else. */
export type FeedbackView = "pending" | "reviewed" | "unscored";
type Candidate = Partial<Draft> & { label: string; text: string };
export type Line = { role: "customer" | "bot" | "human"; text: string };
export type Item = {
  id: string; created_at: Date; question: string | null; candidates: Candidate[];
  ratings: Rating[] | null; assessment: Assessment | null; revision: number; previous: boolean; shortened: boolean;
  /** What had been said before this message, oldest first. */
  context: Line[];
  /** What a person of the team answered. `direct` is false when the customer wrote again before it. */
  staff: { text: string; direct: boolean } | null;
  evaluation?: boolean; provenance?: Record<string, unknown>;
};

const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

export async function importComparisons(tenantId: string, input: unknown, dryRun = false) {
  if (!Array.isArray(input) || !input.length || input.length > 1000)
    throw new ExampleError("Supply 1 to 1,000 comparisons.");
  const pairs = input.map(p => {
    if (!Array.isArray(p?.candidates) || p.candidates.length !== 2)
      throw new ExampleError("Supply two labeled replies per comparison.");
    const question = maskExample(p.question);
    const candidates: Candidate[] = p.candidates.map((c: Partial<Candidate>) => ({
      label: maskExample(c?.label), text: maskExample(c?.text),
    }));
    if (candidates.some(c => c.label.length > 80) || normalize(candidates[0].label) === normalize(candidates[1].label))
      throw new ExampleError("Use distinct labels of up to 80 characters.");
    const canonical = candidates.map(c => JSON.stringify([normalize(c.label), normalize(c.text)])).sort();
    const fingerprint = createHash("sha256").update(JSON.stringify([tenantId, normalize(question), canonical])).digest("hex");
    if (randomInt(2)) candidates.reverse();
    return { question, candidates, fingerprint };
  });
  const sql = `WITH batch AS (
    SELECT DISTINCT ON (fingerprint) * FROM jsonb_to_recordset($2::jsonb)
      AS t(question text,candidates jsonb,fingerprint text)
    WHERE NOT EXISTS (SELECT 1 FROM reply_feedback f WHERE f.tenant_id=$1 AND f.fingerprint=t.fingerprint)
  ) `;
  const r = await query(sql + (dryRun ? "SELECT fingerprint FROM batch" :
    `INSERT INTO reply_feedback(tenant_id,question,candidates,fingerprint)
     SELECT $1,question,candidates,fingerprint FROM batch ON CONFLICT (tenant_id,fingerprint) DO NOTHING`),
    [tenantId, JSON.stringify(pairs)]);
  const count = r.rowCount ?? 0;
  return { new: count, duplicates: pairs.length - count, queued: dryRun ? 0 : count };
}

const live = `FROM messages m LEFT JOIN reply_feedback f ON f.tenant_id=m.tenant_id AND f.message_id=m.id
  WHERE m.tenant_id=$1 AND m.role='bot' AND btrim(m.content)<>''`;
const from: Record<FeedbackSource, string> = {
  bot: live,
  comparisons: "FROM reply_feedback f WHERE f.tenant_id=$1 AND f.message_id IS NULL",
  drafts: "FROM reply_drafts f WHERE f.tenant_id=$1",
};
const views: Record<FeedbackView, string> = {
  pending: " AND f.ratings IS NULL",
  reviewed: " AND f.ratings IS NOT NULL",
  unscored: " AND f.ratings IS NOT NULL AND NOT f.ratings->0 ? 'score'",
};

/** The customer's burst that `b` answered, as one text. */
const burst = `(SELECT left(string_agg(left(p.content,2001), E'\\n' ORDER BY u.ord),2001)
  FROM unnest(b.reply_to_ids) WITH ORDINALITY AS u(id,ord)
  JOIN messages p ON p.tenant_id=$1 AND p.conversation_id=b.conversation_id AND p.id=u.id AND p.role='customer')`;
const lines = (where: string) => `(SELECT coalesce(jsonb_agg(jsonb_build_object('role',c.role,'text',c.content) ORDER BY c.id),'[]'::jsonb)
  FROM (SELECT p.id,p.role,left(p.content,2000) AS content FROM messages p
    WHERE p.tenant_id=$1 AND p.conversation_id=b.conversation_id AND btrim(p.content)<>'' AND ${where} ORDER BY p.id DESC LIMIT 12) c)`;
// The first run of messages a person wrote after the burst, up to the customer's next message.
const staff = `(SELECT jsonb_build_object('text',left(string_agg(h.content, E'\\n' ORDER BY h.id),2001),
    'direct',NOT EXISTS (SELECT 1 FROM messages c WHERE c.tenant_id=$1 AND c.conversation_id=b.conversation_id
      AND c.role='customer' AND c.id>b.last_id AND c.id<min(h.id)))
  FROM messages h WHERE h.tenant_id=$1 AND h.conversation_id=b.conversation_id AND h.role='human' AND h.id>b.last_id
    AND h.id<coalesce((SELECT min(c.id) FROM messages c WHERE c.tenant_id=$1 AND c.conversation_id=b.conversation_id AND c.role='customer'
      AND c.id>(SELECT min(s.id) FROM messages s WHERE s.tenant_id=$1 AND s.conversation_id=b.conversation_id AND s.role='human' AND s.id>b.last_id)),
      9223372036854775807)
  HAVING count(*)>0)`;

const select: Record<FeedbackSource, (filter: string) => string> = {
  comparisons: filter => `SELECT f.id,f.created_at,f.question,f.candidates,f.ratings,f.assessment,f.revision,false AS previous,
      '[]'::jsonb AS context,NULL AS staff
    ${from.comparisons} ${filter} ORDER BY f.id DESC LIMIT $2 OFFSET $3`,
  drafts: filter => `SELECT b.id,b.created_at,${burst} AS question,b.candidates,b.ratings,b.assessment,b.revision,false AS previous,
      ${lines("p.id=ANY(b.history_ids)")} AS context,${staff} AS staff,b.evaluation,b.provenance
    FROM (SELECT f.*,(SELECT max(u) FROM unnest(f.reply_to_ids) u) AS last_id ${from.drafts} ${filter}
      ORDER BY f.id DESC LIMIT $2 OFFSET $3) b ORDER BY b.id DESC`,
  // For older rows, never present an inferred neighbor as the exact input: a second customer message may have
  // arrived mid-turn. They show no earlier conversation either.
  bot: filter => `SELECT b.id,b.created_at,b.ratings,b.assessment,b.revision,b.reply_to_ids IS NULL AS previous,
      CASE WHEN b.reply_to_ids IS NULL THEN (
        SELECT CASE WHEN p.role='customer' THEN left(p.content,2001) END FROM messages p
        WHERE p.tenant_id=$1 AND p.conversation_id=b.conversation_id AND p.id<b.id ORDER BY p.id DESC LIMIT 1
      ) ELSE ${burst} END AS question,
      ${lines("p.id<(SELECT min(u) FROM unnest(b.reply_to_ids) u)")} AS context,NULL AS staff,
      jsonb_build_array(jsonb_build_object('label','Bot','text',left(b.content,2001))) AS candidates
    FROM (SELECT m.id,m.created_at,m.content,m.conversation_id,m.reply_to_ids,f.ratings,f.assessment,coalesce(f.revision,0) AS revision
          ${live} ${filter} ORDER BY m.id DESC LIMIT $2 OFFSET $3) b ORDER BY b.id DESC`,
};

// Resolve context only for the selected page.
export async function items(tenantId: string, source: FeedbackSource, view: FeedbackView | null, offset: number, limit: number | null): Promise<Item[]> {
  const { rows } = await query<Item>(select[source](view ? views[view] : ""), [tenantId, limit, offset]);
  const display = (s: string) => s.slice(0,2000).trim() ? maskExample(s.slice(0,2000)) : "";
  return rows.map(row => ({
    ...row, shortened: [row.question ?? "", ...row.candidates.map(c => c.text)].some(s => s.length > 2000),
    question: row.question && display(row.question),
    context: row.context.map(l => ({ ...l, text: display(l.text) })),
    staff: row.staff && { ...row.staff, text: display(row.staff.text) },
    candidates: row.candidates.map(c => ({ ...c, text: display(c.text), ...(c.reason ? { reason: display(c.reason) } : {}) })),
  }));
}

export async function feedbackPage(tenantId: string, source: FeedbackSource, view: FeedbackView, index: number) {
  const { rows: [counts] } = await query<{ total: number; reviewed: number; unscored: number }>(
    `SELECT count(*)::int total, count(f.ratings)::int reviewed,
       count(*) FILTER (WHERE f.ratings IS NOT NULL AND NOT f.ratings->0 ? 'score')::int unscored ${from[source]}`, [tenantId]);
  const size = view === "pending" ? counts.total - counts.reviewed : counts[view];
  const position = Math.min(Math.max(1, index), Math.max(1, size));
  const [item] = size ? await items(tenantId, source, view, position - 1, 1) : [];
  return { ...counts, size, position, item };
}

export const hasDrafts = async (tenantId: string) =>
  Boolean((await query("SELECT 1 FROM reply_drafts WHERE tenant_id=$1 LIMIT 1", [tenantId])).rowCount);

const stale = () => new ExampleError("This review changed or is unavailable. Reload before rating it.");

export async function rateReply(tenantId: string, source: FeedbackSource, id: string, revision: number, input: ReviewInput) {
  if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n ||
      !Number.isSafeInteger(revision) || revision < 0 || revision >= 2147483647) throw new ExampleError("Invalid review.");
  // The texts decide how many scores are needed and whether the better reply is really a new one.
  const { rows: [row] } = await query<{ texts: string[] }>(source === "bot"
    ? `SELECT ARRAY[left(m.content,2000)] AS texts ${live} AND m.id=$2`
    : `SELECT ARRAY(SELECT left(c->>'text',2000) FROM jsonb_array_elements(f.candidates) c) AS texts ${from[source]} AND f.id=$2`, [tenantId, id]);
  if (!row) throw stale();
  const { ratings, assessment } = assess(input, row.texts.map(t => t.trim() ? maskExample(t) : ""));
  const args = [tenantId, id, JSON.stringify(ratings), JSON.stringify(assessment), revision];
  const r = source === "bot" && revision === 0
    ? await query(`INSERT INTO reply_feedback(tenant_id,message_id,ratings,assessment,revision,reviewed_at)
        VALUES ($1,$2,$3::jsonb,$4::jsonb,1,now()) ON CONFLICT (tenant_id,message_id) DO NOTHING`, args.slice(0,4))
    : await query(`UPDATE ${source === "drafts" ? "reply_drafts" : "reply_feedback"}
        SET ratings=$3::jsonb,assessment=$4::jsonb,revision=revision+1,reviewed_at=now()
        WHERE tenant_id=$1 AND ${source === "bot" ? "message_id=$2" : source === "drafts" ? "id=$2" : "message_id IS NULL AND id=$2"} AND revision=$5`, args);
  if (!r.rowCount) throw stale();
}

/** Averages, frequent problems and coverage of what has been scored so far. */
export async function feedbackResults(tenantId: string, source: FeedbackSource) {
  const { rows } = await query<{ ratings: Rating[]; assessment: Assessment | null; candidates: Candidate[] | null; evaluation: boolean }>(
    `SELECT f.ratings,f.assessment,${source === "bot" ? "NULL::jsonb" : "f.candidates"} AS candidates,
       ${source === "drafts" ? "f.evaluation" : "false"} AS evaluation ${from[source]} ${views.reviewed}`, [tenantId]);
  const scored = rows.filter(r => r.ratings[0]?.score);
  const labels = [...new Set(scored.flatMap(r => r.candidates?.map(c => c.label) ?? ["Bot"]))].sort();
  const mean = (values: (number | null | undefined)[]) => {
    const known = values.filter(v => typeof v === "number");
    return known.length ? known.reduce((sum, v) => sum + v, 0) / known.length : null;
  };
  const by = labels.map(label => scored.flatMap(r => r.ratings.filter((_, i) => (r.candidates?.[i]?.label ?? "Bot") === label)));
  const issues = new Map<string, number>();
  for (const r of scored) for (const code of new Set(r.ratings.flatMap(x => x.issues ?? []))) issues.set(code, (issues.get(code) ?? 0) + 1);
  const pairs = rows.reduce((n, r) => n + preferencePairs(
    r.ratings.map((x, i) => ({ ...x, text: r.candidates?.[i]?.text ?? "" })), r.assessment).length, 0);
  return {
    reviewed: rows.length, scored: scored.length, pairs, evaluation: rows.filter(r => r.evaluation).length, labels,
    scores: [["score", "Overall"] as const, ...DIMENSIONS].map(([code, name]) => ({
      name, means: by.map(list => mean(list.map(r => code === "score" ? r.score : r.scores?.[code]))) })),
    issues: ISSUES.flatMap(([code, name]) => issues.has(code) ? [{ name, count: issues.get(code)! }] : []).sort((a, b) => b.count - a.count),
  };
}

/** Private review material, not approved training data. Ties never imply a preference. */
export async function exportFeedback(tenantId: string, source: FeedbackSource, opts: { prompts?: boolean } = {}) {
  const rows = await items(tenantId, source, "reviewed", 0, null);
  const prompts = new Map(opts.prompts && source === "drafts" ? (await query<{ hash: string; content: string }>(
    "SELECT hash,content FROM draft_prompts WHERE tenant_id=$1", [tenantId])).rows.map(p => [p.hash, p.content]) : []);
  return rows.map(({ question, context, candidates, ratings, assessment, previous, shortened, staff, evaluation, provenance }) => {
    const replies = candidates.map((c,i) => ({ ...c, ...ratings![i] }));
    const preferences = question && !previous && !shortened ? preferencePairs(replies, assessment) : [];
    const prompt = prompts.get(String(provenance?.prompt));
    return { ...(source === "drafts" ? { split: evaluation ? "evaluation" : "training" } : {}), ...(prompt ? { system: prompt } : {}),
      context, question, previous, shortened, replies, assessment, preferences, ...(staff ? { staff } : {}), ...(provenance ? { provenance } : {}) };
  });
}
