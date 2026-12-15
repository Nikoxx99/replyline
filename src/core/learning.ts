// Aprendizaje: de cada conversación resuelta se proponen preguntas frecuentes.
// Nada entra al conocimiento sin que una persona lo apruebe desde el CLI.
import { complete } from "./llm.js";
import { query } from "./db.js";
import { addDocument } from "./knowledge.js";
import { getTranscript, logEvent } from "./conversations.js";

export type LearnedFaq = {
  id: string; conversation_id: number | null; question: string; answer: string;
  status: "pending" | "approved" | "rejected"; document_id: string | null; created_at: Date;
};

const EXTRACT_PROMPT = `EXTRAER_FAQ
Lees una conversación de atención al cliente. Extrae las preguntas que el cliente hizo y que
un asesor humano (o el asistente) respondió de forma correcta y útil para otros clientes.
Reglas:
- Generaliza la pregunta (sin nombres, teléfonos, correos, direcciones ni números de pedido).
- La respuesta debe servir para cualquier cliente; quita datos personales.
- Omite saludos, quejas puntuales y temas que solo aplican a ese cliente.
- Si no hay nada reutilizable, devuelve [].
Devuelve SOLO un arreglo JSON: [{"question": "...", "answer": "..."}]`;

/** Quita correos, teléfonos y números largos antes de guardar. */
export function redact(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[correo]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[número]");
}

export async function learnFromConversation(tenantId: string, conversationId: number): Promise<LearnedFaq[]> {
  const transcript = await getTranscript(tenantId, conversationId);
  // Solo vale la pena si respondió alguien además del cliente.
  if (!transcript.some((m) => m.role === "human" || m.role === "bot")) return [];
  const label = { customer: "Cliente", bot: "Asistente", human: "Asesor" } as const;
  const text = transcript.map((m) => `${label[m.role]}: ${m.content}`).join("\n");
  const raw = await complete(EXTRACT_PROMPT, [{ role: "user", content: text }]);

  let items: { question: string; answer: string }[] = [];
  try {
    const json = raw.slice(raw.indexOf("["), raw.lastIndexOf("]") + 1);
    items = JSON.parse(json);
  } catch {
    await logEvent(tenantId, conversationId, "error", { stage: "learn", raw: raw.slice(0, 500) });
    return [];
  }

  const saved: LearnedFaq[] = [];
  for (const it of items) {
    if (!it?.question || !it?.answer) continue;
    const { rows } = await query<LearnedFaq>(
      `INSERT INTO learned_faqs (tenant_id, conversation_id, question, answer) VALUES ($1,$2,$3,$4) RETURNING *`,
      [tenantId, conversationId, redact(it.question), redact(it.answer)],
    );
    saved.push(rows[0]);
  }
  if (saved.length) await logEvent(tenantId, conversationId, "learned", { faqs: saved.length });
  return saved;
}

export async function listFaqs(tenantId: string, status: string = "pending") {
  return (await query<LearnedFaq>(
    "SELECT * FROM learned_faqs WHERE tenant_id=$1 AND ($2 = 'all' OR status=$2) ORDER BY created_at",
    [tenantId, status],
  )).rows;
}

async function getFaq(tenantId: string, idOrPrefix: string): Promise<LearnedFaq> {
  const { rows } = await query<LearnedFaq>(
    "SELECT * FROM learned_faqs WHERE tenant_id=$1 AND id::text LIKE $2 || '%' LIMIT 2", [tenantId, idOrPrefix],
  );
  if (rows.length !== 1) throw new Error(rows.length ? `El prefijo ${idOrPrefix} es ambiguo.` : `No encontré la FAQ ${idOrPrefix}.`);
  return rows[0];
}

/** Aprueba una FAQ (opcionalmente corregida) y la convierte en documento del conocimiento. */
export async function approveFaq(tenantId: string, idOrPrefix: string, edits: { question?: string; answer?: string; reviewer?: string } = {}) {
  const faq = await getFaq(tenantId, idOrPrefix);
  if (faq.status !== "pending") throw new Error(`La FAQ ${faq.id.slice(0, 8)} ya está ${faq.status}.`);
  const question = edits.question ?? faq.question;
  const answer = edits.answer ?? faq.answer;
  const doc = await addDocument(tenantId, {
    title: question, content: `Pregunta: ${question}\nRespuesta: ${answer}`, source: "faq", sourceRef: faq.id, tags: ["faq"],
  });
  await query(
    `UPDATE learned_faqs SET status='approved', question=$3, answer=$4, document_id=$5, reviewed_by=$6, reviewed_at=now()
     WHERE tenant_id=$1 AND id=$2`,
    [tenantId, faq.id, question, answer, doc.id, edits.reviewer ?? process.env.USER ?? "cli"],
  );
  return { faqId: faq.id, documentId: doc.id };
}

export async function rejectFaq(tenantId: string, idOrPrefix: string, reviewer?: string) {
  const faq = await getFaq(tenantId, idOrPrefix);
  await query(
    "UPDATE learned_faqs SET status='rejected', reviewed_by=$3, reviewed_at=now() WHERE tenant_id=$1 AND id=$2",
    [tenantId, faq.id, reviewer ?? process.env.USER ?? "cli"],
  );
  return faq;
}
