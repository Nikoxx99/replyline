// El agente: busca en el conocimiento de la empresa, responde o pasa a un humano.
import { complete, type ChatMessage } from "./llm.js";
import { search, type SearchHit } from "./knowledge.js";
import type { Tenant } from "./tenants.js";

export type AgentReply =
  | { kind: "answer"; text: string; sources: SearchHit[] }
  | { kind: "handoff"; reason: string; text: string; sources: SearchHit[] };

const HANDOFF_MARK = "TRANSFERIR:";

const BASE_PROMPT = `Eres el asistente de atención al cliente de {{EMPRESA}} en WhatsApp, Instagram y Messenger.
Responde en el idioma del cliente, con frases cortas y cordiales, como en un chat.
Usa SOLO la información de la sección Contexto. No inventes precios, horarios, políticas ni datos.
Si el Contexto no alcanza para responder, si el cliente pide hablar con una persona, si está molesto,
o si el tema es un reclamo, un pago o algo delicado, responde únicamente:
${HANDOFF_MARK} <motivo breve>`;

export function buildSystemPrompt(tenant: Tenant, hits: SearchHit[]): string {
  const context = hits.length
    ? hits.map((h, i) => `[${i + 1}] ${h.title}\n${h.content}`).join("\n\n")
    : "(sin resultados)";
  return [
    BASE_PROMPT.replace("{{EMPRESA}}", tenant.name),
    tenant.system_prompt ? `### Instrucciones de la empresa\n${tenant.system_prompt}` : "",
    `### Contexto\n${context}`,
    "###",
  ].filter(Boolean).join("\n\n");
}

export async function answer(tenant: Tenant, history: ChatMessage[], question: string): Promise<AgentReply> {
  // Se busca con la pregunta y un poco de historial, para que "¿y cuánto cuesta?" tenga sentido.
  const lastUser = history.filter((m) => m.role === "user").slice(-2).map((m) => m.content).join(" ");
  const hits = await search(tenant.id, `${lastUser} ${question}`.trim());
  const messages: ChatMessage[] = [...history, { role: "user", content: question }];
  const text = await complete(buildSystemPrompt(tenant, hits), messages);

  if (text.startsWith(HANDOFF_MARK)) {
    const reason = text.slice(HANDOFF_MARK.length).trim() || "sin motivo";
    const handoffText = (tenant.settings?.handoff_message as string) ??
      "Te comunico con una persona de nuestro equipo, en un momento te responde.";
    return { kind: "handoff", reason, text: handoffText, sources: hits };
  }
  return { kind: "answer", text, sources: hits };
}
