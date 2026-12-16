// Model layer: the one place to switch providers and meter tenant AI budgets.
// Heavy SDK and provider modules are lazy-loaded on first use so CLI commands and server startup stay lean.
import type { ModelMessage, ToolSet } from "ai";
import { createHash } from "node:crypto";
import { config } from "./config.js";
import { assertBudget, recordUsage } from "./budget.js";
import { stripAccents } from "./flows.js";

export type ChatMessage = { role: "user" | "assistant"; content: string };
export type ToolTrace = { name: string; input: unknown; output: unknown };

const lazy = <T>(fn: () => Promise<T>) => { let p: Promise<T> | undefined; return () => (p ??= fn()); };
const loadAi = lazy(() => import("ai"));
const loadOpenAI = lazy(() => import("@ai-sdk/openai").then(({ createOpenAI }) => createOpenAI(config.openaiBaseUrl ? { baseURL: config.openaiBaseUrl } : {})));
const loadAnthropic = lazy(() => import("@ai-sdk/anthropic"));
const loadFake = lazy(() => import("./fake-model.js"));

async function chatModel() {
  if (config.llmProvider === "openai") return (await loadOpenAI())(config.llmModel);
  if (config.llmProvider === "anthropic") return (await loadAnthropic()).anthropic(config.llmModel);
  if (config.llmProvider === "fake") return (await loadFake()).createFakeModel();
  throw new Error(`Unknown LLM_PROVIDER: ${config.llmProvider}`);
}

export const modelLabel = () => (config.llmProvider === "fake" ? "fake" : `${config.llmProvider}:${config.llmModel}`);

/**
 * Whether an error means the model provider is down or overloaded (rate limits, 5xx, timeouts), not that the
 * request was wrong. Turns wait out such outages instead of using up their attempts.
 */
export function isModelOutage(e: any): boolean {
  const err = e?.lastError ?? e;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return true;
  const s = err?.statusCode;
  if (typeof s === "number") return s === 408 || s === 429 || s >= 500;
  return err?.isRetryable === true;
}

/** Generates text without tools (learning, descriptions). */
export async function complete(system: string, messages: ModelMessage[]): Promise<string> {
  await assertBudget();
  const [{ generateText }, model] = await Promise.all([loadAi(), chatModel()]);
  const { text, totalUsage } = await generateText({ model, system, messages, maxOutputTokens: config.maxOutputTokens, abortSignal: AbortSignal.timeout(config.llmTimeoutMs) });
  await recordUsage("chat", { input: totalUsage.inputTokens, output: totalUsage.outputTokens });
  return text.trim();
}

/** Generates the agent's reply, letting it use tools for a few steps. */
export async function respond(system: string, messages: ModelMessage[], tools: ToolSet = {}) {
  const hasTools = Object.keys(tools).length > 0;
  await assertBudget();
  const [{ generateText, isStepCount }, model] = await Promise.all([loadAi(), chatModel()]);
  const result = await generateText({
    model, system, messages, maxOutputTokens: config.maxOutputTokens,
    // A hung provider must not hold the conversation: the turn fails and is retried.
    abortSignal: AbortSignal.timeout(config.llmTimeoutMs),
    ...(hasTools ? { tools, stopWhen: isStepCount(config.maxToolSteps) } : {}),
  });
  await recordUsage("chat", { input: result.totalUsage.inputTokens, output: result.totalUsage.outputTokens });
  const trace: ToolTrace[] = [];
  for (const step of result.steps) for (const r of step.toolResults as any[]) trace.push({ name: r.toolName, input: r.input, output: r.output });
  return { text: result.text.trim(), tools: trace };
}

export async function embed(texts: string[]): Promise<number[][]> {
  if (!texts.length) return [];
  await assertBudget();
  if (config.embeddingProvider === "fake") {
    await recordUsage("embedding", { input: texts.reduce((n, t) => n + Math.ceil(t.length / 4), 0) });
    return texts.map((t) => fakeEmbedding(t, config.embeddingDim));
  }
  if (config.embeddingProvider !== "openai") throw new Error(`Unknown EMBEDDING_PROVIDER: ${config.embeddingProvider}`);
  const [{ embedMany }, openai] = await Promise.all([loadAi(), loadOpenAI()]);
  const { embeddings, usage } = await embedMany({
    model: openai.embedding(config.embeddingModel), values: texts, abortSignal: AbortSignal.timeout(config.llmTimeoutMs),
  });
  await recordUsage("embedding", { input: usage?.tokens });
  for (const e of embeddings) if (e.length !== config.embeddingDim) throw new Error(`The model returned ${e.length}-dimension vectors but EMBEDDING_DIM is ${config.embeddingDim}.`);
  return embeddings;
}

/** Transcribes a voice note. Returns null when transcription is off. */
export async function transcribe(audio: Uint8Array): Promise<string | null> {
  if (config.transcriptionProvider === "off") return null;
  // In tests the "audio" is plain text: the whole flow runs without keys.
  if (config.transcriptionProvider === "fake") return new TextDecoder().decode(audio).trim();
  if (config.transcriptionProvider !== "openai") throw new Error(`Unknown TRANSCRIPTION_PROVIDER: ${config.transcriptionProvider}`);
  const [{ transcribe: sdkTranscribe }, openai] = await Promise.all([loadAi(), loadOpenAI()]);
  return (await sdkTranscribe({
    model: openai.transcription(config.transcriptionModel), audio, abortSignal: AbortSignal.timeout(config.llmTimeoutMs),
  })).text.trim();
}

const DESCRIBE_PROMPT = `DESCRIBE_IMAGE
Describe this customer chat image in 1-2 English sentences for support: what it shows and its purpose (receipt, product, damage, screenshot...). Copy verbatim any key data (amounts, references, dates, product names). Reply only with the description.`;

/** Turns an image into text so the agent, the history and learning can use it. */
export const describeImage = (image: Uint8Array, mediaType: string) =>
  complete(DESCRIBE_PROMPT, [{ role: "user", content: [{ type: "file", data: image, mediaType }] }]);

/** Hashed bag-of-words vector. Not semantic, but enough to test the whole flow. */
export function fakeEmbedding(text: string, dim: number): number[] {
  const v = new Array(dim).fill(0);
  for (const w of stripAccents(text).match(/[a-z0-9ñ]{3,}/g) ?? []) v[createHash("md5").update(w).digest().readUInt32LE(0) % dim] += 1;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}
