// Modelo falso y determinista (LLM_PROVIDER=fake): permite probar todo el flujo sin llaves,
// incluidas las herramientas, porque pasa por el mismo generateText que los modelos reales.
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

  if (system.includes("EXTRAER_FAQ")) {
    // Empareja cada respuesta de un asesor con el último mensaje del cliente antes de ella.
    const lines = textOf(last?.content).split("\n");
    const pairs: { question: string; answer: string }[] = [];
    lines.forEach((l, i) => {
      if (!l.startsWith("Asesor: ")) return;
      const q = lines.slice(0, i).reverse().find((x) => x.startsWith("Cliente: "));
      if (q) pairs.push({ question: q.slice(9), answer: l.slice(8) });
    });
    return say(JSON.stringify(pairs));
  }

  if (system.includes("DESCRIBIR_IMAGEN")) {
    const file = (Array.isArray(last?.content) ? last.content : []).find((p: any) => p.type === "file") as any;
    return say(`Imagen (${file?.mediaType ?? "desconocida"}): ${fileText(file).slice(0, 200)}`);
  }

  // Después de usar una herramienta, responde con lo que devolvió.
  if (last?.role === "tool") {
    const r = last.content.find((p: any) => p.type === "tool-result") as any;
    const out = r?.output?.value ?? r?.output;
    return say(`Según el sistema: ${typeof out === "string" ? out : JSON.stringify(out)}`.slice(0, 600));
  }

  const question = textOf(last?.content);
  const q = norm(question);

  // Usa una herramienta si alguna palabra de su nombre aparece en la pregunta (p. ej. consultar_pedido ↔ "pedido").
  for (const t of options.tools ?? []) {
    if (t.type !== "function") continue;
    const words = t.name.split("_").filter((w) => w.length >= 5);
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

  if (/no se pudo procesar|que no puedo ver/.test(q)) return say("No pude abrir lo que enviaste. ¿Me lo escribes, por favor?");
  if (/queja|reclamo|humano|persona|devolver|devoluci/.test(q)) return say("TRANSFERIR: [reclamo] el cliente necesita a una persona");
  const ctx = system.split("### Contexto")[1]?.split("###")[0]?.trim() ?? "";
  // Sin ninguna palabra importante de la pregunta en el contexto, no sabe la respuesta.
  const words = q.match(/[a-z0-9ñ]{5,}/g) ?? [];
  if (!ctx || ctx.startsWith("(sin resultados)") || !words.some((w) => norm(ctx).includes(w))) {
    return say("TRANSFERIR: [sin_informacion] no encontré información para responder");
  }
  const first = ctx.split(/\n\n/)[0].replace(/^\[\d+\][^\n]*\n/, "");
  return say(`Según nuestra información: ${first.slice(0, 400)}`);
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
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
        warnings: [],
      };
    },
    async doStream() {
      throw new Error("El modelo de prueba no hace streaming.");
    },
  };
}
