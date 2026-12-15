// Model layer: the one place to switch providers.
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
      throw new Error(`Unknown LLM_PROVIDER: ${config.llmProvider}`);
  }
}

export const modelLabel = () => (config.llmProvider === "fake" ? "fake" : `${config.llmProvider}:${config.llmModel}`);

/** Generates text without tools (learning, descriptions). */
export async function complete(system: string, messages: ModelMessage[]): Promise<string> {
  const { text } = await generateText({ model: chatModel(), system, messages });
  return text.trim();
}

export type ToolTrace = { name: string; input: unknown; output: unknown };

/** Generates the agent's reply, letting it use tools for a few steps. */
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
  if (config.embeddingProvider !== "openai") throw new Error(`Unknown EMBEDDING_PROVIDER: ${config.embeddingProvider}`);
  const { embeddings } = await embedMany({ model: openai.embedding(config.embeddingModel), values: texts });
  for (const e of embeddings) {
    if (e.length !== config.embeddingDim) {
      throw new Error(`The model returned ${e.length}-dimension vectors but EMBEDDING_DIM is ${config.embeddingDim}.`);
    }
  }
  return embeddings;
}

/** Transcribes a voice note. Returns null when transcription is off. */
export async function transcribe(audio: Uint8Array): Promise<string | null> {
  switch (config.transcriptionProvider) {
    case "off":
      return null;
    case "fake":
      // In tests the "audio" is plain text: the whole flow runs without keys.
      return new TextDecoder().decode(audio).trim();
    case "openai": {
      const { text } = await sdkTranscribe({ model: openai.transcription(config.transcriptionModel), audio });
      return text.trim();
    }
    default:
      throw new Error(`Unknown TRANSCRIPTION_PROVIDER: ${config.transcriptionProvider}`);
  }
}

const DESCRIBE_PROMPT = `DESCRIBE_IMAGE
A customer sent this image to a business over chat. Describe it in one or two sentences for the support
agent: what it shows and what it seems to be for (payment receipt, product, damage, screenshot...).
Copy any useful data verbatim (amounts, references, dates, product names).
Reply only with the description, in English.`;

/** Turns an image into text so the agent, the history and learning can use it. */
export async function describeImage(image: Uint8Array, mediaType: string): Promise<string> {
  return complete(DESCRIBE_PROMPT, [{
    role: "user",
    content: [{ type: "file", data: image, mediaType }],
  }]);
}

// ---------- Test mode without keys ----------

/** Hashed bag-of-words vector. Not semantic, but enough to test the whole flow. */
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
