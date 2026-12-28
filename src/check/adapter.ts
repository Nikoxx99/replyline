import { isDeepStrictEqual } from "node:util";
import type { Expectation, Suite } from "./suite.js";

export type Message = { role: "user" | "assistant"; content: string };
type Reply = { text: string; handoff?: boolean; tools?: string[]; context?: unknown };

function substitute(value: unknown, values: Record<string, unknown>): unknown {
  if (typeof value === "string") return Object.hasOwn(values, value) ? values[value] : value;
  if (Array.isArray(value)) return value.map((item) => substitute(item, values));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) out[k] = substitute(v, values);
    return out;
  }
  return value;
}

export function requestBody(suite: Suite, url: URL, conversationId: string, user: string, history: Message[]): string {
  if (suite.request) {
    const values = {
      "$user": user, "$conversation_id": conversationId,
      "$history": history, "$messages": [...history, { role: "user", content: user }],
    };
    // Substitute complete JSON values once. User messages stay literal, even if they contain placeholders.
    return JSON.stringify(substitute(suite.request, values));
  }
  if (/\/v1\/tenants\/[^/]+\/messages\/?$/.test(url.pathname)) {
    return JSON.stringify({ conversation_id: conversationId, message: { text: user, id: crypto.randomUUID() } });
  }
  return JSON.stringify({ conversation_id: conversationId, message: user, history });
}

function field(value: unknown, path: string): unknown {
  for (const key of path.split(".")) {
    if (typeof value !== "object" || !value || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function attributes(actions: unknown) {
  if (!Array.isArray(actions)) return undefined;
  return Object.fromEntries(actions.flatMap((a) => a?.type === "attributes" ? Object.entries(a.values ?? {}) : []));
}

export function readReply(data: unknown, paths: Suite["response"] = {}): Reply {
  const get = (key: keyof typeof paths) => field(data, paths[key] ?? key);
  let text = get("text");
  const replies = field(data, "replies");
  if (!paths.text && text === undefined) {
    text = typeof data === "string" ? data :
      field(data, "reply") ?? field(data, "answer") ?? field(data, "message") ?? field(data, "choices.0.message.content");
    if (Array.isArray(replies)) {
      text = replies.map((item) => {
        const part = typeof item === "string" ? item : item?.text;
        if (typeof part !== "string") throw new Error("Expected text in each reply.");
        return part;
      }).join("\n");
    }
  }

  const signal = get("handoff");
  let handoff: boolean | undefined;
  if (typeof signal === "boolean") handoff = signal;
  else if (paths.handoff && signal === null) handoff = false;
  else if (signal && typeof signal === "object" && !Array.isArray(signal)) handoff = true;
  else if (!paths.handoff && signal == null) {
    const status = field(data, "status");
    if (field(data, "result") === "handoff" || status === "human") handoff = true;
    else if (status === "bot" || status === "resolved" || signal === null) handoff = false;
  }
  const calls = get("tools") ?? (paths.tools ? undefined : field(data, "tool_calls") ?? field(data, "choices.0.message.tool_calls"));
  const names = Array.isArray(calls) ? calls.map((call) =>
    typeof call === "string" ? call : call?.name ?? call?.function?.name) : undefined;
  const tools = names?.every((name) => typeof name === "string" && name) ? names : undefined;
  if (!paths.text && text == null && (handoff || tools?.length)) text = "";
  if (typeof text !== "string") throw new Error(`Expected reply text at ${paths.text ?? "text, reply, answer, message or replies"}. Check response.text.`);
  const context = get("context") ?? (paths.context ? undefined : attributes(field(data, "actions")));
  return { text, handoff, tools, context };
}

const normalize = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();

export function grade(reply: Reply, expect: Expectation): string[] {
  const failures: string[] = [];
  const text = normalize(reply.text);
  for (const part of [expect.contains ?? []].flat()) {
    if (!text.includes(normalize(part))) failures.push(`Missing text: ${JSON.stringify(part)}`);
  }
  for (const part of [expect.notContains ?? []].flat()) {
    if (text.includes(normalize(part))) failures.push(`Unexpected text: ${JSON.stringify(part)}`);
  }
  if (expect.handoff !== undefined && reply.handoff !== expect.handoff) {
    failures.push(`Expected handoff=${expect.handoff}, got ${reply.handoff ?? "no handoff signal"}`);
  }
  for (const [key, value] of Object.entries(expect.context ?? {})) {
    const actual = field(reply.context, key);
    if (!isDeepStrictEqual(actual, value)) failures.push(`Context ${key}: expected ${JSON.stringify(value)}, got ${JSON.stringify(actual) ?? "no value"}`);
  }
  if (expect.tools || expect.notTools) {
    if (!reply.tools) failures.push("Missing or invalid list of tools in response.");
    else {
      if (expect.tools?.length === 0 && reply.tools.length) failures.push("Expected no tools.");
      for (const name of expect.tools ?? []) if (!reply.tools.includes(name)) failures.push(`Missing tool: ${name}`);
      for (const name of expect.notTools ?? []) if (reply.tools.includes(name)) failures.push(`Unexpected tool: ${name}`);
    }
  }
  return failures;
}
