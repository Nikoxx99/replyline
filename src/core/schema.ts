// Zero-dependency JSON Schema (Draft 2020-12 subset) validator with defaults and strict object checks.
export type JsonSchema = Record<string, any>;
export type Issue = { path: string; message: string };
export type ParseResult<T> = { success: true; data: T } | { success: false; error: { issues: Issue[] } };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function check(schema: JsonSchema, val: unknown, path: string, issues: Issue[]): unknown {
  if (val === undefined && "default" in schema) val = structuredClone(schema.default);
  if (schema.oneOf || schema.anyOf) {
    const branches: JsonSchema[] = schema.oneOf ?? schema.anyOf;
    // Fast path for discriminated unions (nodes by `type`).
    const disc = isObj(val) && typeof val.type === "string"
      ? branches.find((b) => b.properties?.type?.const === val.type)
      : undefined;
    if (disc) return check(disc, val, path, issues);
    for (const b of branches) {
      const sub: Issue[] = [];
      const res = check(b, val, path, sub);
      if (sub.length === 0) return res;
    }
    issues.push({ path, message: "Invalid input" });
    return val;
  }
  if ("const" in schema && val !== schema.const) { issues.push({ path, message: `Expected ${JSON.stringify(schema.const)}` }); return val; }
  if (schema.enum && !schema.enum.includes(val)) { issues.push({ path, message: `Expected one of: ${schema.enum.join(", ")}` }); return val; }

  const t = schema.type;
  if (t === "null") { if (val !== null) issues.push({ path, message: "Expected null" }); return val; }
  if (t === "boolean") { if (typeof val !== "boolean") issues.push({ path, message: "Expected boolean" }); return val; }
  if (t === "integer" || t === "number") {
    if (typeof val !== "number" || !Number.isFinite(val) || (t === "integer" && !Number.isInteger(val))) {
      issues.push({ path, message: `Expected ${t}` }); return val;
    }
    if (schema.minimum !== undefined && val < schema.minimum) issues.push({ path, message: `Must be >= ${schema.minimum}` });
    if (schema.exclusiveMinimum !== undefined && val <= schema.exclusiveMinimum) issues.push({ path, message: `Must be > ${schema.exclusiveMinimum}` });
    if (schema.maximum !== undefined && val > schema.maximum) issues.push({ path, message: `Must be <= ${schema.maximum}` });
    return val;
  }
  if (t === "string") {
    if (typeof val !== "string") { issues.push({ path, message: "Expected string" }); return val; }
    if (schema.minLength !== undefined && val.length < schema.minLength) issues.push({ path, message: `Must be at least ${schema.minLength} characters` });
    if (schema.maxLength !== undefined && val.length > schema.maxLength) issues.push({ path, message: `Must be at most ${schema.maxLength} characters` });
    if (schema.pattern && !new RegExp(schema.pattern).test(val)) issues.push({ path, message: `Invalid format (${schema.pattern})` });
    if (schema.format === "uri") { try { new URL(val); } catch { issues.push({ path, message: "Invalid URL" }); } }
    return val;
  }
  if (t === "array") {
    if (!Array.isArray(val)) { issues.push({ path, message: "Expected array" }); return val; }
    if (schema.minItems !== undefined && val.length < schema.minItems) issues.push({ path, message: `Must have at least ${schema.minItems} items` });
    if (schema.maxItems !== undefined && val.length > schema.maxItems) issues.push({ path, message: `Must have at most ${schema.maxItems} items` });
    return schema.items ? val.map((item, i) => check(schema.items, item, path ? `${path}.${i}` : String(i), issues)) : val;
  }
  if (t === "object") {
    if (!isObj(val)) { issues.push({ path, message: "Expected object" }); return val; }
    const out: Record<string, unknown> = {};
    const props: Record<string, JsonSchema> = schema.properties ?? {};
    for (const req of schema.required ?? []) {
      if (val[req] === undefined && !(props[req] && "default" in props[req])) {
        issues.push({ path: path ? `${path}.${req}` : req, message: "Required" });
      }
    }
    for (const [k, ps] of Object.entries(props)) {
      if (val[k] !== undefined || "default" in ps) out[k] = check(ps, val[k], path ? `${path}.${k}` : k, issues);
    }
    const keyRe = schema.propertyNames?.pattern ? new RegExp(schema.propertyNames.pattern) : null;
    for (const [k, v] of Object.entries(val)) {
      if (Object.hasOwn(props, k)) continue;
      const kp = path ? `${path}.${k}` : k;
      if (schema.additionalProperties === false) { issues.push({ path: kp, message: `Unknown property "${k}"` }); continue; }
      if (keyRe && !keyRe.test(k)) issues.push({ path: kp, message: `Invalid key "${k}"` });
      if (k !== "__proto__") out[k] = isObj(schema.additionalProperties) ? check(schema.additionalProperties, v, kp, issues) : v;
    }
    return out;
  }
  return val;
}

export function validateSchema<T>(schema: JsonSchema, input: unknown): ParseResult<T> {
  const issues: Issue[] = [];
  const data = check(schema, input, "", issues) as T;
  return issues.length ? { success: false, error: { issues } } : { success: true, data };
}
