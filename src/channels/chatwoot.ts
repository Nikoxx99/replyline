// Chatwoot API clients.
// - ChatwootClient acts as the Agent Bot inside conversations (replies, notes, labels, teams, attributes).
// - ChatwootAdmin uses a person's access token, once, to connect Replyline to an account (bot, inboxes, webhook).
// WhatsApp, Instagram, Messenger and the other channels arrive here already unified by Chatwoot.
import { setTimeout as sleep } from "node:timers/promises";
import type { ConversationState, MessageTemplate } from "../core/turn.js";
import type { Tenant } from "../core/tenants.js";

/** Keep only verifiable public speakers. Other messages break adjacency. */
export function exampleTurns(id: number, messages: any[]) {
  return messages.filter(m => !m.private && m.message_type !== 2).map(m => {
    const valid = typeof m.content === "string" && !m.attachments?.length && m.status !== "failed" &&
      !m.content_attributes?.deleted && !m.content_attributes?.external_error && !m.template_params &&
      !m.content_attributes?.template_params && !m.content_attributes?.replyline &&
      !m.content_attributes?.automation_rule_id && !m.content_attributes?.campaign_id && !m.campaign_id;
    const role = !valid ? "skip" : m.message_type === 0 && m.sender?.type === "contact" ? "customer" :
      m.message_type === 1 && m.sender?.type === "user" ? "human" : "skip";
    return { role, thread: String(id), content: valid ? String(m.content) : "", at: Number(m.created_at) * 1000 };
  });
}

export class ChatwootError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export type SelectItem = { title: string; value: string };
export type Priority = "urgent" | "high" | "medium" | "low" | null;

/** One HTTP call to Chatwoot with a timeout. Retries rate limits always, and server errors only when it is safe. */
async function call(base: string, token: string, method: string, path: string, body: unknown, retrySafe: boolean): Promise<any> {
  const url = `${base.replace(/\/$/, "")}${path}`;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method, signal: AbortSignal.timeout(15_000), redirect: "error",
        // Chatwoot takes the token in api_access_token (and as Bearer in recent versions).
        headers: { "Content-Type": "application/json", api_access_token: token, Authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e: any) {
      if (retrySafe && attempt < 2) { await sleep(400 * 2 ** attempt); continue; }
      const reason = e?.name === "TimeoutError" ? "timed out" : e?.cause?.code || e?.cause?.message || e?.message;
      throw new ChatwootError(`Chatwoot ${method} ${url} failed: ${reason}. Check the server URL and network.`, 0);
    }
    if ((res.status === 429 || (retrySafe && res.status >= 500)) && attempt < 2) {
      const after = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 10) * 1000 : 500 * 2 ** attempt);
      continue;
    }
    const text = await res.text();
    if (!res.ok) {
      // Error pages can echo submitted webhook secrets: keep only Chatwoot's own short error message (a closed
      // WhatsApp window, a missing permission), which is what an operator needs to read in the event log.
      let said = "";
      try { const j = JSON.parse(text); said = String(j?.message ?? j?.error ?? (Array.isArray(j?.errors) ? j.errors.join(", ") : "")); } catch {}
      const reason = /Access to this endpoint is not authorized for bots/i.test(text)
        ? "This endpoint is not authorized for bots." : said.replace(/https?:\/\/\S+/g, "[url]").slice(0, 200) || res.statusText;
      throw new ChatwootError(`Chatwoot ${method} ${url} returned ${res.status}: ${reason}`, res.status);
    }
    try { return text ? JSON.parse(text) : {}; } catch { return {}; }
  }
}

/** Chatwoot sometimes wraps lists in { payload: [...] }. */
const listOf = (data: any): any[] => (Array.isArray(data) ? data : Array.isArray(data?.payload) ? data.payload : []);

export class ChatwootClient {
  private readonly base: string;
  private readonly token: string;
  private readonly readOnly: boolean;
  constructor(tenant: Tenant) {
    this.readOnly = tenant.settings?.observe === true;
    if (!tenant.chatwoot_url || !tenant.chatwoot_account_id || !tenant.chatwoot_bot_token) {
      throw new Error(`Tenant "${tenant.slug}" has no Chatwoot setup (URL, account and bot token). Run: replyline chatwoot connect ${tenant.slug}`);
    }
    this.base = `${tenant.chatwoot_url.replace(/\/$/, "")}/api/v1/accounts/${tenant.chatwoot_account_id}`;
    this.token = tenant.chatwoot_bot_token;
  }
  private async req(method: string, path: string, body?: unknown, retrySafe = method === "GET") {
    // The last line of defense for observe mode: whatever asks for a write, it does not leave.
    if (this.readOnly && method !== "GET") throw new ChatwootError("This tenant only observes: Replyline changes nothing in Chatwoot.", 0);
    return call(this.base, this.token, method, path, body, retrySafe);
  }

  /**
   * Sends a public reply. With items, Chatwoot shows buttons or a list (WhatsApp, web widget) and the text elsewhere.
   * `ref` goes in content_attributes.replyline: Chatwoot reports the new message back to the bot with it, which tells
   * Replyline the message arrived even when the response to this call was lost.
   */
  sendMessage(id: number, content: string, items?: SelectItem[], ref?: string) {
    const attrs = { ...(items?.length ? { items } : {}), ...(ref ? { replyline: ref } : {}) };
    return this.req("POST", `/conversations/${id}/messages`, {
      content, message_type: "outgoing", private: false,
      ...(items?.length ? { content_type: "input_select" } : {}),
      ...(Object.keys(attrs).length ? { content_attributes: attrs } : {}),
    });
  }

  /** Sends an approved WhatsApp template; `content` is what the agents read in Chatwoot. */
  sendTemplate(id: number, content: string, t: MessageTemplate) {
    return this.req("POST", `/conversations/${id}/messages`, {
      content, message_type: "outgoing", private: false,
      template_params: { name: t.name, language: t.language, category: t.category ?? "UTILITY", processed_params: t.params ?? {} },
    });
  }

  /** Status and whether WhatsApp still takes free text. Older versions do not let bots read conversations. */
  async state(id: number): Promise<ConversationState | undefined> {
    try {
      const c = await this.req("GET", `/conversations/${id}`);
      return { status: c?.status, can_reply: typeof c?.can_reply === "boolean" ? c.can_reply : undefined };
    } catch (e) {
      if (e instanceof ChatwootError && (e.status === 401 || e.status === 403)) return undefined;
      throw e;
    }
  }

  /** Internal note visible only to human agents. */
  sendPrivateNote(id: number, content: string) { return this.req("POST", `/conversations/${id}/messages`, { content, message_type: "outgoing", private: true }); }

  /** Hands the conversation to a human: from "pending" (bot) to "open" (agents). */
  setStatus(id: number, status: "open" | "pending" | "resolved" | "snoozed") { return this.req("POST", `/conversations/${id}/toggle_status`, { status }, true); }

  /** Shows "typing..." to the customer while the agent thinks. Best effort. */
  typing(id: number, on: boolean) { return this.req("POST", `/conversations/${id}/toggle_typing_status`, { typing_status: on ? "on" : "off" }, true).catch(() => {}); }

  // Chatwoot replaces the entire field. Only use the webhook snapshot when an older
  // Chatwoot denies bot reads. A failed or malformed read must never erase newer values.
  private async readCurrent<T>(path: string, select: (data: any) => T, snapshot?: T): Promise<T> {
    try {
      return select(await this.req("GET", path));
    } catch (e) {
      if (snapshot !== undefined && e instanceof ChatwootError && (e.status === 401 || e.status === 403)) return snapshot;
      throw e;
    }
  }

  async updateLabels(id: number, add: string[] = [], remove: string[] = [], current?: string[]) {
    if (!add.length && !remove.length) return;
    const now = await this.readCurrent(`/conversations/${id}/labels`, (data) => {
      const labels = Array.isArray(data) ? data : data?.payload;
      if (!Array.isArray(labels)) throw new Error("Chatwoot returned invalid conversation labels.");
      return labels;
    }, current);
    await this.req("POST", `/conversations/${id}/labels`, { labels: [...new Set([...now, ...add])].filter((l) => !remove.includes(l)) }, true);
  }

  /** Assigns the conversation to a team and/or an agent (Chatwoot ids). */
  assign(id: number, to: { team_id?: number; assignee_id?: number }) { return this.req("POST", `/conversations/${id}/assignments`, to, true); }

  setPriority(id: number, priority: Priority) { return this.req("POST", `/conversations/${id}/toggle_priority`, { priority }, true); }

  /**
   * Merges custom attributes into the conversation's own (`current` comes from the webhook).
   * Bot tokens cannot update contacts, so what a flow captures is stored on the conversation.
   */
  async setConversationAttributes(id: number, attrs: Record<string, unknown>, current?: Record<string, unknown>) {
    if (!Object.keys(attrs).length) return;
    const now = await this.readCurrent(`/conversations/${id}`, (data) => {
      const values = data?.custom_attributes;
      if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("Chatwoot returned invalid conversation attributes.");
      return values;
    }, current);
    await this.req("POST", `/conversations/${id}/custom_attributes`, { custom_attributes: { ...now, ...attrs } }, true);
  }

  /** Messages of a conversation. Needs a person's access token: Chatwoot never lets bot tokens list messages. */
  async listMessages(id: number): Promise<any[]> { return listOf(await this.req("GET", `/conversations/${id}/messages`)); }
}

/** Account administration with a person's access token (Profile → Access token). Never stored. */
export class ChatwootAdmin {
  private readonly base: string;
  constructor(url: string, accountId: number, private token: string) { this.base = `${url.replace(/\/$/, "")}/api/v1/accounts/${accountId}`; }
  private req(method: string, path: string, body?: unknown) { return call(this.base, this.token, method, path, body, method !== "POST"); }
  async listMessages(id: number): Promise<any[]> { return listOf(await this.req("GET", `/conversations/${id}/messages`)); }
  async inboxes(): Promise<{ id: number; name: string; channel_type: string }[]> {
    const data = await this.req("GET", "/inboxes");
    if (!Array.isArray(data) && !Array.isArray(data.payload)) {
      throw new ChatwootError(`Expected a Chatwoot inbox list at ${this.base}/inboxes. Check --url and --account.`, 200);
    }
    return listOf(data);
  }
  async agentBots(): Promise<{ id: number; name: string; outgoing_url: string; access_token?: string }[]> { return listOf(await this.req("GET", "/agent_bots")); }
  agentBot(id: number) { return this.req("GET", `/agent_bots/${id}`); }
  createAgentBot(name: string, description: string, outgoing_url: string) { return this.req("POST", "/agent_bots", { name, description, outgoing_url }); }
  updateAgentBot(id: number, patch: { name?: string; description?: string; outgoing_url?: string }) { return this.req("PATCH", `/agent_bots/${id}`, patch); }

  /** Puts the bot on an inbox (null takes it off). */
  setInboxBot(inboxId: number, botId: number | null) { return this.req("POST", `/inboxes/${inboxId}/set_agent_bot`, { agent_bot: botId }); }

  async inboxBot(inboxId: number): Promise<{ id?: number; name?: string } | null> {
    const data = await this.req("GET", `/inboxes/${inboxId}/agent_bot`).catch((e) => { if (e instanceof ChatwootError && e.status === 404) return null; throw e; });
    return data?.agent_bot ?? data ?? null;
  }
  async webhooks(): Promise<{ id: number; url: string; subscriptions: string[] }[]> { const d = await this.req("GET", "/webhooks"); return listOf(d?.payload?.webhooks ?? d); }
  createWebhook(url: string, subscriptions: string[]): Promise<any> { return this.req("POST", "/webhooks", { url, subscriptions }); }
  updateWebhook(id: number, url: string, subscriptions: string[]): Promise<any> { return this.req("PATCH", `/webhooks/${id}`, { url, subscriptions }); }
}
