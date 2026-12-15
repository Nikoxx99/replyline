// Minimal Chatwoot API client for an Agent Bot.
// WhatsApp, Instagram, Messenger and the other channels arrive here already unified by Chatwoot.
import type { Tenant } from "../core/tenants.js";

export class ChatwootClient {
  constructor(private tenant: Tenant) {
    if (!tenant.chatwoot_url || !tenant.chatwoot_account_id || !tenant.chatwoot_bot_token) {
      throw new Error(`Tenant "${tenant.slug}" has no Chatwoot setup (URL, account and bot token).`);
    }
  }

  private async request(method: string, path: string, body?: unknown) {
    const url = `${this.tenant.chatwoot_url!.replace(/\/$/, "")}/api/v1/accounts/${this.tenant.chatwoot_account_id}${path}`;
    const res = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        // Chatwoot takes the bot token in this header (and as Bearer in recent versions).
        api_access_token: this.tenant.chatwoot_bot_token!,
        Authorization: `Bearer ${this.tenant.chatwoot_bot_token}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`Chatwoot ${method} ${path} returned ${res.status}: ${await res.text()}`);
    return res.json();
  }

  /** Sends a public reply to the customer in the conversation. */
  sendMessage(conversationId: number, content: string) {
    return this.request("POST", `/conversations/${conversationId}/messages`, {
      content, message_type: "outgoing", private: false,
    });
  }

  /** Internal note visible only to human agents. */
  sendPrivateNote(conversationId: number, content: string) {
    return this.request("POST", `/conversations/${conversationId}/messages`, {
      content, message_type: "outgoing", private: true,
    });
  }

  /** Hands the conversation to a human: from "pending" (bot) to "open" (agents). */
  handoff(conversationId: number) {
    return this.request("POST", `/conversations/${conversationId}/toggle_status`, { status: "open" });
  }

  /** Messages of a conversation, to learn from chats that did not go through the webhook. */
  async listMessages(conversationId: number): Promise<any[]> {
    const data = await this.request("GET", `/conversations/${conversationId}/messages`);
    return data.payload ?? [];
  }
}
