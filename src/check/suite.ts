import { z } from "zod";

const nonempty = z.string().trim().min(1);
const phrases = z.union([nonempty, z.array(nonempty).min(1)]);
const path = nonempty.regex(/^[^.]+(?:\.[^.]+)*$/, "Use a dot-separated field path.");
const expectation = z.strictObject({
  contains: phrases.optional(),
  notContains: phrases.optional(),
  handoff: z.boolean().optional(),
  context: z.record(path, z.json()).refine((fields) => Object.keys(fields).length > 0, "Specify a context field.").optional(),
  tools: z.array(nonempty).optional(),
  notTools: z.array(nonempty).min(1).optional(),
}).refine((value) => Object.keys(value).length > 0, "Specify at least one assertion.");
const turn = z.strictObject({ user: nonempty, expect: expectation.optional() });
const scenario = z.strictObject({
  name: nonempty,
  turns: z.array(turn).min(1).refine((turns) => turns.some((t) => t.expect), "Add an expectation to at least one turn."),
});
const suite = z.strictObject({
  request: z.record(z.string(), z.json()).optional(),
  response: z.strictObject({
    text: path.optional(), handoff: path.optional(), context: path.optional(), tools: path.optional(),
  }).optional(),
  scenarios: z.array(scenario).min(1),
});

export type Suite = z.infer<typeof suite>;
export type Expectation = z.infer<typeof expectation>;

export async function parseSuite(source: string, file: string): Promise<Suite> {
  let data: unknown;
  try {
    // Disable aliases, including recursive references. No executable tags or environment expansion.
    data = /\.json$/i.test(file) ? JSON.parse(source.replace(/^\uFEFF/, "")) :
      (await import("yaml")).parse(source, { maxAliasCount: 0, logLevel: "error" });
  } catch (error) {
    throw new Error(`Cannot parse ${file}: ${(error as Error).message}`);
  }
  const parsed = suite.safeParse(data);
  if (!parsed.success) {
    throw new Error(`Invalid check file ${file}:\n` + parsed.error.issues.map((e) => `  ${e.path.join(".") || "root"}: ${e.message}`).join("\n"));
  }
  return parsed.data;
}
