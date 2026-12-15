// Herramientas del agente: llamadas HTTP a la API de la empresa (pedidos, inventario, citas...).
// Cada empresa define las suyas desde el CLI; el agente decide cuándo usarlas.
import { tool, jsonSchema, type ToolSet } from "ai";
import { query } from "./db.js";
import { config } from "./config.js";

export type ToolParam = { name: string; type: "string" | "number" | "boolean"; description: string; required: boolean };

export type AgentTool = {
  id: string; name: string; description: string; method: "GET" | "POST"; url: string;
  headers: Record<string, string>; parameters: ToolParam[]; active: boolean; created_at: Date; updated_at: Date;
};

export type ToolInput = {
  name: string; description: string; method?: "GET" | "POST"; url: string;
  headers?: Record<string, string>; parameters?: ToolParam[];
};

const NAME_RE = /^[a-z][a-z0-9_]{1,47}$/;
const MAX_RESULT_CHARS = 4000;

/** "numero:string:Número del pedido" → parámetro. Un "?" al final del nombre lo vuelve opcional. */
export function parseParam(spec: string): ToolParam {
  const [rawName, rawType = "string", ...desc] = spec.split(":");
  const optional = rawName.endsWith("?");
  const name = rawName.replace(/\?$/, "").trim();
  const type = rawType.trim() as ToolParam["type"];
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error(`Nombre de parámetro inválido: "${name}".`);
  if (!["string", "number", "boolean"].includes(type)) throw new Error(`Tipo inválido "${type}": usa string, number o boolean.`);
  return { name, type, description: desc.join(":").trim() || name, required: !optional };
}

/** "Authorization: Bearer abc" → ["Authorization", "Bearer abc"]. */
export function parseHeader(spec: string): [string, string] {
  const i = spec.indexOf(":");
  if (i < 1) throw new Error(`Encabezado inválido "${spec}": usa "Nombre: valor".`);
  return [spec.slice(0, i).trim(), spec.slice(i + 1).trim()];
}

function validate(input: ToolInput) {
  if (!NAME_RE.test(input.name)) throw new Error("El nombre va en minúsculas, con letras, números y _ (p. ej. consultar_pedido).");
  if (!input.description?.trim()) throw new Error("Describe para qué sirve la herramienta: el agente decide con esa descripción.");
  let url: URL;
  try {
    url = new URL(input.url.replace(/\{(\w+)\}/g, "x"));
  } catch {
    throw new Error(`URL inválida: ${input.url}`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error("La URL debe empezar por http:// o https://.");
  for (const m of input.url.matchAll(/\{(\w+)\}/g)) {
    if (!input.parameters?.some((p) => p.name === m[1])) throw new Error(`La URL usa {${m[1]}} pero no hay un parámetro con ese nombre.`);
  }
}

export async function addTool(tenantId: string, input: ToolInput): Promise<AgentTool> {
  validate(input);
  const { rows } = await query<AgentTool>(
    `INSERT INTO agent_tools (tenant_id, name, description, method, url, headers, parameters)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tenant_id, name) DO UPDATE SET description=EXCLUDED.description, method=EXCLUDED.method, url=EXCLUDED.url,
       headers=EXCLUDED.headers, parameters=EXCLUDED.parameters, updated_at=now()
     RETURNING *`,
    [tenantId, input.name, input.description.trim(), input.method ?? "GET", input.url,
      JSON.stringify(input.headers ?? {}), JSON.stringify(input.parameters ?? [])],
  );
  return rows[0];
}

export async function listTools(tenantId: string, onlyActive = false): Promise<AgentTool[]> {
  return (await query<AgentTool>(
    "SELECT * FROM agent_tools WHERE tenant_id=$1 AND ($2 = false OR active) ORDER BY name", [tenantId, onlyActive],
  )).rows;
}

export async function getTool(tenantId: string, name: string): Promise<AgentTool> {
  const { rows } = await query<AgentTool>("SELECT * FROM agent_tools WHERE tenant_id=$1 AND name=$2", [tenantId, name]);
  if (!rows[0]) throw new Error(`No existe la herramienta "${name}".`);
  return rows[0];
}

export async function setToolActive(tenantId: string, name: string, active: boolean) {
  await getTool(tenantId, name);
  await query("UPDATE agent_tools SET active=$3, updated_at=now() WHERE tenant_id=$1 AND name=$2", [tenantId, name, active]);
}

export async function deleteTool(tenantId: string, name: string) {
  await getTool(tenantId, name);
  await query("DELETE FROM agent_tools WHERE tenant_id=$1 AND name=$2", [tenantId, name]);
}

/** Oculta los valores de los encabezados (suelen ser llaves). */
export const maskHeaders = (h: Record<string, string>) =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k, v.length > 6 ? `${v.slice(0, 3)}…` : "…"]));

/** Llama a la API de la empresa. Nunca lanza: el agente recibe el error como texto y decide. */
export async function runTool(t: AgentTool, args: Record<string, unknown>): Promise<string> {
  for (const p of t.parameters) {
    if (p.required && (args[p.name] === undefined || args[p.name] === "")) return `Error: falta el parámetro ${p.name}.`;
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
    if (res.status === 404) return `No se encontró (404). ${body}`.trim();
    if (!res.ok) return `Error: la API respondió ${res.status}. ${body.slice(0, 300)}`.trim();
    return body || "(respuesta vacía)";
  } catch (e: any) {
    return `Error: no se pudo consultar la API (${e?.name === "TimeoutError" ? "tardó demasiado" : e?.message ?? e}).`;
  }
}

/** Convierte las herramientas activas de la empresa en herramientas del AI SDK. */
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
