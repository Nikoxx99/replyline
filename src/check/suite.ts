export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type Expectation = {
  contains?: string | string[];
  notContains?: string | string[];
  handoff?: boolean;
  context?: Record<string, JsonValue>;
  tools?: string[];
  notTools?: string[];
};

export type Suite = {
  request?: Record<string, JsonValue>;
  response?: { text?: string; handoff?: string; context?: string; tools?: string };
  scenarios: { name: string; turns: { user: string; expect?: Expectation }[] }[];
};

type Issue = { path: string; message: string };

const PATH_RE = /^[^.]+(?:\.[^.]+)*$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const join = (base: string, key: string | number) => (base ? `${base}.${key}` : String(key));

function nonempty(v: unknown, p: string, issues: Issue[]): string {
  if (typeof v !== "string") { issues.push({ path: p, message: "Expected string." }); return ""; }
  const s = v.trim();
  if (!s) issues.push({ path: p, message: "Must not be empty." });
  return s;
}

function fieldPath(v: unknown, p: string, issues: Issue[]): string {
  const s = nonempty(v, p, issues);
  if (s && !PATH_RE.test(s)) issues.push({ path: p, message: "Use a dot-separated field path." });
  return s;
}

function phrases(v: unknown, p: string, issues: Issue[]): string | string[] {
  if (typeof v === "string") return nonempty(v, p, issues);
  if (!Array.isArray(v) || !v.length) {
    issues.push({ path: p, message: "Expected a non-empty string or array of strings." });
    return [];
  }
  return v.map((item, i) => nonempty(item, join(p, i), issues));
}

function jsonValue(v: unknown, p: string, issues: Issue[]): JsonValue {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) issues.push({ path: p, message: "Expected a finite JSON number." });
    return v;
  }
  if (Array.isArray(v)) return v.map((item, i) => jsonValue(item, join(p, i), issues));
  if (isObj(v)) {
    const out: Record<string, JsonValue> = Object.create(null);
    for (const [k, val] of Object.entries(v)) out[k] = jsonValue(val, join(p, k), issues);
    return out;
  }
  issues.push({ path: p, message: "Expected a JSON value." });
  return null;
}

function checkUnknownKeys(obj: Record<string, unknown>, allowed: Set<string>, p: string, issues: Issue[]) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) issues.push({ path: join(p, k), message: `Unrecognized key: ${k}` });
  }
}

const SUITE_KEYS = new Set(["request", "response", "scenarios"]);
const RESPONSE_KEYS = new Set(["text", "handoff", "context", "tools"]);
const SCENARIO_KEYS = new Set(["name", "turns"]);
const TURN_KEYS = new Set(["user", "expect"]);
const EXPECT_KEYS = new Set(["contains", "notContains", "handoff", "context", "tools", "notTools"]);

function parseExpectation(v: unknown, p: string, issues: Issue[]): Expectation {
  if (!isObj(v)) { issues.push({ path: p, message: "Expected object." }); return {}; }
  checkUnknownKeys(v, EXPECT_KEYS, p, issues);
  const keys = Object.keys(v);
  if (!keys.length) issues.push({ path: p, message: "Specify at least one assertion." });
  const out: Expectation = {};
  if (Object.hasOwn(v, "contains") && v.contains !== undefined) out.contains = phrases(v.contains, join(p, "contains"), issues);
  if (Object.hasOwn(v, "notContains") && v.notContains !== undefined) out.notContains = phrases(v.notContains, join(p, "notContains"), issues);
  if (Object.hasOwn(v, "handoff") && v.handoff !== undefined) {
    if (typeof v.handoff !== "boolean") issues.push({ path: join(p, "handoff"), message: "Expected boolean." });
    else out.handoff = v.handoff;
  }
  if (Object.hasOwn(v, "context") && v.context !== undefined) {
    const cp = join(p, "context");
    if (!isObj(v.context)) issues.push({ path: cp, message: "Expected object." });
    else {
      const entries = Object.entries(v.context);
      if (!entries.length) issues.push({ path: cp, message: "Specify a context field." });
      const ctx: Record<string, JsonValue> = Object.create(null);
      for (const [k, val] of entries) {
        const key = fieldPath(k, join(cp, k), issues);
        ctx[key || k] = jsonValue(val, join(cp, k), issues);
      }
      out.context = ctx;
    }
  }
  if (Object.hasOwn(v, "tools") && v.tools !== undefined) {
    const tp = join(p, "tools");
    if (!Array.isArray(v.tools)) issues.push({ path: tp, message: "Expected array." });
    else out.tools = v.tools.map((item, i) => nonempty(item, join(tp, i), issues));
  }
  if (Object.hasOwn(v, "notTools") && v.notTools !== undefined) {
    const np = join(p, "notTools");
    if (!Array.isArray(v.notTools) || !v.notTools.length) issues.push({ path: np, message: "Expected a non-empty array of strings." });
    else out.notTools = v.notTools.map((item, i) => nonempty(item, join(np, i), issues));
  }
  return out;
}

function validateSuite(data: unknown): { ok: true; data: Suite } | { ok: false; issues: Issue[] } {
  const issues: Issue[] = [];
  if (!isObj(data)) return { ok: false, issues: [{ path: "", message: "Expected object." }] };
  checkUnknownKeys(data, SUITE_KEYS, "", issues);
  const out: Suite = { scenarios: [] };

  if (Object.hasOwn(data, "request") && data.request !== undefined) {
    if (!isObj(data.request)) issues.push({ path: "request", message: "Expected object." });
    else {
      const req: Record<string, JsonValue> = Object.create(null);
      for (const [k, val] of Object.entries(data.request)) req[k] = jsonValue(val, join("request", k), issues);
      out.request = req;
    }
  }
  if (Object.hasOwn(data, "response") && data.response !== undefined) {
    if (!isObj(data.response)) issues.push({ path: "response", message: "Expected object." });
    else {
      checkUnknownKeys(data.response, RESPONSE_KEYS, "response", issues);
      const res: NonNullable<Suite["response"]> = {};
      for (const key of ["text", "handoff", "context", "tools"] as const) {
        if (Object.hasOwn(data.response, key) && data.response[key] !== undefined) {
          res[key] = fieldPath(data.response[key], join("response", key), issues);
        }
      }
      out.response = res;
    }
  }
  if (!Array.isArray(data.scenarios) || !data.scenarios.length) {
    issues.push({ path: "scenarios", message: "Expected a non-empty array of scenarios." });
  } else {
    out.scenarios = data.scenarios.map((raw, si) => {
      const sp = join("scenarios", si);
      if (!isObj(raw)) { issues.push({ path: sp, message: "Expected object." }); return { name: "", turns: [] }; }
      checkUnknownKeys(raw, SCENARIO_KEYS, sp, issues);
      const name = nonempty(raw.name, join(sp, "name"), issues);
      const tp = join(sp, "turns");
      if (!Array.isArray(raw.turns) || !raw.turns.length) {
        issues.push({ path: tp, message: "Expected a non-empty array of turns." });
        return { name, turns: [] };
      }
      const turns = raw.turns.map((tRaw, ti) => {
        const up = join(tp, ti);
        if (!isObj(tRaw)) { issues.push({ path: up, message: "Expected object." }); return { user: "" }; }
        checkUnknownKeys(tRaw, TURN_KEYS, up, issues);
        const user = nonempty(tRaw.user, join(up, "user"), issues);
        if (Object.hasOwn(tRaw, "expect") && tRaw.expect !== undefined) {
          return { user, expect: parseExpectation(tRaw.expect, join(up, "expect"), issues) };
        }
        return { user };
      });
      if (!turns.some((t) => t.expect)) issues.push({ path: tp, message: "Add an expectation to at least one turn." });
      return { name, turns };
    });
  }
  return issues.length ? { ok: false, issues } : { ok: true, data: out };
}

export async function parseSuite(source: string, file: string): Promise<Suite> {
  let data: unknown;
  try {
    // Disable aliases, including recursive references. No executable tags or environment expansion.
    if (/\.json$/i.test(file)) {
      data = JSON.parse(source.replace(/^\uFEFF/, ""));
    } else {
      const mod = await import("yaml");
      const parse = mod.parse ?? (mod as { default?: { parse?: typeof mod.parse } }).default?.parse;
      if (typeof parse !== "function") throw new Error("YAML parser is unavailable.");
      data = parse(source, { maxAliasCount: 0, logLevel: "error" });
    }
  } catch (error) {
    throw new Error(`Cannot parse ${file}: ${(error as Error).message}`);
  }
  const parsed = validateSuite(data);
  if (!parsed.ok) {
    throw new Error(`Invalid check file ${file}:\n` + parsed.issues.map((e) => `  ${e.path || "root"}: ${e.message}`).join("\n"));
  }
  return parsed.data;
}
