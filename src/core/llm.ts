// Capa de modelos: un solo lugar para cambiar de proveedor.
import { generateText, embedMany } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { anthropic } from "@ai-sdk/anthropic";
import { createHash } from "node:crypto";
import { config } from "./config.js";

export type ChatMessage = { role: "user" | "assistant"; content: string };

const openai = createOpenAI(config.openaiBaseUrl ? { baseURL: config.openaiBaseUrl } : {});

function chatModel() {
  switch (config.llmProvider) {
    case "openai":
      return openai(config.llmModel);
    case "anthropic":
      return anthropic(config.llmModel);
    default:
      throw new Error(`LLM_PROVIDER desconocido: ${config.llmProvider}`);
  }
}

/** Genera texto. Con LLM_PROVIDER=fake devuelve una respuesta determinista para pruebas. */
export async function complete(system: string, messages: ChatMessage[]): Promise<string> {
  if (config.llmProvider === "fake") return fakeComplete(system, messages);
  const { text } = await generateText({ model: chatModel(), system, messages });
  return text.trim();
}

export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (config.embeddingProvider === "fake") return texts.map((t) => fakeEmbedding(t, config.embeddingDim));
  if (config.embeddingProvider !== "openai") throw new Error(`EMBEDDING_PROVIDER desconocido: ${config.embeddingProvider}`);
  const { embeddings } = await embedMany({ model: openai.embedding(config.embeddingModel), values: texts });
  for (const e of embeddings) {
    if (e.length !== config.embeddingDim) {
      throw new Error(`El modelo devolvió vectores de ${e.length} dimensiones y EMBEDDING_DIM es ${config.embeddingDim}.`);
    }
  }
  return embeddings;
}

// ---------- Modo de prueba sin llaves ----------

/** Vector de "bolsa de palabras" con hashing. No es semántico, pero permite probar todo el flujo. */
export function fakeEmbedding(text: string, dim: number): number[] {
  const v = new Array(dim).fill(0);
  const words = text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").match(/[a-z0-9ñ]{3,}/g) ?? [];
  for (const w of words) {
    const h = createHash("md5").update(w).digest();
    v[h.readUInt32LE(0) % dim] += 1;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

function fakeComplete(system: string, messages: ChatMessage[]): string {
  if (system.includes("EXTRAER_FAQ")) {
    // Empareja cada respuesta de un asesor con el último mensaje del cliente antes de ella.
    const lines = (messages.at(-1)?.content ?? "").split("\n");
    const pairs: { question: string; answer: string }[] = [];
    lines.forEach((l, i) => {
      if (!l.startsWith("Asesor: ")) return;
      const q = lines.slice(0, i).reverse().find((x) => x.startsWith("Cliente: "));
      if (q) pairs.push({ question: q.slice(9), answer: l.slice(8) });
    });
    return JSON.stringify(pairs);
  }
  const question = messages.at(-1)?.content ?? "";
  if (/queja|reclamo|humano|persona|devolver|devoluci/i.test(question)) return "TRANSFERIR: el cliente necesita a una persona";
  const ctx = system.split("### Contexto")[1]?.split("###")[0]?.trim() ?? "";
  if (!ctx || ctx.startsWith("(sin resultados)")) return "TRANSFERIR: no encontré información para responder";
  const first = ctx.split(/\n\n/)[0].replace(/^\[\d+\][^\n]*\n/, "");
  return `Según nuestra información: ${first.slice(0, 400)}`;
}
