// Capa de modelos: un solo lugar para cambiar de proveedor.
import { generateText, embedMany, transcribe as sdkTranscribe, isStepCount, type ModelMessage, type ToolSet } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { anthropic } from "@ai-sdk/anthropic";
import { createHash } from "node:crypto";
import { config } from "./config.js";
import { createFakeModel } from "./fake-model.js";

export type ChatMessage = { role: "user" | "assistant"; content: string };

const openai = createOpenAI(config.openaiBaseUrl ? { baseURL: config.openaiBaseUrl } : {});

function chatModel() {
  switch (config.llmProvider) {
    case "openai":
      return openai(config.llmModel);
    case "anthropic":
      return anthropic(config.llmModel);
    case "fake":
      return createFakeModel();
    default:
      throw new Error(`LLM_PROVIDER desconocido: ${config.llmProvider}`);
  }
}

export const modelLabel = () => (config.llmProvider === "fake" ? "fake" : `${config.llmProvider}:${config.llmModel}`);

/** Genera texto sin herramientas (aprendizaje, descripciones). */
export async function complete(system: string, messages: ModelMessage[]): Promise<string> {
  const { text } = await generateText({ model: chatModel(), system, messages });
  return text.trim();
}

export type ToolTrace = { name: string; input: unknown; output: unknown };

/** Genera la respuesta del agente, dejándole usar herramientas durante unos pasos. */
export async function respond(system: string, messages: ModelMessage[], tools: ToolSet = {}) {
  const hasTools = Object.keys(tools).length > 0;
  const result = await generateText({
    model: chatModel(), system, messages,
    ...(hasTools ? { tools, stopWhen: isStepCount(config.maxToolSteps) } : {}),
  });
  const trace: ToolTrace[] = [];
  for (const step of result.steps) {
    for (const r of step.toolResults as any[]) trace.push({ name: r.toolName, input: r.input, output: r.output });
  }
  return { text: result.text.trim(), tools: trace };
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

/** Transcribe una nota de voz. Devuelve null si la transcripción está apagada. */
export async function transcribe(audio: Uint8Array): Promise<string | null> {
  switch (config.transcriptionProvider) {
    case "off":
      return null;
    case "fake":
      // En pruebas el "audio" es texto plano: así se comprueba todo el flujo sin llaves.
      return new TextDecoder().decode(audio).trim();
    case "openai": {
      const { text } = await sdkTranscribe({ model: openai.transcription(config.transcriptionModel), audio });
      return text.trim();
    }
    default:
      throw new Error(`TRANSCRIPTION_PROVIDER desconocido: ${config.transcriptionProvider}`);
  }
}

const DESCRIBE_PROMPT = `DESCRIBIR_IMAGEN
Un cliente envió esta imagen por chat a una empresa. Descríbela en una o dos frases para el asesor
que la va a atender: qué se ve y para qué parece enviarla (comprobante de pago, producto, daño, captura...).
Copia textual los datos útiles que aparezcan (valores, referencias, fechas, nombres de productos).
Responde solo con la descripción, en español.`;

/** Convierte una imagen en texto para que el agente, el historial y el aprendizaje la entiendan. */
export async function describeImage(image: Uint8Array, mediaType: string): Promise<string> {
  return complete(DESCRIBE_PROMPT, [{
    role: "user",
    content: [{ type: "file", data: image, mediaType }],
  }]);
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
