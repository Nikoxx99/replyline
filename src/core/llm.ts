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

/** Cloudflare Workers AI speaks the OpenAI protocol for chat and embeddings, and its own for audio. */
function cloudflare() {
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!config.cloudflareAccountId || !token) throw new ModelSetupError("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN to use Cloudflare Workers AI.");
  return { token, url: `${config.cloudflareApiUrl}/accounts/${config.cloudflareAccountId}/ai` };
}
/** Where Workers AI departs from the OpenAI protocol. */
const workersAiFetch: typeof fetch = (url, init) => {
  if (typeof init?.body !== "string") return fetch(url, init);
  const body = JSON.parse(init.body);
  // It rejects the null content of a message that only calls tools.
  for (const m of body.messages ?? []) m.content ??= "";
  // Its open models think anyway with an effort of "none"; their chat template has the real switch.
  if (body.reasoning_effort === "none") { delete body.reasoning_effort; body.chat_template_kwargs = { enable_thinking: false }; }
  return fetch(url, { ...init, body: JSON.stringify(body) });
};
const loadCloudflare = lazy(async () => {
  const { url, token } = cloudflare();
  return (await import("@ai-sdk/openai")).createOpenAI({ baseURL: `${url}/v1`, apiKey: token, name: "cloudflare", fetch: workersAiFetch });
});

/** The configuration cannot work as it is: retrying does not help. */
class ModelSetupError extends Error {}

async function chatModel(name = config.llmModel) {
  if (config.llmProvider !== "fake" && !name) throw new ModelSetupError(`Set LLM_MODEL for LLM_PROVIDER=${config.llmProvider}.`);
  if (config.llmProvider === "openai") return (await loadOpenAI())(name);
  if (config.llmProvider === "anthropic") return (await loadAnthropic()).anthropic(name);
  if (config.llmProvider === "cloudflare") return (await loadCloudflare()).chat(name);
  if (config.llmProvider === "fake") return (await loadFake()).createFakeModel();
  throw new Error(`Unknown LLM_PROVIDER: ${config.llmProvider}`);
}

export const modelLabel = () => (config.llmProvider === "fake" ? "fake" : `${config.llmProvider}:${config.llmModel}`);

/** The settings every answer shares: its size, its time limit and how much the model thinks. */
function limits(effort = config.reasoningEffort) {
  // forceReasoning: the SDK drops the effort for models it does not know, such as those of a compatible server.
  const options: Record<string, Record<string, string | boolean>> = config.llmProvider === "anthropic" ? { anthropic: { effort } }
    : { openai: { reasoningEffort: effort, forceReasoning: true, ...(config.llmProvider === "cloudflare" ? { systemMessageMode: "system" } : {}) } };
  return {
    maxOutputTokens: config.maxOutputTokens,
    // A hung provider must not hold the conversation: the turn fails and is retried.
    abortSignal: AbortSignal.timeout(config.llmTimeoutMs),
    ...(effort ? { providerOptions: options } : {}),
  };
}

const NO_CREDIT = /insufficient_quota|exceeded your current quota|billing_hard_limit|credit balance is too low|daily free allocation/i;

/**
 * Whether the provider refuses the account or its setup: no credit left, a bad key, a model that no longer exists.
 * Waiting does not fix it, so the conversation goes to a person at once.
 */
export function isModelRefusal(e: any): boolean {
  const err = e?.lastError ?? e;
  if (err instanceof ModelSetupError || err?.name === "AI_LoadAPIKeyError") return true;
  if (err?.name !== "AI_APICallError") return false;
  // Providers report an account without credit as a 429 (OpenAI, Cloudflare) or a 400 (Anthropic), like passing errors.
  return [401, 402, 403, 404, 410].includes(err.statusCode) || NO_CREDIT.test(`${err.message} ${err.responseBody ?? ""}`);
}

/**
 * Whether an error means the model provider is down or overloaded (rate limits, 5xx, timeouts), not that the
 * request was wrong. Turns wait out such outages instead of using up their attempts.
 */
export function isModelOutage(e: any): boolean {
  if (isModelRefusal(e)) return false;
  const err = e?.lastError ?? e;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return true;
  const s = err?.statusCode;
  if (typeof s === "number") return s === 408 || s === 429 || s >= 500;
  return err?.isRetryable === true;
}

/**
 * Open models leak their inner channels into the answer: Gemma writes "<|channel>thought ... <channel|>" now and then
 * even with thinking off, others "<think>". None of it is for the customer; a block that never closes hides the rest.
 */
export const visibleText = (text: string) =>
  text.replace(/<\|(channel|tool_call|tool_response)>[\s\S]*?(?:<\1\|>|$)/g, "").replace(/<think>[\s\S]*?(?:<\/think>|$)/g, "")
    .replace(/<\|?(?:channel|tool_call|tool_response|turn|think)\|?>|<\/think>/g, "").trim();

/** Generates text without tools (learning, descriptions). */
export async function complete(system: string, messages: ModelMessage[], name?: string): Promise<string> {
  await assertBudget();
  const [{ generateText }, model] = await Promise.all([loadAi(), chatModel(name)]);
  // The effort is set for the answering model; another one keeps its own default.
  const { text, totalUsage } = await generateText({ model, system, messages, ...limits(name && name !== config.llmModel ? "" : undefined) });
  await recordUsage("chat", { input: totalUsage.inputTokens, output: totalUsage.outputTokens });
  return visibleText(text);
}

/** Generates the agent's reply, letting it use tools for a few steps. */
export async function respond(system: string, messages: ModelMessage[], tools: ToolSet = {}) {
  const hasTools = Object.keys(tools).length > 0;
  await assertBudget();
  const [{ generateText, isStepCount }, model] = await Promise.all([loadAi(), chatModel()]);
  const result = await generateText({
    model, system, messages, ...limits(),
    ...(hasTools ? { tools, stopWhen: isStepCount(config.maxToolSteps) } : {}),
  });
  await recordUsage("chat", { input: result.totalUsage.inputTokens, output: result.totalUsage.outputTokens });
  const trace: ToolTrace[] = [];
  for (const step of result.steps) for (const r of step.toolResults as any[]) trace.push({ name: r.toolName, input: r.input, output: r.output });
  return { text: visibleText(result.text), tools: trace, cutShort: result.finishReason === "length" };
}

export async function embed(texts: string[]): Promise<number[][]> {
  if (!texts.length) return [];
  await assertBudget();
  if (config.embeddingProvider === "fake") {
    await recordUsage("embedding", { input: texts.reduce((n, t) => n + Math.ceil(t.length / 4), 0) });
    return texts.map((t) => fakeEmbedding(t, config.embeddingDim));
  }
  if (config.embeddingProvider !== "openai" && config.embeddingProvider !== "cloudflare") throw new Error(`Unknown EMBEDDING_PROVIDER: ${config.embeddingProvider}`);
  const [{ embedMany }, provider] = await Promise.all([loadAi(), config.embeddingProvider === "openai" ? loadOpenAI() : loadCloudflare()]);
  const { embeddings, usage } = await embedMany({
    model: provider.embedding(config.embeddingModel), values: texts, abortSignal: AbortSignal.timeout(config.llmTimeoutMs),
  });
  // Some providers do not report what an embedding used.
  await recordUsage("embedding", { input: usage?.tokens || texts.reduce((n, t) => n + Math.ceil(t.length / 4), 0) });
  for (const e of embeddings) if (e.length !== config.embeddingDim) throw new Error(`The model returned ${e.length}-dimension vectors but EMBEDDING_DIM is ${config.embeddingDim}.`);
  return embeddings;
}

/** Transcribes a voice note. Returns null when transcription is off. */
export async function transcribe(audio: Uint8Array): Promise<string | null> {
  if (config.transcriptionProvider === "off") return null;
  // In tests the "audio" is plain text: the whole flow runs without keys.
  if (config.transcriptionProvider === "fake") return new TextDecoder().decode(audio).trim();
  if (config.transcriptionProvider === "cloudflare") return transcribeOnCloudflare(audio);
  if (config.transcriptionProvider !== "openai") throw new Error(`Unknown TRANSCRIPTION_PROVIDER: ${config.transcriptionProvider}`);
  const [{ transcribe: sdkTranscribe }, openai] = await Promise.all([loadAi(), loadOpenAI()]);
  return (await sdkTranscribe({
    model: openai.transcription(config.transcriptionModel), audio, abortSignal: AbortSignal.timeout(config.llmTimeoutMs),
  })).text.trim();
}

async function transcribeOnCloudflare(audio: Uint8Array): Promise<string> {
  const { url: base, token } = cloudflare();
  const url = `${base}/run/${config.transcriptionModel}`;
  const res = await fetch(url, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    // The voice filter keeps Whisper from inventing words in a silent note.
    body: JSON.stringify({ audio: Buffer.from(audio).toString("base64"), vad_filter: true }),
    signal: AbortSignal.timeout(config.llmTimeoutMs),
  });
  const responseBody = await res.text();
  let body: any;
  try { body = JSON.parse(responseBody); } catch {}
  if (!res.ok || typeof body?.result?.text !== "string") {
    const { APICallError } = await loadAi();
    throw new APICallError({
      message: body?.errors?.[0]?.message ?? `Transcription returned ${res.status}.`,
      url, requestBodyValues: { model: config.transcriptionModel }, statusCode: res.status, responseBody,
    });
  }
  return body.result.text.trim();
}

const DESCRIBE_PROMPT = `DESCRIBE_IMAGE
Describe this customer chat image in 1-2 English sentences for support: what it shows and its purpose (receipt, product, damage, screenshot...). For food, list each item you can recognize and its visible amount. Copy verbatim any key data (amounts, references, dates, product names). Reply only with the description.`;

/** Turns an image into text so the agent, the history and learning can use it. */
export const describeImage = (image: Uint8Array, mediaType: string) =>
  complete(DESCRIBE_PROMPT, [{ role: "user", content: [{ type: "file", data: image, mediaType }] }], config.imageModel || undefined);

/** A small solid square, as a PNG file. */
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUElEQVR42u3PQQkAAAgEsItiVKMZzQi+hcEKLNXzWgQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQErsACSrsBS39SgMUAAAAASUVORK5CYII=", "base64");

/** One second of silence, as a WAV file. */
function silence(): Uint8Array {
  const rate = 16_000, size = rate * 2;
  const wav = Buffer.alloc(44 + size);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + size, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(size, 40);
  return wav;
}

export type ModelCheck = { setting: "LLM_MODEL" | "IMAGE_MODEL" | "EMBEDDING_MODEL" | "TRANSCRIPTION_MODEL"; model: string; error?: unknown };

/** Makes one small real call to each configured model: a key that exists may still have no credit or no access. */
export async function checkModels(): Promise<ModelCheck[]> {
  const calls = [
    ["LLM_MODEL", config.llmProvider, config.llmModel, async () => {
      if (!(await respond("Reply with the word OK.", [{ role: "user", content: "Are you there?" }])).text) throw new Error("The model returned no text. Raise MAX_OUTPUT_TOKENS or lower LLM_REASONING_EFFORT.");
    }],
    ["IMAGE_MODEL", config.images && config.imageModel ? config.llmProvider : "off", config.imageModel, () => describeImage(PIXEL, "image/png")],
    ["EMBEDDING_MODEL", config.embeddingProvider, config.embeddingModel, () => embed(["opening hours"])],
    ["TRANSCRIPTION_MODEL", config.transcriptionProvider, config.transcriptionModel, () => transcribe(silence())],
  ] as const;
  return Promise.all(calls.filter(([, provider]) => provider !== "fake" && provider !== "off").map(async ([setting, provider, name, call]) => {
    const model = `${provider}:${name}`;
    try { await call(); return { setting, model }; } catch (error) { return { setting, model, error }; }
  }));
}

/** Hashed bag-of-words vector. Not semantic, but enough to test the whole flow. */
export function fakeEmbedding(text: string, dim: number): number[] {
  const v = new Array(dim).fill(0);
  for (const w of stripAccents(text).match(/[a-z0-9ñ]{3,}/g) ?? []) v[createHash("md5").update(w).digest().readUInt32LE(0) % dim] += 1;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}
