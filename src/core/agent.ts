// El agente: busca en el conocimiento de la empresa, consulta sus herramientas y responde o pasa a un humano.
import { respond, type ChatMessage, type ToolTrace } from "./llm.js";
import { search, type SearchHit } from "./knowledge.js";
import { listTools, toToolSet } from "./tools.js";
import type { Tenant } from "./tenants.js";

export const HANDOFF_CATEGORIES = ["sin_informacion", "pide_persona", "reclamo", "pago", "molesto", "otro"] as const;
export type HandoffCategory = (typeof HANDOFF_CATEGORIES)[number];

export type AgentReply =
  | { kind: "answer"; text: string; sources: SearchHit[]; tools: ToolTrace[] }
  | { kind: "handoff"; reason: string; category: HandoffCategory; text: string; sources: SearchHit[]; tools: ToolTrace[] };

const HANDOFF_MARK = "TRANSFERIR:";

const BASE_PROMPT = `Eres el asistente de atención al cliente de {{EMPRESA}} en WhatsApp, Instagram y Messenger.
Responde en el idioma del cliente, con frases cortas y cordiales, como en un chat.
Usa SOLO la información de la sección Contexto y lo que devuelvan tus herramientas. No inventes precios, horarios, políticas ni datos.
El cliente a veces escribe varios mensajes seguidos: respóndelos todos en una sola respuesta.
Si envía una imagen o una nota de voz, verás su descripción o su transcripción entre corchetes.
Si un adjunto no se pudo procesar, pídele que te lo escriba.
Si no alcanza para responder, si el cliente pide hablar con una persona, si está molesto,
o si el tema es un reclamo, un pago o algo delicado, responde únicamente:
${HANDOFF_MARK} [categoría] <motivo breve>
Categorías: ${HANDOFF_CATEGORIES.join(", ")}.`;

const TOOLS_PROMPT = `### Herramientas
Tienes herramientas que consultan los sistemas de la empresa en vivo (pedidos, inventario, citas...).
Úsalas cuando el cliente pregunte por algo que solo esos sistemas saben. Si falta un dato para consultarlas
(por ejemplo, el número de pedido), pídeselo al cliente. Si la herramienta falla, pasa a un humano.`;

export function buildSystemPrompt(tenant: Tenant, hits: SearchHit[], withTools = false): string {
  const context = hits.length
    ? hits.map((h, i) => `[${i + 1}] ${h.title}\n${h.content}`).join("\n\n")
    : "(sin resultados)";
  return [
    BASE_PROMPT.replace("{{EMPRESA}}", tenant.name),
    tenant.system_prompt ? `### Instrucciones de la empresa\n${tenant.system_prompt}` : "",
    withTools ? TOOLS_PROMPT : "",
    `### Contexto\n${context}`,
    "###",
  ].filter(Boolean).join("\n\n");
}

/** "TRANSFERIR: [reclamo] cobro doble" → categoría y motivo. */
export function parseHandoff(text: string): { category: HandoffCategory; reason: string } | null {
  const i = text.indexOf(HANDOFF_MARK);
  // Solo cuenta si la marca abre la respuesta (o la primera línea), no si el modelo la cita.
  if (i < 0 || text.slice(0, i).trim().length > 0) return null;
  const rest = text.slice(i + HANDOFF_MARK.length).trim();
  const m = rest.match(/^\[([^\]]+)\]\s*(.*)$/s);
  const raw = (m?.[1] ?? "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, "_");
  const category = (HANDOFF_CATEGORIES as readonly string[]).includes(raw) ? (raw as HandoffCategory) : "otro";
  return { category, reason: (m ? m[2] : rest).trim() || "sin motivo" };
}

export async function answer(tenant: Tenant, history: ChatMessage[], question: string): Promise<AgentReply> {
  // Se busca con la pregunta y un poco de historial, para que "¿y cuánto cuesta?" tenga sentido.
  const lastUser = history.filter((m) => m.role === "user").slice(-2).map((m) => m.content).join(" ");
  const [hits, tools] = await Promise.all([search(tenant.id, `${lastUser} ${question}`.trim()), listTools(tenant.id, true)]);
  const messages: ChatMessage[] = [...history, { role: "user", content: question }];
  const { text, tools: trace } = await respond(buildSystemPrompt(tenant, hits, tools.length > 0), messages, toToolSet(tools));

  const handoff = parseHandoff(text);
  if (handoff || !text) {
    const handoffText = (tenant.settings?.handoff_message as string) ??
      "Te comunico con una persona de nuestro equipo, en un momento te responde.";
    const h = handoff ?? { category: "otro" as const, reason: "el modelo no devolvió respuesta" };
    return { kind: "handoff", ...h, text: handoffText, sources: hits, tools: trace };
  }
  return { kind: "answer", text, sources: hits, tools: trace };
}
