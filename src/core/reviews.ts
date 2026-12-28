import { createHash, randomBytes } from "node:crypto";
import { query, withTx } from "./db.js";
import { ExampleError, maskExample } from "./examples.js";
import type { FeedbackSource } from "./feedback.js";
import { assess, preferencePairs, type Assessment, type Rating, type ReviewInput } from "./rubric.js";

export type Round = { id: string; name: string; total: number; closed: number; people: number };
export type Reviewer = { id: string; name: string; expires_at: Date; active: boolean; done: number };
export type Case = { id: string; question: string; replies: string[]; revision: number; decision: string | null; selected: string | null; split?: boolean };
export type Vote = { reviewer_id: string; name: string; verdict: "rated" | "unsafe" | "unsure"; ratings: Rating[]; assessment: Assessment | null; note: string; revision: number };
export type Access = { tenant: string; round: string; reviewer: string; hash: string };
export const uuid = (v: string) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const validId = (v: string) => /^[1-9]\d{0,18}$/.test(v) && BigInt(v) <= 9223372036854775807n;
const stale = () => new ExampleError("This case changed or is unavailable. Reload to see the latest review.");
function nameOf(s: string) {
  const name = s.trim().replace(/\s+/g, " ");
  if (!name || name.length > 80) throw new ExampleError("Enter a name of up to 80 characters.");
  return name;
}

export async function createRound(tenant: string, name: string) {
  return (await query<{id:string}>("INSERT INTO review_rounds(tenant_id,name) VALUES ($1,$2) RETURNING id",
    [tenant,nameOf(name)])).rows[0].id;
}

export async function rounds(tenant: string, round?: string) {
  return (await query<Round>(`SELECT r.id,r.name,count(c.id)::int total,count(c.decision)::int closed,
    (SELECT count(*)::int FROM reviewers p WHERE p.tenant_id=$1 AND p.round_id=r.id AND token_hash IS NOT NULL AND expires_at>now()) people
    FROM review_rounds r LEFT JOIN review_cases c ON c.tenant_id=$1 AND c.round_id=r.id
    WHERE r.tenant_id=$1 AND ($2::uuid IS NULL OR r.id=$2)
    GROUP BY r.tenant_id,r.id ORDER BY r.created_at DESC`,[tenant,round])).rows;
}

export async function invite(tenant: string, round: string, name: string, replace?: string) {
  const token = randomBytes(32).toString("base64url");
  if (replace && !uuid(replace)) throw stale();
  const result = await query<{id:string;name:string}>(replace
    ? `UPDATE reviewers SET token_hash=$3,expires_at=now()+interval '30 days'
       WHERE tenant_id=$1 AND round_id=$2 AND id=$4 RETURNING id,name`
    : `INSERT INTO reviewers(tenant_id,round_id,token_hash,name)
       SELECT $1,id,$3,$4 FROM review_rounds WHERE tenant_id=$1 AND id=$2
       ON CONFLICT DO NOTHING RETURNING id,name`,
    [tenant,round,hash(token),replace || nameOf(name)]);
  if (!result.rowCount) throw new ExampleError("Check the round and use a distinct reviewer name, or replace the existing link.");
  return { ...result.rows[0], token };
}

export async function revoke(tenant: string, round: string, id: string) {
  if (!uuid(id) || !(await query(`UPDATE reviewers SET token_hash=NULL WHERE tenant_id=$1 AND round_id=$2 AND id=$3`,
    [tenant,round,id])).rowCount) throw stale();
}

export async function reviewers(tenant: string, round: string) {
  return (await query<Reviewer>(`SELECT p.id,p.name,p.expires_at,p.token_hash IS NOT NULL AND p.expires_at>now() active,
    count(v.case_id)::int done FROM reviewers p LEFT JOIN review_votes v ON v.tenant_id=$1 AND v.round_id=$2 AND v.reviewer_id=p.id
    WHERE p.tenant_id=$1 AND p.round_id=$2 GROUP BY p.tenant_id,p.round_id,p.id ORDER BY p.name`,[tenant,round])).rows;
}

export async function addCases(tenant: string, round: string, source: FeedbackSource,
  rows: { id: string; question: string; replies: string[] }[]) {
  if (!rows.length || rows.length>20) throw new ExampleError("Select up to 20 cases.");
  const batch = rows.map(r => {
    if (!validId(r.id) || r.replies.length < 1 || r.replies.length > (source==="bot" ? 1 : 2) || (source==="comparisons" && r.replies.length !== 2)) throw stale();
    return { id:r.id, question:maskExample(r.question), replies:r.replies.map(maskExample) };
  });
  // Only copy text explicitly checked by the owner. Never hydrate from the conversation on the reviewer route.
  const result = await query(`INSERT INTO review_cases(tenant_id,round_id,source,source_id,question,replies)
    SELECT $1,r.id,$3,b.id,b.question,b.replies FROM review_rounds r
    CROSS JOIN jsonb_to_recordset($4::jsonb) AS b(id bigint,question text,replies text[])
    WHERE r.tenant_id=$1 AND r.id=$2 AND CASE WHEN $3='drafts'
      THEN EXISTS (SELECT 1 FROM reply_drafts d WHERE d.tenant_id=$1 AND d.id=b.id AND jsonb_array_length(d.candidates)=cardinality(b.replies))
      ELSE EXISTS (SELECT 1 FROM reply_feedback f WHERE f.tenant_id=$1 AND
        (($3='bot' AND f.message_id=b.id AND f.ratings IS NOT NULL) OR
         ($3='comparisons' AND f.message_id IS NULL AND f.id=b.id))) END
    ON CONFLICT DO NOTHING`,[tenant,round,source,JSON.stringify(batch)]);
  return result.rowCount ?? 0;
}

// Two people who score 4 and 5 agree. A gap of two points, opposite winners or different earlier verdicts do not.
const split = `(coalesce(max((ratings->0->>'score')::int)-min((ratings->0->>'score')::int),0)>1
  OR coalesce(max((ratings->1->>'score')::int)-min((ratings->1->>'score')::int),0)>1
  OR coalesce(max((assessment->>'preference')::int)>0 AND min((assessment->>'preference')::int)<0,false)
  OR count(DISTINCT ratings) FILTER (WHERE NOT ratings->0 ? 'score')>1)`;

export async function results(tenant: string, round: string, page: number, attention=false) {
  const cases = (await query<Case>(`SELECT id,question,replies,revision,decision,selected,
      (SELECT ${split} FROM review_votes v WHERE v.tenant_id=$1 AND v.round_id=$2 AND v.case_id=review_cases.id AND v.verdict='rated') AS split
    FROM review_cases WHERE tenant_id=$1 AND round_id=$2 AND (NOT $4::boolean OR (decision IS NULL AND id IN (
      SELECT case_id FROM review_votes WHERE tenant_id=$1 AND round_id=$2 GROUP BY case_id
      HAVING bool_or(verdict<>'rated') OR ${split}
    ))) ORDER BY id DESC LIMIT 21 OFFSET $3`,[tenant,round,(page-1)*20,attention])).rows;
  const votes = (await query<Vote & {case_id:string}>(`SELECT v.case_id,v.reviewer_id,p.name,v.verdict,v.ratings,v.assessment,v.note,v.revision
    FROM review_votes v JOIN reviewers p ON p.tenant_id=$1 AND p.round_id=$2 AND p.id=v.reviewer_id
    WHERE v.tenant_id=$1 AND v.round_id=$2 AND v.case_id=ANY($3::bigint[]) ORDER BY p.name`,[tenant,round,cases.map(c=>c.id)])).rows;
  return cases.map(c=>({...c,votes:votes.filter(v=>v.case_id===c.id)}));
}

// Both writers lock the case. A new vote invalidates the owner's decision form, and a closed case is immutable.
export async function decide(tenant: string, round: string, id: string, revision: number, selected: string) {
  if (!validId(id) || !Number.isSafeInteger(revision) || (selected!=="exclude" && !uuid(selected))) throw stale();
  const args = [tenant,round,id];
  await withTx(async db => {
    const c = await db.query(`SELECT revision FROM review_cases WHERE tenant_id=$1 AND round_id=$2 AND id=$3
      AND decision IS NULL FOR UPDATE`,args);
    if (c.rows[0]?.revision!==revision) throw stale();
    if (selected!=="exclude") {
      const votes = (await db.query<Vote>("SELECT reviewer_id,verdict FROM review_votes WHERE tenant_id=$1 AND round_id=$2 AND case_id=$3",args)).rows;
      if (!votes.some(v=>v.reviewer_id===selected && v.verdict==="rated") || votes.some(v=>v.verdict==="unsafe"))
        throw new ExampleError("Approval requires a rating and no safety flags.");
    }
    await db.query(`UPDATE review_cases SET decision=$4,selected=$5 WHERE tenant_id=$1 AND round_id=$2 AND id=$3`,
      [...args,selected==="exclude"?"excluded":"approved",selected==="exclude"?null:selected]);
  });
}

const active = "p.tenant_id=$1 AND p.round_id=$2 AND p.id=$3 AND p.token_hash=$4 AND p.expires_at>now()";
const params = (a: Access) => [a.tenant,a.round,a.reviewer,a.hash];
export async function access(tenant: string, reviewer: string, token: string) {
  if (!uuid(reviewer) || !/^[\w-]{43}$/.test(token)) return;
  const digest = hash(token);
  const row = (await query<{round:string;name:string;title:string}>(`SELECT p.round_id AS round,p.name,r.name AS title
    FROM reviewers p JOIN review_rounds r ON r.tenant_id=$1 AND r.id=p.round_id
    WHERE p.tenant_id=$1 AND p.id=$2 AND p.token_hash=$3 AND p.expires_at>now()`,[tenant,reviewer,digest])).rows[0];
  if (row) return { ...row,tenant,reviewer,hash:digest };
}

export async function assignment(a: Access, done: boolean, page: number) {
  const from = `FROM reviewers p JOIN review_cases c ON c.tenant_id=$1 AND c.round_id=$2
    LEFT JOIN review_votes v ON v.tenant_id=$1 AND v.round_id=$2 AND v.case_id=c.id AND v.reviewer_id=$3
    WHERE ${active} AND (c.decision IS NULL OR v.case_id IS NOT NULL)`;
  const {total,reviewed} = (await query<{total:number;reviewed:number}>(
    `SELECT count(*)::int total,count(v.case_id)::int reviewed ${from}`,params(a))).rows[0];
  const count = done ? reviewed : total-reviewed;
  const position = Math.min(page, Math.max(count,1));
  const item = (await query<Case & Vote>(`SELECT c.id,c.question,c.replies,c.decision,coalesce(v.revision,0) revision,
    v.verdict,v.ratings,v.assessment,v.note ${from} AND v.case_id IS ${done?"NOT ":""}NULL ORDER BY c.id LIMIT 1 OFFSET $5`,
    [...params(a),position-1])).rows[0];
  return {total,reviewed,count,position,item};
}

export async function vote(a: Access, id: string, revision: number, verdict: string, input: ReviewInput, note: string) {
  if (!validId(id) || !Number.isSafeInteger(revision) || !["rated","unsafe","unsure"].includes(verdict)) throw stale();
  const comment = note.trim() ? maskExample(note) : "";
  if (verdict==="unsafe" && !comment) throw new ExampleError("Describe the safety concern so the team can investigate.");
  await withTx(async db=>{
    const c = (await db.query<{replies:string[]}>(`SELECT c.replies FROM review_cases c, reviewers p
      WHERE ${active} AND c.tenant_id=$1 AND c.round_id=$2 AND c.id=$5 AND c.decision IS NULL
      FOR UPDATE OF c FOR SHARE OF p`,[...params(a),id])).rows[0];
    if (!c || input.replies.length!==c.replies.length) throw stale();
    const review = verdict==="rated" ? assess(input,c.replies) : undefined;
    const args = [a.tenant,a.round,id,a.reviewer,verdict,JSON.stringify(review?.ratings ?? []),comment,
      review ? JSON.stringify(review.assessment) : null];
    const result = revision===0
      ? await db.query(`INSERT INTO review_votes(tenant_id,round_id,case_id,reviewer_id,verdict,ratings,note,assessment)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,args)
      : await db.query(`UPDATE review_votes SET verdict=$5,ratings=$6,note=$7,assessment=$8,revision=revision+1,updated_at=now()
          WHERE tenant_id=$1 AND round_id=$2 AND case_id=$3 AND reviewer_id=$4 AND revision=$9`,[...args,revision]);
    if (!result.rowCount) throw stale();
    await db.query("UPDATE review_cases SET revision=revision+1 WHERE tenant_id=$1 AND round_id=$2 AND id=$3",[a.tenant,a.round,id]);
  });
}

export async function approvedReviews(tenant: string, round: string) {
  if (!uuid(round)) throw new ExampleError("Use the round ID from the review panel.");
  const rows = (await query<Case & Vote>(`SELECT c.question,c.replies,v.ratings,v.assessment FROM review_cases c
    JOIN review_votes v ON v.tenant_id=$1 AND v.round_id=$2 AND v.case_id=c.id AND v.reviewer_id=c.selected
    WHERE c.tenant_id=$1 AND c.round_id=$2 AND c.decision='approved' AND v.verdict='rated' ORDER BY c.id`,
    [tenant,round])).rows;
  return rows.map(row=>{
    const replies = row.replies.map((text,i)=>({text,...row.ratings[i]}));
    const { reason: _, ...assessment } = row.assessment ?? {} as Assessment;
    return { question:row.question,replies,...(row.assessment ? { assessment } : {}),preferences:preferencePairs(replies,row.assessment) };
  });
}
