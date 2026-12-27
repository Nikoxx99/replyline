import { createHash, randomInt } from "node:crypto";
import { query } from "./db.js";
import { ExampleError, maskExample } from "./examples.js";

export type FeedbackSource = "bot" | "comparisons";
export type Rating = { rating: "good" | "bad" | "corrected"; correction?: string };
type Candidate = { label: string; text: string };
type Item = {
  id: string; created_at: Date; question: string | null; candidates: Candidate[];
  ratings: Rating[] | null; revision: number; previous: boolean; shortened: boolean;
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
const comparisons = "FROM reply_feedback f WHERE f.tenant_id=$1 AND f.message_id IS NULL";

// Resolve context only for the selected page. For older rows, never present an inferred
// neighbor as the exact input: a second customer message may have arrived mid-turn.
export async function items(tenantId: string, source: FeedbackSource, rated: boolean | null, offset: number, limit: number | null) {
  const filter = rated === null ? "" : ` AND f.ratings IS ${rated ? "NOT " : ""}NULL`;
  const sql = source === "comparisons"
    ? `SELECT f.id,f.created_at,f.question,f.candidates,f.ratings,f.revision,false AS previous
       ${comparisons} ${filter} ORDER BY f.id DESC LIMIT $2 OFFSET $3`
    : `SELECT b.id,b.created_at,b.ratings,b.revision,b.reply_to_ids IS NULL AS previous,
        CASE WHEN b.reply_to_ids IS NULL THEN (
          SELECT CASE WHEN p.role='customer' THEN left(p.content,2001) END FROM messages p
          WHERE p.tenant_id=$1 AND p.conversation_id=b.conversation_id AND p.id<b.id ORDER BY p.id DESC LIMIT 1
        ) ELSE (
          SELECT left(string_agg(left(p.content,2001), E'\n' ORDER BY u.ord),2001)
          FROM unnest(b.reply_to_ids) WITH ORDINALITY AS u(id,ord)
          JOIN messages p ON p.tenant_id=$1 AND p.conversation_id=b.conversation_id AND p.id=u.id AND p.role='customer'
        ) END AS question,
        jsonb_build_array(jsonb_build_object('label','Bot','text',left(b.content,2001))) AS candidates
      FROM (SELECT m.id,m.created_at,m.content,m.conversation_id,m.reply_to_ids,f.ratings,coalesce(f.revision,0) AS revision
            ${live} ${filter} ORDER BY m.id DESC LIMIT $2 OFFSET $3) b ORDER BY b.id DESC`;
  const res = await query<Item>(sql, [tenantId, limit, offset]);
  return res.rows.map(row => {
    const display = (s: string) => s.slice(0,2000).trim() ? maskExample(s.slice(0,2000)) : "";
    const shortened = [row.question ?? "", ...row.candidates.map(c => c.text)].some(s => s.length > 2000);
    return { ...row, shortened, question: row.question && display(row.question),
      candidates: row.candidates.map(c => ({ ...c, text: display(c.text) })) };
  });
}

export async function feedbackPage(tenantId: string, source: FeedbackSource, rated: boolean, index: number) {
  const { rows: [counts] } = await query<{ total: number; reviewed: number }>(
    `SELECT count(*)::int total, count(f.ratings)::int reviewed ${source === "bot" ? live : comparisons}`, [tenantId]);
  const size = rated ? counts.reviewed : counts.total - counts.reviewed;
  const position = Math.min(Math.max(1, index), Math.max(1, size));
  const [item] = size ? await items(tenantId, source, rated, position - 1, 1) : [];
  return { ...counts, size, position, item };
}

export function validateRatings(values: Rating[]): Rating[] {
  return values.map<Rating>(({ rating, correction }) => {
    if (rating === "good" || rating === "bad") return { rating };
    if (rating !== "corrected") throw new ExampleError("Choose a rating for each reply.");
    if (!correction?.trim()) throw new ExampleError("Write the reply you would send.");
    return { rating, correction: maskExample(correction) };
  });
}

export async function rateReply(tenantId: string, source: FeedbackSource, id: string, revision: number, values: Rating[]) {
  if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n ||
      !Number.isSafeInteger(revision) || revision < 0 || revision >= 2147483647 ||
      values.length !== (source === "bot" ? 1 : 2)) throw new ExampleError("Invalid review.");
  const ratings = validateRatings(values);
  const args = [tenantId, id, JSON.stringify(ratings), revision];
  const r = source === "bot" && revision === 0
    ? await query(`INSERT INTO reply_feedback(tenant_id,message_id,ratings,revision,reviewed_at)
        SELECT $1,m.id,$3::jsonb,1,now() FROM messages m WHERE m.tenant_id=$1 AND m.id=$2
          AND m.role='bot' AND btrim(m.content)<>'' ON CONFLICT (tenant_id,message_id) DO NOTHING`, args.slice(0,3))
    : await query(`UPDATE reply_feedback SET ratings=$3::jsonb,revision=revision+1,reviewed_at=now()
        WHERE tenant_id=$1 AND ${source === "bot" ? "message_id=$2" : "message_id IS NULL AND id=$2"} AND revision=$4`, args);
  if (!r.rowCount) throw new ExampleError("This review changed or is unavailable. Reload before rating it.");
}

export function preferencePairs(replies: (Rating & {text: string})[]) {
  const preferences: { chosen: string; rejected: string }[] = [];
  const add = (chosen: string, rejected: string) => {
    if (normalize(chosen) !== normalize(rejected))
      preferences.push({ chosen, rejected });
  };
  for (const r of replies) if (r.correction) add(r.correction, r.text);
  const good = replies.find(r => r.rating === "good"), bad = replies.find(r => r.rating === "bad");
  if (good && bad) add(good.text, bad.text);
  return preferences;
}

/** Private review material, not approved training data. Ties never imply a preference. */
export async function exportFeedback(tenantId: string, source: FeedbackSource) {
  const rows = await items(tenantId, source, true, 0, null);
  return rows.map(({ question, candidates, ratings, previous, shortened }) => {
    const replies = candidates.map((c,i) => ({ ...c, ...ratings![i] }));
    const preferences = question && !previous && !shortened ? preferencePairs(replies) : [];
    return { question, previous, shortened, replies, preferences };
  });
}
