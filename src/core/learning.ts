// Learning: every resolved conversation proposes FAQs.
// Nothing enters the knowledge base until a person approves it (CLI or web panel).
import { complete } from "./llm.js";
import { query } from "./db.js";
import { addDocument } from "./knowledge.js";
import { getTranscript, logEvent } from "./conversations.js";
import { BudgetExceededError, withTenant } from "./budget.js";
import type { Tenant } from "./tenants.js";

export type LearnedFaq = {
  id: string; conversation_id: number | null; question: string; answer: string;
  status: "pending" | "approved" | "rejected"; document_id: string | null; created_at: Date;
};

const EXTRACT_PROMPT = `EXTRACT_FAQ
You read a customer support conversation. Extract the questions the customer asked that
a human agent (or the assistant) answered correctly, in a way useful to other customers.
Rules:
- Generalize the question (no names, phones, emails, addresses or order numbers).
- The answer must work for any customer; remove personal data.
- Skip greetings, one-off complaints and topics that only apply to that customer.
- Write each question and answer in the language of the conversation.
- If there is nothing reusable, return [].
Return ONLY a JSON array: [{"question": "...", "answer": "..."}]`;

/** Removes emails, phone numbers and long numbers before saving. */
export function redact(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]");
}

/** Learning on resolve, metered against the tenant. Null when its AI budget is used up (learning just skips). */
export async function learnOnce(tenant: Tenant, conversationId: number): Promise<LearnedFaq[] | null> {
  try {
    return await withTenant(tenant, () => learnFromConversation(tenant.id, conversationId));
  } catch (e) {
    if (e instanceof BudgetExceededError) return null;
    throw e;
  }
}

export async function learnFromConversation(tenantId: string, conversationId: number): Promise<LearnedFaq[]> {
  const transcript = await getTranscript(tenantId, conversationId);
  // Only worth it if someone besides the customer replied.
  if (!transcript.some((m) => m.role === "human" || m.role === "bot")) return [];
  const label = { customer: "Customer", bot: "Assistant", human: "Agent" } as const;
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
  if (rows.length !== 1) throw new Error(rows.length ? `The prefix ${idOrPrefix} is ambiguous.` : `FAQ ${idOrPrefix} not found.`);
  return rows[0];
}

/** Approves a FAQ (optionally corrected) and turns it into a knowledge document. */
export async function approveFaq(tenantId: string, idOrPrefix: string, edits: { question?: string; answer?: string; reviewer?: string } = {}) {
  const faq = await getFaq(tenantId, idOrPrefix);
  if (faq.status !== "pending") throw new Error(`FAQ ${faq.id.slice(0, 8)} is already ${faq.status}.`);
  const question = edits.question ?? faq.question;
  const answer = edits.answer ?? faq.answer;
  const doc = await addDocument(tenantId, {
    title: question, content: `Question: ${question}\nAnswer: ${answer}`, source: "faq", sourceRef: faq.id, tags: ["faq"],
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
