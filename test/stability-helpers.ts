// A fake outside world for the stability tests: Chatwoot, the business API, media files and an OpenAI-compatible
// model server, all on one port, where every call can be delayed, failed, dropped or held until the test says so.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export type Call = {
  at: number; method: string; url: string; body: any;
  /** Chatwoot conversation id, when the call is about one. */
  conv?: number;
  /** Last part of the path: messages, toggle_status, labels... */
  action: string;
};

export type Outcome = {
  status?: number; json?: unknown; text?: string; headers?: Record<string, string>; delayMs?: number;
  /** Close the socket without answering (the call was received and recorded). */
  drop?: boolean;
  /** Never answer. */
  hang?: boolean;
  /** Send the headers and one byte, then nothing. */
  hangBody?: boolean;
} | undefined | void;

export type World = Awaited<ReturnType<typeof startWorld>>;

export async function startWorld() {
  const calls: Call[] = [];
  const state: { rule?: (c: Call) => Outcome | Promise<Outcome> } = {};
  const read = (req: IncomingMessage) => new Promise<Buffer>((ok) => {
    const parts: Buffer[] = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => ok(Buffer.concat(parts)));
  });

  const server = createServer(async (req, res) => {
    const raw = await read(req);
    const url = req.url ?? "/";
    let body: any = null;
    try {
      body = raw.length ? JSON.parse(raw.toString("utf8")) : null;
    } catch {
      body = raw.toString("latin1");
    }
    const call: Call = {
      at: performance.now(), method: req.method!, url, body,
      conv: Number(url.match(/\/conversations\/(\d+)\//)?.[1]) || undefined,
      action: new URL(url, "http://x").pathname.split("/").pop() ?? "",
    };
    calls.push(call);
    const o: Outcome = await state.rule?.(call);
    if (o?.delayMs) await new Promise((ok) => setTimeout(ok, o.delayMs));
    if (o?.drop) return void req.socket.destroy();
    if (o?.hang) return;
    if (o?.hangBody) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return void res.write("{");
    }
    const send = (status: number, data: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": typeof data === "string" ? "text/plain" : "application/json", ...headers });
      res.end(typeof data === "string" ? data : JSON.stringify(data));
    };
    if (o && (o.status || o.json !== undefined || o.text !== undefined)) return send(o.status ?? 200, o.text ?? o.json ?? { error: "boom" }, o.headers);

    if (url.startsWith("/openai/")) {
      if (call.action === "embeddings") {
        const input: string[] = [].concat(body.input);
        return send(200, {
          object: "list", model: body.model, usage: { prompt_tokens: 1, total_tokens: 1 },
          data: input.map((_, index) => ({ object: "embedding", index, embedding: Array.from({ length: Number(process.env.EMBEDDING_DIM) }, (_, i) => (i === 0 ? 1 : 0)) })),
        });
      }
      return send(200, modelReply(`model answer to: ${lastUserText(body)}`));
    }
    const order = url.match(/^\/biz\/orders\/([^/?]+)/);
    if (order) return send(200, { number: order[1], status: "in transit", tracking: `TRK-${order[1]}` });
    if (url.startsWith("/biz/bookings")) return send(200, { booked: true });
    if (url.startsWith("/media/")) return send(200, `transcript of ${call.action}`);
    return send(200, { id: calls.length, payload: [] });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    base, calls, state,
    /** Public messages the customer received in a conversation, in order. */
    replies: (conv: number) => calls.filter((c) => c.conv === conv && c.action === "messages" && c.method === "POST" && c.body?.private === false)
      .map((c) => String(c.body.content)),
    notes: (conv: number) => calls.filter((c) => c.conv === conv && c.action === "messages" && c.body?.private === true),
    statuses: (conv: number) => calls.filter((c) => c.conv === conv && c.action === "toggle_status").map((c) => c.body.status as string),
    /** Resolves with the first call that matches, past or future. */
    async seen(match: (c: Call) => boolean, timeoutMs = 10_000): Promise<Call> {
      for (const until = Date.now() + timeoutMs; Date.now() < until; await new Promise((ok) => setTimeout(ok, 5))) {
        const hit = calls.find(match);
        if (hit) return hit;
      }
      throw new Error("the expected call never arrived");
    },
    reset() {
      calls.length = 0;
      state.rule = undefined;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Holds the matching calls until `release()`: this is how the tests act in the middle of a turn. */
export function gate() {
  let release!: () => void;
  const open = new Promise<void>((ok) => (release = ok));
  return { open, release };
}

/** The text of the last user message in an OpenAI Responses request. */
export function lastUserText(body: any): string {
  const last = [].concat(body?.input ?? []).filter((m: any) => m.role === "user").at(-1) as any;
  return typeof last?.content === "string" ? last.content : (last?.content ?? []).map((p: any) => p.text ?? "").join("");
}

/** A minimal answer of the OpenAI Responses API. */
export const modelReply = (text: string) => ({
  id: `resp_${Math.random().toString(36).slice(2)}`, object: "response", created_at: Math.floor(Date.now() / 1000), status: "completed", model: "fake-openai",
  output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }],
  usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
});

let nextId = 1_000;
export const newId = () => nextId++;

/** A customer message as Chatwoot sends it. */
export const incoming = (conv: number, content: string, extra: Record<string, unknown> = {}, conversation: Record<string, unknown> = {}) => ({
  event: "message_created", id: newId(), message_type: "incoming", content, sender: { id: 7, name: "Ana", phone_number: "+573001112233", type: "contact" },
  conversation: { id: conv, status: "pending", channel: "Channel::Whatsapp", inbox_id: 1, labels: [], custom_attributes: {}, ...conversation }, ...extra,
});

/** A person's reply from the Chatwoot inbox. */
export const human = (conv: number, content: string | null, extra: Record<string, unknown> = {}) => ({
  event: "message_created", id: newId(), message_type: "outgoing", content, sender: { id: 2, name: "Maria", type: "user" },
  conversation: { id: conv, status: "pending" }, ...extra,
});

/** The webhook Chatwoot sends back for a message the bot just created, with the attributes the bot gave it. */
export const receipt = (c: Call) => ({
  event: "message_created", id: newId(), message_type: "outgoing", private: c.body.private, content: c.body.content,
  content_attributes: c.body.content_attributes ?? {}, sender: { id: 1, name: "Replyline", type: "agent_bot" },
  conversation: { id: c.conv, status: "pending" },
});

export const statusChanged = (conv: number, status: string) => ({
  event: "conversation_status_changed", id: conv, status, conversation: { id: conv, status },
});

export const until = async (ok: () => unknown | Promise<unknown>, timeoutMs = 10_000, what = "condition") => {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) if (await ok()) return;
  throw new Error(`timed out waiting for: ${what}`);
};
