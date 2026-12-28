import { readFileSync } from "node:fs";
import type { ConfigFile } from "../core/config-io.js";
import { validate, type ToolParam } from "../core/tools.js";
import { localInput, publicUrl } from "./sources.js";

type Dict = Record<string, unknown>;
const record = (x: unknown): Dict => x && typeof x === "object" && !Array.isArray(x) ? x as Dict : {};
const list = (x: unknown) => Array.isArray(x) ? x : [];
const text = (x: unknown) => typeof x === "string" ? x.replace(/[\x00-\x1f]/g, " ").trim().slice(0, 500) : "";
const paramName = (key: string) => /^[a-zA-Z_]\w{0,63}$/.test(key) && !(key in Object.prototype);

function serverBase(value: unknown) {
  const url = URL.parse(text(value));
  if (!url || !publicUrl(url) || url.search || url.hash || /[{}]/.test(String(value))) return "https://api.example.invalid";
  return url.href.replace(/\/+$/, "");
}

export async function proposedTools(file: string): Promise<ConfigFile["tools"]> {
  if (!localInput(file).isFile()) throw new Error("Choose an OpenAPI file.");
  const input = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  let spec: Dict;
  try {
    spec = record(input.trimStart().startsWith("{") ? JSON.parse(input)
      : (await import("yaml")).parse(input, { maxAliasCount: 0, logLevel: "error" }));
  } catch {
    throw new Error("Cannot read the OpenAPI file. Use JSON or YAML without aliases.");
  }
  if (!text(spec.openapi).startsWith("3.") || !Object.keys(record(spec.paths)).length) {
    throw new Error("Use an OpenAPI 3 file with a paths object.");
  }
  // Only local pointers. Never fetch schemas, copy examples or import credentials.
  const resolve = (value: unknown) => {
    const item = record(value), ref = text(item.$ref);
    if (!ref) return item;
    if (!ref.startsWith("#/")) return {};
    let found: unknown = spec;
    for (const part of ref.slice(2).split("/")) {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      const dict = record(found);
      if (!Object.hasOwn(dict, key)) return {};
      found = dict[key];
    }
    return record(found);
  };
  const tools: ConfigFile["tools"] = [];
  const names = new Set<string>();
  for (const [path, raw] of Object.entries(record(spec.paths))) {
    if (!/^\/(?!\/)[A-Za-z0-9_./{}~-]*$/.test(path) || path.includes("..") || path.length > 512) continue;
    const item = resolve(raw);
    for (const method of ["GET", "POST"] as const) {
      const op = resolve(item[method.toLowerCase()]);
      if (!Object.keys(op).length || op.deprecated === true) continue;
      const server = list(op.servers)[0] ?? list(item.servers)[0] ?? list(spec.servers)[0];
      const base = serverBase(record(server).url);
      const id = text(op.operationId) || method + "_" + path;
      const slug = id.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      const stem = (/^[a-z].+/.test(slug) ? slug : "api_" + slug).slice(0, 44);
      let name = stem;
      for (let i = 2; names.has(name); i++) name = stem + "_" + i;
      const params = new Map<string, ToolParam>();
      function add(key: string, schema: Dict, required: boolean, description?: unknown) {
        if (!paramName(key) || ["array", "object"].includes(text(schema.type))) return;
        const type = schema.type === "integer" || schema.type === "number" ? "number" : schema.type === "boolean" ? "boolean" : "string";
        params.set(key, { name: key, type, description: text(description) || text(schema.description) || key, required });
      }
      for (const p of [...list(item.parameters), ...list(op.parameters)].map(resolve)) {
        if (p.in === "path" || (method === "GET" && p.in === "query")) {
          add(text(p.name), resolve(p.schema), p.in === "path" || p.required === true, p.description);
        }
      }
      if (method === "POST") {
        const body = resolve(record(resolve(op.requestBody).content)["application/json"]);
        const schema = resolve(body.schema);
        for (const [key, value] of Object.entries(record(schema.properties))) add(key, resolve(value), list(schema.required).includes(key));
      }
      if (/[{}]/.test(path.replace(/\{(\w+)\}/g, (match, key) => {
        if (!paramName(key)) return match;
        if (!params.has(key)) add(key, {}, true);
        params.get(key)!.required = true;
        return "";
      }))) continue;
      const tool = {
        name, description: text(op.summary) || text(op.description) || `${method} ${path}`, url: base + path, method,
        parameters: [...params.values()], active: false, context: false, headers: {},
      };
      validate(tool);
      names.add(name);
      tools.push(tool);
      if (tools.length > 100) throw new Error("Choose an OpenAPI file with at most 100 GET or POST operations.");
    }
  }
  if (!tools.length) throw new Error("No supported GET or POST operations found in the OpenAPI file.");
  return tools;
}
