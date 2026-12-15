// Model layer: the one place to switch providers.
// Heavy SDK and provider modules are lazy-loaded on first use so CLI commands and server startup stay lean.
import type { ModelMessage, ToolSet } from "ai";
import { createHash } from "node:crypto";
import { config } from "./config.js";
import { assertBudget, recordUsage } from "./budget.js";

export type ChatMessage = { role: "user" | "assistant"; content: string };

let aiMod: Promise<typeof import("ai")> | undefined;
const loadAi = () => (aiMod ??= import("ai"));

let openaiClient: Promise<ReturnType<typeof import("@ai-sdk/openai").createOpenAI>> | undefined;
const loadOpenAI = () =>
  (openaiClient ??= import("@ai-sdk/openai").then(({ createOpenAI }) =>
    createOpenAI(config.openaiBaseUrl ? { baseURL: config.openaiBaseUrl } : {}),
  ));

let anthropicMod: Promise<typeof import("@ai-sdk/anthropic")> | undefined;
const loadAnthropic = () => (anthropicMod ??= import("@ai-sdk/anthropic"));

let fakeModelMod: Promise<typeof import("./fake-model.js")> | undefined;
const loadFakeModel = () => (fakeModelMod ??= import("./fake-model.js"));

async function chatModel() {
  switch (config.llmProvider) {
    case "openai":
      return (await loadOpenAI())(config.llmModel);
    case "anthropic":
      return (await loadAnthropic()).anthropic(config.llmModel);
    case "fake":
      return (await loadFakeModel()).createFakeModel();
    default:
      throw new Error(`Unknown LLM_PROVIDER: ${config.llmProvider}`);
  }
}

export const modelLabel = () => (config.llmProvider === "fake" ? "fake" : `${config.llmProvider}:${config.llmModel}`);

/** Generates text without tools (learning, descriptions). */
export async function complete(system: string, messages: ModelMessage[]): Promise<string> {
  await assertBudget();
  const [{ generateText }, model] = await Promise.all([loadAi(), chatModel()]);
  const { text, totalUsage } = await generateText({
    model, system, messages, maxOutputTokens: config.maxOutputTokens, abortSignal: AbortSignal.timeout(config.llmTimeoutMs),
  });
  await recordUsage("chat", { input: totalUsage.inputTokens, output: totalUsage.outputTokens });
  return text.trim();
}

export type ToolTrace = { name: string; input: unknown; output: unknown };

/** Generates the agent's reply, letting it use tools for a few steps. */
export async function respond(system: string, messages: ModelMessage[], tools: ToolSet = {}) {
  const hasTools = Object.keys(tools).length > 0;
  await assertBudget();
  const [{ generateText, isStepCount }, model] = await Promise.all([loadAi(), chatModel()]);
  const result = await generateText({
    model, system, messages,
    maxOutputTokens: config.maxOutputTokens,
    // A hung provider must not hold the conversation: the turn fails and is retried.
    abortSignal: AbortSignal.timeout(config.llmTimeoutMs),
    ...(hasTools ? { tools, stopWhen: isStepCount(config.maxToolSteps) } : {}),
  });
  await recordUsage("chat", { input: result.totalUsage.inputTokens, output: result.totalUsage.outputTokens });
  const trace: ToolTrace[] = [];
  for (const step of result.steps) {
    for (const r of step.toolResults as any[]) trace.push({ name: r.toolName, input: r.input, output: r.output });
  }
  return { text: result.text.trim(), tools: trace };
}

export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  await assertBudget();
  if (config.embeddingProvider === "fake") {
    await recordUsage("embedding", { input: texts.reduce((n, t) => n + Math.ceil(t.length / 4), 0) });
    return texts.map((t) => fakeEmbedding(t, config.embeddingDim));
  }
  if (config.embeddingProvider !== "openai") throw new Error(`Unknown EMBEDDING_PROVIDER: ${config.embeddingProvider}`);
  const [{ embedMany }, openai] = await Promise.all([loadAi(), loadOpenAI()]);
  const { embeddings, usage } = await embedMany({ model: openai.embedding(config.embeddingModel), values: texts });
  await recordUsage("embedding", { input: usage?.tokens });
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
      const [{ transcribe: sdkTranscribe }, openai] = await Promise.all([loadAi(), loadOpenAI()]);
      const { text } = await sdkTranscribe({ model: openai.transcription(config.transcriptionModel), audio });
      return text.trim();
    }
    default:
      throw new Error(`Unknown TRANSCRIPTION_PROVIDER: ${config.transcriptionProvider}`);
  }
}

const DESCRIBE_PROMPT = `DESCRIBE_IMAGE
Describe this customer chat image in 1-2 English sentences for support: what it shows and its purpose (receipt, product, damage, screenshot...). Copy verbatim any key data (amounts, references, dates, product names). Reply only with the description.`;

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
