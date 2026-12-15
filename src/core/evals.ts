// Evaluaciones: preguntas de prueba por empresa con lo que se espera del agente.
// Sirven para comprobar que un cambio en el conocimiento, las instrucciones o el modelo no empeoró nada.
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
  if (!input.question?.trim()) throw new Error("La pregunta no puede ir vacía.");
  const expect = input.expect ?? "answer";
  if (!["answer", "handoff"].includes(expect)) throw new Error(`Valor de "espera" inválido: ${expect}.`);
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
  if (rows.length !== 1) throw new Error(rows.length ? `El prefijo ${idOrPrefix} es ambiguo.` : `No encontré la prueba ${idOrPrefix}.`);
  await query("DELETE FROM eval_cases WHERE tenant_id=$1 AND id=$2", [tenantId, rows[0].id]);
  return rows[0];
}

/** Archivo JSON: [{ "pregunta", "espera": "respuesta"|"humano", "debe_incluir": [], "no_debe_incluir": [], "fuente" }] */
export function parseCasesFile(text: string): EvalCaseInput[] {
  const data = JSON.parse(text);
  if (!Array.isArray(data)) throw new Error("El archivo debe ser un arreglo JSON de pruebas.");
  return data.map((d: any, i: number) => {
    const question = d.pregunta ?? d.question;
    if (!question) throw new Error(`La prueba ${i + 1} no tiene "pregunta".`);
    const rawExpect = String(d.espera ?? d.expect ?? "respuesta").toLowerCase();
    const expect = ["humano", "handoff", "traspaso"].includes(rawExpect) ? "handoff" : "answer";
    return {
      question, expect,
      mustInclude: d.debe_incluir ?? d.must_include ?? [],
      mustNotInclude: d.no_debe_incluir ?? d.must_not_include ?? [],
      expectedSource: d.fuente ?? d.expected_source ?? null,
    };
  });
}

export const caseToFile = (c: EvalCase) => ({
  pregunta: c.question, espera: c.expect === "handoff" ? "humano" : "respuesta",
  debe_incluir: c.must_include, no_debe_incluir: c.must_not_include, fuente: c.expected_source ?? undefined,
});

/** Califica una respuesta contra lo esperado. Exportado para probarlo sin modelo. */
export function grade(c: Pick<EvalCase, "expect" | "must_include" | "must_not_include" | "expected_source">, r: {
  kind: "answer" | "handoff"; text: string; sources: { document_id: string; title: string }[];
}): string[] {
  const failures: string[] = [];
  if (c.expect !== r.kind) failures.push(c.expect === "handoff" ? "debía pasar a un humano y respondió" : "debía responder y pasó a un humano");
  if (r.kind === "answer") {
    const text = norm(r.text);
    for (const w of c.must_include) if (!text.includes(norm(w))) failures.push(`no menciona "${w}"`);
    for (const w of c.must_not_include) if (text.includes(norm(w))) failures.push(`menciona "${w}"`);
  }
  if (c.expected_source) {
    const want = norm(c.expected_source);
    const found = r.sources.some((s) => s.document_id.startsWith(c.expected_source!) || norm(s.title) === want);
    if (!found) failures.push(`no encontró el documento "${c.expected_source}"`);
  }
  return failures;
}

export async function runEvals(tenant: Tenant, onResult?: (r: EvalResult) => void): Promise<EvalRun> {
  const cases = await listCases(tenant.id);
  if (!cases.length) throw new Error("No hay pruebas. Agrega una con: replyline eval agregar \"<pregunta>\"");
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
