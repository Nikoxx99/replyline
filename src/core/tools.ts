// Agent tools: HTTP calls to the business's API (orders, inventory, appointments...).
// Each tenant defines its own from the CLI; the agent decides when to use them.
// Headers usually carry API keys, so they are stored encrypted.
import { tool, jsonSchema, type ToolSet } from "ai";
import { query } from "./db.js";
import { config } from "./config.js";
import { decryptSecret, encryptSecret, hasKey, sealed } from "./secrets.js";

export const TOOL_SOURCES = ["conversation.id", "conversation.channel", "contact.id", "contact.name", "contact.email", "contact.phone"] as const;
export type ToolSource = (typeof TOOL_SOURCES)[number];
export type ToolContext = Partial<Record<ToolSource, string>>;
/**
 * A tool parameter. With `from`, the server fills it from the conversation (e.g. the customer's phone)
 * and the model never sees or chooses it: a customer cannot ask for someone else's data.
 */
export type ToolParam = { name: string; type: "string" | "number" | "boolean"; description: string; required: boolean; from?: ToolSource };
export type AgentTool = {
  id: string; name: string; description: string; method: "GET" | "POST"; url: string;
  headers: Record<string, string>; parameters: ToolParam[]; active: boolean;
  /** Called before every AI answer and given to the model, which can neither skip it nor call it itself. */
  context: boolean;
  /** Regular expression of what an answer says when this tool has run; such an answer is not sent if it did not. */
  claim: string | null; created_at: Date; updated_at: Date;
};
export type ToolInput = { name: string; description: string; method?: "GET" | "POST"; url: string; headers?: Record<string, string>; parameters?: ToolParam[]; context?: boolean; claim?: string | null };
type ToolRow = AgentTool & { headers_enc: string | null };

export const FIELD_TOOL_HEADERS = "agent_tools.headers";
const MAX_RESULT_CHARS = 4000;

// Rows saved before encryption keep their headers in the plain column until `secrets encrypt` runs.
export const toolFromRow = ({ headers_enc, ...row }: ToolRow): AgentTool =>
  !hasKey() ? sealed({ ...row } as AgentTool, { headers: FIELD_TOOL_HEADERS })
    : { ...row, headers: headers_enc ? JSON.parse(decryptSecret(headers_enc, FIELD_TOOL_HEADERS)) : row.headers };
const fromRow = toolFromRow;

/** "phone=contact.phone" → [name, source]. */
export function parseBinding(spec: string): [string, ToolSource] {
  const [name, source] = spec.split("=").map((x) => x.trim());
  if (!name || !(TOOL_SOURCES as readonly string[]).includes(source)) throw new Error(`Invalid binding "${spec}": use name=source, where source is one of ${TOOL_SOURCES.join(", ")}.`);
  return [name, source as ToolSource];
}

/** "number:string:Order number" → parameter. A "?" after the name makes it optional. */
export function parseParam(spec: string): ToolParam {
  const [rawName, rawType = "string", ...desc] = spec.split(":");
  const optional = rawName.endsWith("?"), name = rawName.replace(/\?$/, "").trim(), type = rawType.trim() as ToolParam["type"];
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error(`Invalid parameter name: "${name}".`);
  if (!["string", "number", "boolean"].includes(type)) throw new Error(`Invalid type "${type}": use string, number or boolean.`);
  return { name, type, description: desc.join(":").trim() || name, required: !optional };
}

/** "Authorization: Bearer abc" → ["Authorization", "Bearer abc"]. */
export function parseHeader(spec: string): [string, string] {
  const i = spec.indexOf(":");
  if (i < 1) throw new Error(`Invalid header "${spec}": use "Name: value".`);
  return [spec.slice(0, i).trim(), spec.slice(i + 1).trim()];
}

/** The expression as the check runs it: any case, whole Unicode. */
export const claimRegex = (claim: string) => new RegExp(claim, "iu");

export function validate(input: ToolInput) {
  if (!/^[a-z][a-z0-9_]{1,47}$/.test(input.name)) throw new Error("Tool names use lowercase letters, numbers and _ (e.g. get_order).");
  if (!input.description?.trim()) throw new Error("Describe what the tool is for: the agent decides when to use it from this description.");
  let url: URL;
  try { url = new URL(input.url.replace(/\{(\w+)\}/g, "x")); } catch { throw new Error(`Invalid URL: ${input.url}`); }
  if (!/^https?:$/.test(url.protocol)) throw new Error("The URL must start with http:// or https://.");
  for (const m of input.url.matchAll(/\{(\w+)\}/g)) if (!input.parameters?.some((p) => p.name === m[1])) throw new Error(`The URL uses {${m[1]}} but there is no parameter with that name.`);
  for (const p of input.parameters ?? []) if (p.from && !(TOOL_SOURCES as readonly string[]).includes(p.from)) throw new Error(`Parameter ${p.name}: unknown source "${p.from}".`);
  const open = input.context ? input.parameters?.find((p) => p.required && !p.from) : undefined;
  if (open) throw new Error(`A context tool runs before the model does, so every required parameter must come from the conversation: bind ${open.name}, or make it optional.`);
  if (input.claim) {
    if (input.context) throw new Error("A context tool always runs, so there is no claim to check.");
    let re: RegExp;
    try { re = claimRegex(input.claim); } catch (e: any) { throw new Error(`The claim is not a valid regular expression: ${e.message}`); }
    if (re.test("")) throw new Error("The claim matches any answer. Write the words that say the tool has run.");
  }
}

export async function addTool(tenantId: string, input: ToolInput, active?: boolean): Promise<AgentTool> {
  validate(input);
  const { rows } = await query<ToolRow>(
    `INSERT INTO agent_tools (tenant_id, name, description, method, url, headers, headers_enc, parameters, context, claim, active)
     VALUES ($1,$2,$3,$4,$5,'{}',$6,$7,$8,$9,coalesce($10::boolean,true))
     ON CONFLICT (tenant_id, name) DO UPDATE SET description=EXCLUDED.description, method=EXCLUDED.method, url=EXCLUDED.url,
       headers='{}', headers_enc=EXCLUDED.headers_enc, parameters=EXCLUDED.parameters, context=EXCLUDED.context, claim=EXCLUDED.claim,
       active=coalesce($10::boolean, agent_tools.active), updated_at=now() RETURNING *`,
    [tenantId, input.name, input.description.trim(), input.method ?? "GET", input.url,
      encryptSecret(JSON.stringify(input.headers ?? {}), FIELD_TOOL_HEADERS), JSON.stringify(input.parameters ?? []), input.context ?? false, input.claim || null, active],
  );
  return fromRow(rows[0]);
}

export async function listTools(tenantId: string, onlyActive = false): Promise<AgentTool[]> {
  return (await query<ToolRow>("SELECT * FROM agent_tools WHERE tenant_id=$1 AND ($2 = false OR active) ORDER BY name", [tenantId, onlyActive])).rows.map(fromRow);
}

export async function getTool(tenantId: string, name: string): Promise<AgentTool> {
  const { rows } = await query<ToolRow>("SELECT * FROM agent_tools WHERE tenant_id=$1 AND name=$2", [tenantId, name]);
  if (!rows[0]) throw new Error(`Tool "${name}" does not exist.`);
  return fromRow(rows[0]);
}

export async function setToolActive(tenantId: string, name: string, active: boolean) {
  if (!(await query("UPDATE agent_tools SET active=$3, updated_at=now() WHERE tenant_id=$1 AND name=$2", [tenantId, name, active])).rowCount) throw new Error(`Tool "${name}" does not exist.`);
}

export async function deleteTool(tenantId: string, name: string) {
  if (!(await query("DELETE FROM agent_tools WHERE tenant_id=$1 AND name=$2", [tenantId, name])).rowCount) throw new Error(`Tool "${name}" does not exist.`);
}

/** Hides header values (they are usually keys). */
export const maskHeaders = (h: Record<string, string>) =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k, v.length > 6 ? `${v.slice(0, 3)}…` : "…"]));

/** Streams a Response body up to `max` bytes; throws if `strict` and body exceeds `max`. */
export async function readCappedBytes(res: Response, max: number, strict = false): Promise<Uint8Array> {
  if (strict && Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`the file is larger than ${Math.round(max / (1024 * 1024))} MB`);
  }
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (strict && bytes.byteLength > max) throw new Error(`the file is larger than ${Math.round(max / (1024 * 1024))} MB`);
    return bytes.subarray(0, max);
  }
  const reader = res.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (strict || size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (strict && size > max) {
        await reader.cancel().catch(() => {});
        throw new Error(`the file is larger than ${Math.round(max / (1024 * 1024))} MB`);
      }
      chunks.push(value);
    }
    if (!strict) await reader.cancel().catch(() => {});
  } finally { reader.releaseLock(); }
  const out = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  return out.byteLength > max ? out.subarray(0, max) : out;
}

/**
 * Calls the business's API. Never throws: the agent gets the error as text and decides what to do.
 * Server-bound parameters come from `ctx` and override whatever the model sent.
 */
export async function runTool(t: AgentTool, input: Record<string, unknown>, ctx: ToolContext = {}, opts: { idempotencyKey?: string } = {}): Promise<string> {
  const args: Record<string, unknown> = { ...input };
  for (const p of t.parameters) {
    if (p.from) args[p.name] = ctx[p.from] || undefined;
    if (p.required && (args[p.name] === undefined || args[p.name] === "")) {
      return p.from ? `Error: ${p.from} is not known in this conversation.` : `Error: missing parameter ${p.name}.`;
    }
  }
  const inUrl = new Set<string>();
  let badPath = "";
  const url = new URL(t.url.replace(/\{(\w+)\}/g, (_, k) => {
    inUrl.add(k);
    const v = String(args[k] ?? "").trim();
    // "..", "." or an empty value would move the call to another path of the API, with the business's key.
    if (v === "" || v === "." || v === "..") badPath = k;
    return encodeURIComponent(v);
  }));
  if (badPath) return `Error: invalid value for ${badPath}.`;
  const rest = Object.fromEntries(Object.entries(args).filter(([k, v]) => !inUrl.has(k) && v !== undefined && v !== null));
  if (t.method === "GET") for (const [k, v] of Object.entries(rest)) url.searchParams.set(k, String(v));

  try {
    let target = url, res: Response;
    for (let hops = 0; ; hops++) {
      res = await fetch(target, {
        method: t.method,
        // Redirects are followed by hand and only on the same origin: the headers carry the business's keys.
        redirect: "manual",
        signal: AbortSignal.timeout(config.toolTimeoutMs),
        headers: {
          Accept: "application/json, text/plain;q=0.9, */*;q=0.5",
          ...(t.method === "POST" ? { "Content-Type": "application/json" } : {}),
          // The same key on every retry of a turn: an API that supports it applies the change once.
          ...(t.method === "POST" && opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {}),
          ...t.headers,
        },
        body: t.method === "POST" ? JSON.stringify(rest) : undefined,
      });
      const loc = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !loc) break;
      const next = new URL(loc, target);
      if (next.origin !== url.origin) return `Error: the API redirected to another site (${next.origin}); not followed.`;
      if (hops >= 3) return "Error: too many redirects.";
      target = next;
    }
    const text = new TextDecoder().decode(await readCappedBytes(res, MAX_RESULT_CHARS * 4)).slice(0, MAX_RESULT_CHARS);
    if (res.status === 404) return `Not found (404). ${text}`.trim();
    if (!res.ok) return `Error: the API returned ${res.status}. ${text.slice(0, 300)}`.trim();
    return text || "(empty response)";
  } catch (e: any) {
    return `Error: could not reach the API (${e?.name === "TimeoutError" ? "timed out" : e?.message ?? e}).`;
  }
}

/** Runs a tool for the agent; the turn passes its own to remember calls that change data. */
export type ToolRunner = (t: AgentTool, input: Record<string, unknown>) => Promise<string>;

/** Turns the tenant's active tools into AI SDK tools. */
export function toToolSet(tools: AgentTool[], ctx: ToolContext = {}, run: ToolRunner = (t, input) => runTool(t, input, ctx)): ToolSet {
  const set: ToolSet = {};
  for (const t of tools) {
    // Server-bound parameters are not offered to the model at all.
    const visible = t.parameters.filter((p) => !p.from);
    set[t.name] = tool({
      description: t.description,
      inputSchema: jsonSchema<Record<string, unknown>>({
        type: "object", additionalProperties: false,
        properties: Object.fromEntries(visible.map((p) => [p.name, { type: p.type, description: p.description }])),
        required: visible.filter((p) => p.required).map((p) => p.name),
      }),
      execute: (input: Record<string, unknown>) => run(t, input),
    });
  }
  return set;
}
