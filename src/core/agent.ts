// The agent: searches the tenant's knowledge, calls its tools and answers or hands off to a human.
import { respond, type ChatMessage, type ToolTrace } from "./llm.js";
import { search, type SearchHit } from "./knowledge.js";
import { listTools, toToolSet } from "./tools.js";
import type { Tenant } from "./tenants.js";

export const HANDOFF_CATEGORIES = ["no_info", "asked_for_human", "complaint", "payment", "upset", "other"] as const;
export type HandoffCategory = (typeof HANDOFF_CATEGORIES)[number];

export type AgentReply =
  | { kind: "answer"; text: string; sources: SearchHit[]; tools: ToolTrace[] }
  | { kind: "handoff"; reason: string; category: HandoffCategory; text: string; sources: SearchHit[]; tools: ToolTrace[] };

const HANDOFF_MARK = "HANDOFF:";
export const DEFAULT_HANDOFF_MESSAGE = "Let me connect you with someone from our team. They'll reply shortly.";

const BASE_PROMPT = `You are the customer support assistant of {{BUSINESS}} on WhatsApp, Instagram and Messenger.
Always reply in the customer's language, in short and friendly sentences, as in a chat.
Use ONLY the information in the Context section and what your tools return. Never make up prices, hours, policies or data.
Customers sometimes send several messages in a row: answer all of them in a single reply.
Images and voice notes reach you as a description or a transcript in square brackets.
If an attachment could not be processed, ask the customer to type it instead.
If the information is not enough to answer, if the customer asks for a person, if they are upset,
or if the topic is a complaint, a payment or something sensitive, reply only with:
${HANDOFF_MARK} [category] <short reason, in English>
<one short line for the customer, in their language, saying a person will take over>
Categories: ${HANDOFF_CATEGORIES.join(", ")}.`;

const TOOLS_PROMPT = `### Tools
You have tools that query the business's systems live (orders, inventory, appointments...).
Use them when the customer asks about something only those systems know. If you are missing data to call them
(for example, the order number), ask the customer for it. If a tool fails, hand off to a human.`;

export function buildSystemPrompt(tenant: Tenant, hits: SearchHit[], withTools = false): string {
  const context = hits.length
    ? hits.map((h, i) => `[${i + 1}] ${h.title}\n${h.content}`).join("\n\n")
    : "(no results)";
  return [
    BASE_PROMPT.replace("{{BUSINESS}}", tenant.name),
    tenant.system_prompt ? `### Business instructions\n${tenant.system_prompt}` : "",
    withTools ? TOOLS_PROMPT : "",
    `### Context\n${context}`,
    "###",
  ].filter(Boolean).join("\n\n");
}

/** "HANDOFF: [complaint] double charge\nA person will help you now" → category, reason and customer message. */
export function parseHandoff(text: string): { category: HandoffCategory; reason: string; message?: string } | null {
  const i = text.indexOf(HANDOFF_MARK);
  // It only counts when the mark opens the reply, not when the model quotes it.
  if (i < 0 || text.slice(0, i).trim().length > 0) return null;
  const [first, ...rest] = text.slice(i + HANDOFF_MARK.length).trim().split("\n");
  const m = first.match(/^\[([^\]]+)\]\s*(.*)$/);
  const raw = (m?.[1] ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  const category = (HANDOFF_CATEGORIES as readonly string[]).includes(raw) ? (raw as HandoffCategory) : "other";
  const message = rest.join("\n").trim();
  return { category, reason: (m ? m[2] : first).trim() || "no reason given", ...(message ? { message } : {}) };
}

export async function answer(tenant: Tenant, history: ChatMessage[], question: string): Promise<AgentReply> {
  // Search with the question plus a bit of history, so "and how much is it?" makes sense.
  const lastUser = history.filter((m) => m.role === "user").slice(-2).map((m) => m.content).join(" ");
  const [hits, tools] = await Promise.all([search(tenant.id, `${lastUser} ${question}`.trim()), listTools(tenant.id, true)]);
  const messages: ChatMessage[] = [...history, { role: "user", content: question }];
  const { text, tools: trace } = await respond(buildSystemPrompt(tenant, hits, tools.length > 0), messages, toToolSet(tools));

  const handoff = parseHandoff(text);
  if (handoff || !text) {
    const h = handoff ?? { category: "other" as const, reason: "the model returned no answer" };
    // The business's own message wins; otherwise the one the model wrote in the customer's language.
    const customerText = (tenant.settings?.handoff_message as string | undefined) ?? (handoff?.message || DEFAULT_HANDOFF_MESSAGE);
    return { kind: "handoff", category: h.category, reason: h.reason, text: customerText, sources: hits, tools: trace };
  }
  return { kind: "answer", text, sources: hits, tools: trace };
}
