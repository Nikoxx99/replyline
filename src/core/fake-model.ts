// Deterministic fake model (LLM_PROVIDER=fake): lets the whole flow run without API keys,
// tools included, because it goes through the same generateText call as real models.
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4Content } from "@ai-sdk/provider";
import { stripAccents } from "./flows.js";

const textOf = (c: unknown) => typeof c === "string" ? c : Array.isArray(c) ? c.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n") : "";
const fileText = (p: any) => {
  const d = p?.data;
  if (d?.type === "data") return typeof d.data === "string" ? Buffer.from(d.data, "base64").toString("utf8") : new TextDecoder().decode(d.data);
  if (d?.type === "text") return d.text;
  return d instanceof Uint8Array ? new TextDecoder().decode(d) : "";
};

function decide(options: LanguageModelV4CallOptions): LanguageModelV4Content[] {
  const system = options.prompt.filter((m) => m.role === "system").map((m) => m.content).join("\n");
  const last = options.prompt.at(-1);
  const say = (text: string): LanguageModelV4Content[] => [{ type: "text", text }];

  if (system.includes("EXTRACT_FAQ")) {
    // Pairs every agent reply with the customer's last message before it.
    const lines = textOf(last?.content).split("\n"), pairs: { question: string; answer: string }[] = [];
    lines.forEach((l, i) => {
      if (!l.startsWith("Agent: ")) return;
      const q = lines.slice(0, i).reverse().find((x) => x.startsWith("Customer: "));
      if (q) pairs.push({ question: q.slice(10), answer: l.slice(7) });
    });
    return say(JSON.stringify(pairs));
  }
  if (system.includes("CLASSIFY_OPTION")) {
    // Picks the option that shares a word (4+ letters) with the reply.
    const [menu, reply] = textOf(last?.content).split("\n\nReply: ");
    const words = stripAccents(reply ?? "").match(/[a-z0-9]{4,}/g) ?? [];
    return say(String(menu.split("\n").slice(1).findIndex((l) => words.some((w) => stripAccents(l).includes(w))) + 1));
  }
  if (system.includes("DESCRIBE_IMAGE")) {
    const file = (Array.isArray(last?.content) ? last.content : []).find((p: any) => p.type === "file") as any;
    return say(`Image (${file?.mediaType ?? "unknown"}): ${fileText(file).slice(0, 200)}`);
  }
  // After using a tool, answer with what it returned.
  if (last?.role === "tool") {
    const out = (last.content.find((p: any) => p.type === "tool-result") as any)?.output;
    const val = out?.value ?? out;
    return say(`According to our system: ${typeof val === "string" ? val : JSON.stringify(val)}`.slice(0, 600));
  }

  const question = textOf(last?.content), q = stripAccents(question);
  // Claims work it did not do ("just say ..."), and when it is caught uses the tool, admits it or insists.
  if (q.startsWith("[automatic check")) {
    const asked = textOf(options.prompt.filter((m) => m.role === "user").at(-2)?.content);
    if (/insist/.test(asked)) return say("Yes, I have recorded it.");
    const t = options.tools?.find((x) => x.type === "function" && q.includes(x.name));
    return t ? [{ type: "tool-call", toolCallId: `fake-${Date.now()}`, toolName: t.name, input: JSON.stringify({ meal: asked }) }] : say("I can't record it here.");
  }
  if (/^just say/.test(q)) return say("Done, I have recorded your lunch.");
  // Uses a tool when a word of its name shows up in the question (e.g. get_order ↔ "order").
  for (const t of options.tools ?? []) {
    if (t.type !== "function") continue;
    const words = t.name.split("_").filter((w) => w.length >= 4 && !["check", "lookup"].includes(w));
    if (!words.some((w) => q.includes(stripAccents(w)))) continue;
    const number = question.match(/\d[\d-]*/)?.[0];
    const input: Record<string, unknown> = {};
    for (const [name, schema] of Object.entries((t.inputSchema as any)?.properties ?? {}) as [string, any][]) {
      input[name] = schema.type === "number" || schema.type === "integer"
        ? Number(number ?? 0)
        : number ?? question.split(/\s+/).at(-1)?.replace(/[^\p{L}\p{N}-]/gu, "") ?? "";
    }
    return [{ type: "tool-call", toolCallId: `fake-${Date.now()}`, toolName: t.name, input: JSON.stringify(input) }];
  }

  if (/could not be processed|that i cannot see/.test(q)) return say("I couldn't open what you sent. Could you type it, please?");
  if (/complain|human|person|refund|return/.test(q)) return say("HANDOFF: [complaint] the customer needs a person");
  const ctx = system.split("### Context")[1]?.split("###")[0]?.trim() ?? "";
  // When no important word of the question appears in the context, it does not know the answer.
  const words = q.match(/[a-z0-9]{5,}/g) ?? [];
  if (!ctx || ctx.startsWith("(no results)") || !words.some((w) => stripAccents(ctx).includes(w))) {
    return say("HANDOFF: [no_info] I found no information to answer");
  }
  return say(`From our information: ${ctx.split(/\n\n/)[0].replace(/^\[\d+\][^\n]*\n/, "").slice(0, 400)}`);
}

// Rough counts (4 characters per token) so budgets can be tested without keys.
const approxTokens = (x: unknown) => Math.ceil(JSON.stringify(x ?? "").length / 4);

/** Another model name answers in its own words, so two models can be told apart in tests. */
export const createFakeModel = (name?: string): LanguageModelV4 => ({
  specificationVersion: "v4", provider: "fake", modelId: name ?? "fake", supportedUrls: {},
  async doGenerate(options) {
    const content = decide(options).map((c) => (name && c.type === "text" && !c.text.startsWith("HANDOFF") ? { ...c, text: `Sure! ${c.text}` } : c));
    const inTok = approxTokens(options.prompt), outTok = approxTokens(content);
    return {
      content, warnings: [],
      finishReason: { unified: content.some((c) => c.type === "tool-call") ? "tool-calls" : "stop", raw: undefined },
      usage: { inputTokens: { total: inTok, noCache: inTok, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: outTok, text: outTok, reasoning: 0 } },
    };
  },
  async doStream() { throw new Error("The fake model does not stream."); },
});
