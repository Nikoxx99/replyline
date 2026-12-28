import { buildSystemPrompt, parseHandoff } from "./agent.js";
import type { PoolClient } from "pg";
import { withTenant } from "./budget.js";
import { pool, query, withTx } from "./db.js";
import { grade } from "./evals.js";
import { ExampleError } from "./examples.js";
import { stripAccents } from "./flows.js";
import { prepareChunks, recall, writeChunks } from "./knowledge.js";
import { digest, findPattern, learnPatterns, reusable, type LearnSource } from "./learn-patterns.js";
import { modelLabel, respond } from "./llm.js";
import { uuid } from "./reviews.js";
import type { Tenant } from "./tenants.js";

export type Proposal = {
  id: string; source: LearnSource; occurrences: number; question: string; answer: string; must_include: string;
  status: "draft" | "passed" | "failed" | "published" | "rejected";
  revision: number; failures: string[]; preview: string | null; updated_at: Date;
  document_id: string | null; eval_id: string | null;
};
type Edits = { question?: string; answer?: string; include?: string; reviewed?: boolean };
const columns = "id,source,occurrences,question,answer,must_include,status,revision,failures,preview,document_id,eval_id,updated_at";
const stale = () => new ExampleError("This proposal changed or is unavailable. Reload it before continuing.");
const norm = (s: string) => stripAccents(s).trim().replace(/\s+/g," ");
export const defaultInclude = (answer: string) => answer.split(/[.!?](?:\s|$)|\n/)[0].trim().slice(0,160).toWellFormed();

export async function proposals(t: Tenant, offset = 0, limit = 100) {
  return (await query<Proposal>(`SELECT ${columns} FROM learn_proposals WHERE tenant_id=$1
    ORDER BY updated_at DESC,id OFFSET $2 LIMIT $3`, [t.id,offset,limit])).rows;
}

export async function proposal(t: Tenant, id: string, revision?: number) {
  if (!uuid(id)) throw stale();
  const p = (await query<Proposal & { checked_against: string | null }>(
    `SELECT ${columns},checked_against FROM learn_proposals WHERE tenant_id=$1 AND id=$2`,[t.id,id])).rows[0];
  if (!p || (revision !== undefined && p.revision !== revision)) throw stale();
  return p;
}

function fields(input: Edits, base: {question: string; answer: string}) {
  if (!input.reviewed) throw new ExampleError("Confirm accuracy, permission and privacy before saving.");
  const question = reusable(input.question ?? base.question), answer = reusable(input.answer ?? base.answer);
  const include = reusable(input.include ?? defaultInclude(answer));
  if (!question || !answer || !include)
    throw new ExampleError("Use a general question, answer and required phrase without names, links or personal details.");
  if (!/[\p{L}\p{N}]/u.test(include) || !norm(answer).includes(norm(include)))
    throw new ExampleError("Choose a phrase from the answer that the agent must mention.");
  return { question, answer, include, fingerprint: digest(question,answer,include) };
}

export async function propose(t: Tenant, pattern: string, edits: Edits, days = 30) {
  const group = findPattern(await learnPatterns(t,days), pattern);
  const { question, answer, include, fingerprint } = fields(edits, group);
  const {rows} = await query<Proposal>(`WITH saved AS (INSERT INTO learn_proposals
      (tenant_id,source,occurrences,question,answer,must_include,fingerprint) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (tenant_id,fingerprint) DO UPDATE SET fingerprint=EXCLUDED.fingerprint RETURNING ${columns}),
    linked AS (INSERT INTO learn_pattern_proposals (tenant_id,pattern_id,proposal_id)
      SELECT $1,$8,id FROM saved
      ON CONFLICT (tenant_id,pattern_id) DO UPDATE SET proposal_id=EXCLUDED.proposal_id)
    SELECT * FROM saved`, [t.id,group.source,group.count,question,answer,include,fingerprint,group.id]);
  return rows[0];
}

export async function revise(t: Tenant, id: string, revision: number, edits: Edits) {
  const p = await proposal(t,id,revision);
  const {question,answer,include,fingerprint} = fields(edits,p);
  try {
    const {rows} = await query<Proposal>(`UPDATE learn_proposals SET question=$4,answer=$5,must_include=$6,
      fingerprint=$7,status='draft',preview=NULL,failures='{}',checked_against=NULL,revision=revision+1,updated_at=now()
      WHERE tenant_id=$1 AND id=$2 AND revision=$3 AND status IN ('draft','passed','failed') RETURNING ${columns}`,
      [t.id,id,revision,question,answer,include,fingerprint]);
    if (!rows[0]) throw stale();
    return rows[0];
  } catch (e) {
    if ((e as {code?: string}).code === "23505") throw new ExampleError("That proposal already exists. Open it in Proposals.");
    throw e;
  }
}

// Bind each successful preview to the agent and the active knowledge it was tested against.
async function snapshot(t: Tenant, db: Pick<PoolClient,"query"> = pool) {
  const {rows:[state]} = await db.query(`SELECT name,system_prompt,settings,search_language::text,
      (SELECT string_agg(id::text || ':' || version::text,',' ORDER BY id)
       FROM documents WHERE tenant_id=$1 AND active) AS versions
    FROM tenants WHERE id=$1`,[t.id]);
  if (!state || state.name !== t.name || state.system_prompt !== t.system_prompt ||
      JSON.stringify(state.settings) !== JSON.stringify(t.settings) || state.search_language !== t.search_language)
    throw new ExampleError("The agent changed. Reload the proposal and run the check again.");
  return digest(modelLabel(),state);
}

export async function checkProposal(t: Tenant, id: string, revision?: number) {
  const p = await proposal(t,id,revision);
  if (p.status === "published" || p.status === "rejected") throw stale();
  const stamp = await snapshot(t);
  // No writes to live knowledge, tools or customer channels. The proposed source is always
  // supplied, so this tests answer quality. Retrieval itself is covered by the saved eval.
  const {text,cutShort} = await withTenant(t, async () => {
    const {hits} = await recall(t,p.question);
    const draft = {title:p.question,content:p.answer,document_id:p.id,score:1};
    return respond(buildSystemPrompt(t,[...hits,draft]),[{role:"user",content:p.question}]);
  });
  const handoff = parseHandoff(text);
  const failures = grade({ expect:"answer", must_include:[p.must_include], must_not_include:[], expected_source:null },
    { kind:handoff || !text ? "handoff" : "answer",text,sources:[] });
  if (cutShort) failures.push("the reply was cut short");
  const preview = handoff ? null : reusable(text) || null;
  if (!preview && !handoff) failures.push("the reply could not be shown safely");
  const {rows} = await query<Proposal>(`UPDATE learn_proposals SET status=$4,checked_against=$5,
    failures=$6,preview=$7,revision=revision+1,updated_at=now()
    WHERE tenant_id=$1 AND id=$2 AND revision=$3 RETURNING ${columns}`,
    [t.id,id,p.revision,failures.length ? "failed" : "passed",stamp,failures,preview]);
  if (!rows[0]) throw stale();
  return rows[0];
}

export async function rejectProposal(t: Tenant, id: string, revision?: number) {
  const p = await proposal(t,id,revision);
  if (p.status === "rejected") return p;
  const {rows} = await query<Proposal>(`UPDATE learn_proposals SET status='rejected',revision=revision+1,updated_at=now()
    WHERE tenant_id=$1 AND id=$2 AND revision=$3 AND status<>'published' RETURNING ${columns}`, [t.id,id,p.revision]);
  if (!rows[0]) throw stale();
  return rows[0];
}

export async function publishProposal(t: Tenant, id: string, approved: boolean, revision?: number) {
  if (!approved) throw new ExampleError("Review the test reply and confirm publication.");
  const p = await proposal(t,id,revision);
  if (p.status === "published") return p;
  if (p.status !== "passed") throw new ExampleError("Run a successful check before publishing.");
  const plan = await withTenant(t, () => prepareChunks(t.id,p.question,p.answer));
  return withTx(async db => {
    const {rows:[current]} = await db.query<Proposal>(`SELECT ${columns} FROM learn_proposals
      WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[t.id,id]);
    if (current?.status === "published") return current;
    if (current?.revision !== p.revision || current.status !== "passed") throw stale();
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`learn:${t.id}`]);
    if (p.checked_against !== await snapshot(t,db)) throw new ExampleError("The agent changed. Run the check again.");
    const conflict = await db.query(`SELECT 1 FROM eval_cases WHERE tenant_id=$1 AND lower(question)=lower($2)
        UNION ALL SELECT 1 FROM documents WHERE tenant_id=$1 AND active AND lower(title)=lower($2) LIMIT 1`,[t.id,p.question]);
    if (conflict.rowCount) throw new ExampleError("That question is already in Knowledge or Evals. Edit the existing entry or use a more specific question.");
    const {rows:[doc]} = await db.query(`INSERT INTO documents (tenant_id,title,content,source,source_ref)
      VALUES ($1,$2,$3,'learn',$4) RETURNING id`,[t.id,p.question,p.answer,id]);
    await writeChunks(db,t.id,doc.id,plan);
    const {rows:[test]} = await db.query(`INSERT INTO eval_cases (tenant_id,question,must_include,expected_source)
      VALUES ($1,$2,$3,$2) RETURNING id`,[t.id,p.question,[p.must_include]]);
    return (await db.query<Proposal>(`UPDATE learn_proposals SET status='published',document_id=$3,eval_id=$4,
      revision=revision+1,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING ${columns}`,[t.id,id,doc.id,test.id])).rows[0];
  });
}
