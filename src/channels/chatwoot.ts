// Chatwoot API clients.
// - ChatwootClient acts as the Agent Bot inside conversations (replies, notes, labels, teams, attributes).
// - ChatwootAdmin uses a person's access token, once, to connect Replyline to an account (bot, inboxes, webhook).
// WhatsApp, Instagram, Messenger and the other channels arrive here already unified by Chatwoot.
import { setTimeout as sleep } from "node:timers/promises";
import type { Tenant } from "../core/tenants.js";

export class ChatwootError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type SelectItem = { title: string; value: string };
export type Priority = "urgent" | "high" | "medium" | "low" | null;

const TIMEOUT_MS = 15_000;

/** One HTTP call to Chatwoot with a timeout. Retries rate limits always, and server errors only when it is safe. */
async function call(base: string, token: string, method: string, path: string, body: unknown, retrySafe: boolean): Promise<any> {
  const url = `${base.replace(/\/$/, "")}${path}`;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          // Chatwoot takes the token in this header (and as Bearer in recent versions).
          api_access_token: token,
          Authorization: `Bearer ${token}`,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e: any) {
      if (retrySafe && attempt < 2) {
        await sleep(400 * 2 ** attempt);
        continue;
      }
      throw new ChatwootError(`Chatwoot ${method} ${path} failed: ${e?.name === "TimeoutError" ? "timed out" : e?.message ?? e}`, 0);
    }
    const retry = res.status === 429 || (retrySafe && res.status >= 500);
    if (retry && attempt < 2) {
      const after = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 10) * 1000 : 500 * 2 ** attempt);
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new ChatwootError(`Chatwoot ${method} ${path} returned ${res.status}: ${text.slice(0, 300)}`, res.status);
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  }
}

/** Chatwoot sometimes wraps lists in { payload: [...] }. */
const listOf = (data: any): any[] => (Array.isArray(data) ? data : Array.isArray(data?.payload) ? data.payload : []);

export class ChatwootClient {
  private readonly base: string;
  private readonly token: string;

  constructor(private tenant: Tenant) {
    if (!tenant.chatwoot_url || !tenant.chatwoot_account_id || !tenant.chatwoot_bot_token) {
      throw new Error(`Tenant "${tenant.slug}" has no Chatwoot setup (URL, account and bot token). Run: replyline chatwoot connect ${tenant.slug}`);
    }
    this.base = `${tenant.chatwoot_url.replace(/\/$/, "")}/api/v1/accounts/${tenant.chatwoot_account_id}`;
    this.token = tenant.chatwoot_bot_token;
  }

  private request(method: string, path: string, body?: unknown, retrySafe = method === "GET") {
    return call(this.base, this.token, method, path, body, retrySafe);
  }

  /** Sends a public reply. With items, Chatwoot shows buttons or a list (WhatsApp, web widget) and the text elsewhere. */
  sendMessage(conversationId: number, content: string, items?: SelectItem[]) {
    return this.request("POST", `/conversations/${conversationId}/messages`, items?.length
      ? { content, message_type: "outgoing", private: false, content_type: "input_select", content_attributes: { items } }
      : { content, message_type: "outgoing", private: false });
  }

  /** Internal note visible only to human agents. */
  sendPrivateNote(conversationId: number, content: string) {
    return this.request("POST", `/conversations/${conversationId}/messages`, { content, message_type: "outgoing", private: true });
  }

  /** Hands the conversation to a human: from "pending" (bot) to "open" (agents). */
  handoff(conversationId: number) {
    return this.setStatus(conversationId, "open");
  }

  setStatus(conversationId: number, status: "open" | "pending" | "resolved" | "snoozed") {
    return this.request("POST", `/conversations/${conversationId}/toggle_status`, { status }, true);
  }

  /** Shows "typing..." to the customer while the agent thinks. Best effort. */
  typing(conversationId: number, on: boolean) {
    return this.request("POST", `/conversations/${conversationId}/toggle_typing_status`, { typing_status: on ? "on" : "off" }, true)
      .catch(() => {});
  }

  /**
   * Adds and removes labels, keeping the ones the conversation already has. Pass the current labels
   * (the webhook carries them) to save a call; bot tokens can read labels only on Chatwoot 4.15+.
   */
  async updateLabels(conversationId: number, add: string[] = [], remove: string[] = [], current?: string[]) {
    if (!add.length && !remove.length) return;
    const now = current ?? listOf(await this.request("GET", `/conversations/${conversationId}/labels`));
    const next = [...new Set([...now, ...add])].filter((l) => !remove.includes(l));
    await this.request("POST", `/conversations/${conversationId}/labels`, { labels: next }, true);
  }

  /** Assigns the conversation to a team and/or an agent (Chatwoot ids). */
  assign(conversationId: number, to: { team_id?: number; assignee_id?: number }) {
    return this.request("POST", `/conversations/${conversationId}/assignments`, to, true);
  }

  setPriority(conversationId: number, priority: Priority) {
    return this.request("POST", `/conversations/${conversationId}/toggle_priority`, { priority }, true);
  }

  /**
   * Merges custom attributes into the conversation's own (`current` comes from the webhook).
   * Bot tokens cannot update contacts, so what a flow captures is stored on the conversation.
   */
  async setConversationAttributes(conversationId: number, attrs: Record<string, unknown>, current: Record<string, unknown> = {}) {
    if (!Object.keys(attrs).length) return;
    await this.request("POST", `/conversations/${conversationId}/custom_attributes`, { custom_attributes: { ...current, ...attrs } }, true);
  }

  /** Messages of a conversation. Needs a person's access token: Chatwoot never lets bot tokens list messages. */
  async listMessages(conversationId: number): Promise<any[]> {
    return listOf(await this.request("GET", `/conversations/${conversationId}/messages`));
  }
}

/** Account administration with a person's access token (Profile → Access token). Never stored. */
export class ChatwootAdmin {
  private readonly base: string;

  constructor(url: string, private accountId: number, private token: string) {
    this.base = `${url.replace(/\/$/, "")}/api/v1/accounts/${accountId}`;
  }

  private request(method: string, path: string, body?: unknown) {
    return call(this.base, this.token, method, path, body, method !== "POST");
  }

  async inboxes(): Promise<{ id: number; name: string; channel_type: string }[]> {
    return listOf(await this.request("GET", "/inboxes"));
  }

  async agentBots(): Promise<{ id: number; name: string; outgoing_url: string; access_token?: string }[]> {
    return listOf(await this.request("GET", "/agent_bots"));
  }

  agentBot(id: number) {
    return this.request("GET", `/agent_bots/${id}`);
  }

  createAgentBot(name: string, description: string, outgoingUrl: string) {
    return this.request("POST", "/agent_bots", { name, description, outgoing_url: outgoingUrl });
  }

  updateAgentBot(id: number, patch: { name?: string; description?: string; outgoing_url?: string }) {
    return this.request("PATCH", `/agent_bots/${id}`, patch);
  }

  /** Puts the bot on an inbox (null takes it off). */
  setInboxBot(inboxId: number, botId: number | null) {
    return this.request("POST", `/inboxes/${inboxId}/set_agent_bot`, { agent_bot: botId });
  }

  async inboxBot(inboxId: number): Promise<{ id?: number; name?: string } | null> {
    const data = await this.request("GET", `/inboxes/${inboxId}/agent_bot`).catch((e) => {
      if (e instanceof ChatwootError && e.status === 404) return null;
      throw e;
    });
    return data?.agent_bot ?? data ?? null;
  }

  async webhooks(): Promise<{ id: number; url: string; subscriptions: string[] }[]> {
    const data = await this.request("GET", "/webhooks");
    return listOf(data?.payload?.webhooks ?? data);
  }

  createWebhook(url: string, subscriptions: string[]) {
    return this.request("POST", "/webhooks", { url, subscriptions });
  }

  updateWebhook(id: number, url: string, subscriptions: string[]) {
    return this.request("PATCH", `/webhooks/${id}`, { url, subscriptions });
  }
}
