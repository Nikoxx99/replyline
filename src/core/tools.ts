// Agent tools: HTTP calls to the business's API (orders, inventory, appointments...).
// Each tenant defines its own from the CLI; the agent decides when to use them.
// Headers usually carry API keys, so they are stored encrypted.
import { tool, jsonSchema, type ToolSet } from "ai";
import { query } from "./db.js";
import { config } from "./config.js";
import { decryptSecret, encryptSecret, hasKey, sealed } from "./secrets.js";

export type ToolParam = { name: string; type: "string" | "number" | "boolean"; description: string; required: boolean };

export type AgentTool = {
  id: string; name: string; description: string; method: "GET" | "POST"; url: string;
  headers: Record<string, string>; parameters: ToolParam[]; active: boolean; created_at: Date; updated_at: Date;
};

type ToolRow = AgentTool & { headers_enc: string | null };

export type ToolInput = {
  name: string; description: string; method?: "GET" | "POST"; url: string;
  headers?: Record<string, string>; parameters?: ToolParam[];
};

export const FIELD_TOOL_HEADERS = "agent_tools.headers";
const NAME_RE = /^[a-z][a-z0-9_]{1,47}$/;
const MAX_RESULT_CHARS = 4000;

const fromRow = ({ headers_enc, ...row }: ToolRow): AgentTool => {
  if (!hasKey()) return sealed({ ...row } as AgentTool, { headers: FIELD_TOOL_HEADERS });
  // Rows saved before encryption keep their headers in the plain column until `secrets encrypt` runs.
  return { ...row, headers: headers_enc ? JSON.parse(decryptSecret(headers_enc, FIELD_TOOL_HEADERS)) : row.headers };
};

/** "number:string:Order number" → parameter. A "?" after the name makes it optional. */
export function parseParam(spec: string): ToolParam {
  const [rawName, rawType = "string", ...desc] = spec.split(":");
  const optional = rawName.endsWith("?");
  const name = rawName.replace(/\?$/, "").trim();
  const type = rawType.trim() as ToolParam["type"];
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

function validate(input: ToolInput) {
  if (!NAME_RE.test(input.name)) throw new Error("Tool names use lowercase letters, numbers and _ (e.g. get_order).");
  if (!input.description?.trim()) throw new Error("Describe what the tool is for: the agent decides when to use it from this description.");
  let url: URL;
  try {
    url = new URL(input.url.replace(/\{(\w+)\}/g, "x"));
  } catch {
    throw new Error(`Invalid URL: ${input.url}`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error("The URL must start with http:// or https://.");
  for (const m of input.url.matchAll(/\{(\w+)\}/g)) {
    if (!input.parameters?.some((p) => p.name === m[1])) throw new Error(`The URL uses {${m[1]}} but there is no parameter with that name.`);
  }
}

export async function addTool(tenantId: string, input: ToolInput): Promise<AgentTool> {
  validate(input);
  const { rows } = await query<ToolRow>(
    `INSERT INTO agent_tools (tenant_id, name, description, method, url, headers, headers_enc, parameters)
     VALUES ($1,$2,$3,$4,$5,'{}',$6,$7)
     ON CONFLICT (tenant_id, name) DO UPDATE SET description=EXCLUDED.description, method=EXCLUDED.method, url=EXCLUDED.url,
       headers='{}', headers_enc=EXCLUDED.headers_enc, parameters=EXCLUDED.parameters, updated_at=now()
     RETURNING *`,
    [tenantId, input.name, input.description.trim(), input.method ?? "GET", input.url,
      encryptSecret(JSON.stringify(input.headers ?? {}), FIELD_TOOL_HEADERS), JSON.stringify(input.parameters ?? [])],
  );
  return fromRow(rows[0]);
}

export async function listTools(tenantId: string, onlyActive = false): Promise<AgentTool[]> {
  return (await query<ToolRow>(
    "SELECT * FROM agent_tools WHERE tenant_id=$1 AND ($2 = false OR active) ORDER BY name", [tenantId, onlyActive],
  )).rows.map(fromRow);
}

export async function getTool(tenantId: string, name: string): Promise<AgentTool> {
  const { rows } = await query<ToolRow>("SELECT * FROM agent_tools WHERE tenant_id=$1 AND name=$2", [tenantId, name]);
  if (!rows[0]) throw new Error(`Tool "${name}" does not exist.`);
  return fromRow(rows[0]);
}

export async function setToolActive(tenantId: string, name: string, active: boolean) {
  await getTool(tenantId, name);
  await query("UPDATE agent_tools SET active=$3, updated_at=now() WHERE tenant_id=$1 AND name=$2", [tenantId, name, active]);
}

export async function deleteTool(tenantId: string, name: string) {
  await getTool(tenantId, name);
  await query("DELETE FROM agent_tools WHERE tenant_id=$1 AND name=$2", [tenantId, name]);
}

/** Hides header values (they are usually keys). */
export const maskHeaders = (h: Record<string, string>) =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k, v.length > 6 ? `${v.slice(0, 3)}…` : "…"]));

/** Calls the business's API. Never throws: the agent gets the error as text and decides what to do. */
export async function runTool(t: AgentTool, args: Record<string, unknown>): Promise<string> {
  for (const p of t.parameters) {
    if (p.required && (args[p.name] === undefined || args[p.name] === "")) return `Error: missing parameter ${p.name}.`;
  }
  const inUrl = new Set<string>();
  const url = new URL(t.url.replace(/\{(\w+)\}/g, (_, k) => {
    inUrl.add(k);
    return encodeURIComponent(String(args[k] ?? ""));
  }));
  const rest = Object.fromEntries(Object.entries(args).filter(([k, v]) => !inUrl.has(k) && v !== undefined && v !== null));
  if (t.method === "GET") for (const [k, v] of Object.entries(rest)) url.searchParams.set(k, String(v));

  try {
    const res = await fetch(url, {
      method: t.method,
      headers: { Accept: "application/json, text/plain;q=0.9, */*;q=0.5", ...(t.method === "POST" ? { "Content-Type": "application/json" } : {}), ...t.headers },
      body: t.method === "POST" ? JSON.stringify(rest) : undefined,
      signal: AbortSignal.timeout(config.toolTimeoutMs),
      redirect: "follow",
    });
    const body = (await res.text()).slice(0, MAX_RESULT_CHARS);
    if (res.status === 404) return `Not found (404). ${body}`.trim();
    if (!res.ok) return `Error: the API returned ${res.status}. ${body.slice(0, 300)}`.trim();
    return body || "(empty response)";
  } catch (e: any) {
    return `Error: could not reach the API (${e?.name === "TimeoutError" ? "timed out" : e?.message ?? e}).`;
  }
}

/** Turns the tenant's active tools into AI SDK tools. */
export function toToolSet(tools: AgentTool[]): ToolSet {
  const set: ToolSet = {};
  for (const t of tools) {
    set[t.name] = tool({
      description: t.description,
      inputSchema: jsonSchema<Record<string, unknown>>({
        type: "object",
        properties: Object.fromEntries(t.parameters.map((p) => [p.name, { type: p.type, description: p.description }])),
        required: t.parameters.filter((p) => p.required).map((p) => p.name),
        additionalProperties: false,
      }),
      execute: (input: Record<string, unknown>) => runTool(t, input),
    });
  }
  return set;
}
