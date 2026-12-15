// Deterministic fake model (LLM_PROVIDER=fake): lets the whole flow run without API keys,
// tools included, because it goes through the same generateText call as real models.
import type {
  LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4Content, LanguageModelV4GenerateResult,
} from "@ai-sdk/provider";

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
}

function fileText(part: any): string {
  const d = part.data;
  if (d?.type === "data") return typeof d.data === "string" ? Buffer.from(d.data, "base64").toString("utf8") : new TextDecoder().decode(d.data);
  if (d?.type === "text") return d.text;
  if (d instanceof Uint8Array) return new TextDecoder().decode(d);
  return "";
}

function decide(options: LanguageModelV4CallOptions): LanguageModelV4Content[] {
  const system = options.prompt.filter((m) => m.role === "system").map((m) => m.content).join("\n");
  const last = options.prompt.at(-1);
  const say = (text: string): LanguageModelV4Content[] => [{ type: "text", text }];

  if (system.includes("EXTRACT_FAQ")) {
    // Pairs every agent reply with the customer's last message before it.
    const lines = textOf(last?.content).split("\n");
    const pairs: { question: string; answer: string }[] = [];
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
    const words = norm(reply ?? "").match(/[a-z0-9]{4,}/g) ?? [];
    const lines = menu.split("\n").slice(1);
    const hit = lines.findIndex((l) => words.some((w) => norm(l).includes(w)));
    return say(String(hit + 1));
  }

  if (system.includes("DESCRIBE_IMAGE")) {
    const file = (Array.isArray(last?.content) ? last.content : []).find((p: any) => p.type === "file") as any;
    return say(`Image (${file?.mediaType ?? "unknown"}): ${fileText(file).slice(0, 200)}`);
  }

  // After using a tool, answer with what it returned.
  if (last?.role === "tool") {
    const r = last.content.find((p: any) => p.type === "tool-result") as any;
    const out = r?.output?.value ?? r?.output;
    return say(`According to our system: ${typeof out === "string" ? out : JSON.stringify(out)}`.slice(0, 600));
  }

  const question = textOf(last?.content);
  const q = norm(question);

  // Uses a tool when a word of its name shows up in the question (e.g. get_order ↔ "order").
  for (const t of options.tools ?? []) {
    if (t.type !== "function") continue;
    const words = t.name.split("_").filter((w) => w.length >= 4 && !["check", "lookup"].includes(w));
    if (!words.some((w) => q.includes(norm(w)))) continue;
    const props = Object.entries((t.inputSchema as any)?.properties ?? {}) as [string, any][];
    const number = question.match(/\d[\d-]*/)?.[0];
    const input: Record<string, unknown> = {};
    for (const [name, schema] of props) {
      if (schema.type === "number" || schema.type === "integer") input[name] = Number(number ?? 0);
      else input[name] = number ?? question.split(/\s+/).at(-1)?.replace(/[^\p{L}\p{N}-]/gu, "") ?? "";
    }
    return [{ type: "tool-call", toolCallId: `fake-${Date.now()}`, toolName: t.name, input: JSON.stringify(input) }];
  }

  if (/could not be processed|that i cannot see/.test(q)) return say("I couldn't open what you sent. Could you type it, please?");
  if (/complain|human|person|refund|return/.test(q)) return say("HANDOFF: [complaint] the customer needs a person");
  const ctx = system.split("### Context")[1]?.split("###")[0]?.trim() ?? "";
  // When no important word of the question appears in the context, it does not know the answer.
  const words = q.match(/[a-z0-9]{5,}/g) ?? [];
  if (!ctx || ctx.startsWith("(no results)") || !words.some((w) => norm(ctx).includes(w))) {
    return say("HANDOFF: [no_info] I found no information to answer");
  }
  const first = ctx.split(/\n\n/)[0].replace(/^\[\d+\][^\n]*\n/, "");
  return say(`From our information: ${first.slice(0, 400)}`);
}

export function createFakeModel(): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "fake",
    supportedUrls: {},
    async doGenerate(options): Promise<LanguageModelV4GenerateResult> {
      const content = decide(options);
      const isTool = content.some((c) => c.type === "tool-call");
      return {
        content,
        finishReason: { unified: isTool ? "tool-calls" : "stop", raw: undefined },
        // Rough counts (4 characters per token) so budgets can be tested without keys.
        usage: {
          inputTokens: { total: approxTokens(options.prompt), noCache: approxTokens(options.prompt), cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: approxTokens(content), text: approxTokens(content), reasoning: 0 },
        },
        warnings: [],
      };
    },
    async doStream() {
      throw new Error("The fake model does not stream.");
    },
  };
}

const approxTokens = (x: unknown) => Math.ceil(JSON.stringify(x ?? "").length / 4);
