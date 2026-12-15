// Evals: per-tenant test questions with what the agent is expected to do.
// They check that a change to the knowledge, the instructions or the model did not make anything worse.
import { query } from "./db.js";
import { answer } from "./agent.js";
import { modelLabel } from "./llm.js";
import type { Tenant } from "./tenants.js";

export type EvalCase = {
  id: string; question: string; expect: "answer" | "handoff"; must_include: string[]; must_not_include: string[];
  expected_source: string | null; created_at: Date;
};

export type EvalCaseInput = {
  question: string; expect?: "answer" | "handoff"; mustInclude?: string[]; mustNotInclude?: string[]; expectedSource?: string | null;
};

export type EvalResult = {
  id: string; question: string; passed: boolean; failures: string[];
  kind: "answer" | "handoff"; reply: string; reason?: string; sources: string[]; tools: string[];
};

export type EvalRun = { id: string; model: string; total: number; passed: number; results: EvalResult[]; created_at: Date };

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ");

export async function addCase(tenantId: string, input: EvalCaseInput): Promise<EvalCase> {
  if (!input.question?.trim()) throw new Error("The question cannot be empty.");
  const expect = input.expect ?? "answer";
  if (!["answer", "handoff"].includes(expect)) throw new Error(`Invalid "expect" value: ${expect}. Use answer or handoff.`);
  const { rows } = await query<EvalCase>(
    `INSERT INTO eval_cases (tenant_id, question, expect, must_include, must_not_include, expected_source)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [tenantId, input.question.trim(), expect, input.mustInclude ?? [], input.mustNotInclude ?? [], input.expectedSource ?? null],
  );
  return rows[0];
}

export async function listCases(tenantId: string): Promise<EvalCase[]> {
  return (await query<EvalCase>("SELECT * FROM eval_cases WHERE tenant_id=$1 ORDER BY created_at", [tenantId])).rows;
}

export async function deleteCase(tenantId: string, idOrPrefix: string): Promise<EvalCase> {
  const { rows } = await query<EvalCase>(
    "SELECT * FROM eval_cases WHERE tenant_id=$1 AND id::text LIKE $2 || '%' LIMIT 2", [tenantId, idOrPrefix],
  );
  if (rows.length !== 1) throw new Error(rows.length ? `The prefix ${idOrPrefix} is ambiguous.` : `Eval case ${idOrPrefix} not found.`);
  await query("DELETE FROM eval_cases WHERE tenant_id=$1 AND id=$2", [tenantId, rows[0].id]);
  return rows[0];
}

/** JSON file: [{ "question", "expect": "answer"|"handoff", "must_include": [], "must_not_include": [], "source" }] */
export function parseCasesFile(text: string): EvalCaseInput[] {
  const data = JSON.parse(text);
  if (!Array.isArray(data)) throw new Error("The file must be a JSON array of eval cases.");
  return data.map((d: any, i: number) => {
    const question = d.question;
    if (!question) throw new Error(`Case ${i + 1} has no "question".`);
    const rawExpect = String(d.expect ?? "answer").toLowerCase();
    if (!["answer", "handoff"].includes(rawExpect)) throw new Error(`Case ${i + 1}: "expect" must be answer or handoff.`);
    const expect = rawExpect as "answer" | "handoff";
    return {
      question, expect,
      mustInclude: d.must_include ?? [],
      mustNotInclude: d.must_not_include ?? [],
      expectedSource: d.source ?? null,
    };
  });
}

export const caseToFile = (c: EvalCase) => ({
  question: c.question, expect: c.expect,
  must_include: c.must_include, must_not_include: c.must_not_include, source: c.expected_source ?? undefined,
});

/** Grades an answer against the expectation. Exported so it can be tested without a model. */
export function grade(c: Pick<EvalCase, "expect" | "must_include" | "must_not_include" | "expected_source">, r: {
  kind: "answer" | "handoff"; text: string; sources: { document_id: string; title: string }[];
}): string[] {
  const failures: string[] = [];
  if (c.expect !== r.kind) failures.push(c.expect === "handoff" ? "should have handed off but answered" : "should have answered but handed off");
  if (r.kind === "answer") {
    const text = norm(r.text);
    for (const w of c.must_include) if (!text.includes(norm(w))) failures.push(`does not mention "${w}"`);
    for (const w of c.must_not_include) if (text.includes(norm(w))) failures.push(`mentions "${w}"`);
  }
  if (c.expected_source) {
    const want = norm(c.expected_source);
    const found = r.sources.some((s) => s.document_id.startsWith(c.expected_source!) || norm(s.title) === want);
    if (!found) failures.push(`did not find the document "${c.expected_source}"`);
  }
  return failures;
}

export async function runEvals(tenant: Tenant, onResult?: (r: EvalResult) => void): Promise<EvalRun> {
  const cases = await listCases(tenant.id);
  if (!cases.length) throw new Error("No eval cases yet. Add one with: replyline eval add \"<question>\"");
  const results: EvalResult[] = [];
  for (const c of cases) {
    let result: EvalResult;
    try {
      const r = await answer(tenant, [], c.question);
      const failures = grade(c, r);
      result = {
        id: c.id, question: c.question, passed: failures.length === 0, failures, kind: r.kind, reply: r.text,
        reason: r.kind === "handoff" ? `[${r.category}] ${r.reason}` : undefined,
        sources: r.sources.map((s) => s.title), tools: r.tools.map((t) => t.name),
      };
    } catch (e: any) {
      result = { id: c.id, question: c.question, passed: false, failures: [`error: ${e?.message ?? e}`], kind: "handoff", reply: "", sources: [], tools: [] };
    }
    results.push(result);
    onResult?.(result);
  }
  const passed = results.filter((r) => r.passed).length;
  const { rows } = await query<EvalRun>(
    "INSERT INTO eval_runs (tenant_id, model, total, passed, results) VALUES ($1,$2,$3,$4,$5) RETURNING *",
    [tenant.id, modelLabel(), results.length, passed, JSON.stringify(results)],
  );
  return rows[0];
}

export async function listRuns(tenantId: string, limit = 10): Promise<EvalRun[]> {
  return (await query<EvalRun>(
    "SELECT * FROM eval_runs WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT $2", [tenantId, limit],
  )).rows;
}
