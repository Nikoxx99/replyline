// Cliente mínimo de la API de Chatwoot para un Agent Bot.
// WhatsApp, Instagram y Messenger llegan aquí ya unificados por Chatwoot.
import type { Tenant } from "../core/tenants.js";

export class ChatwootClient {
  constructor(private tenant: Tenant) {
    if (!tenant.chatwoot_url || !tenant.chatwoot_account_id || !tenant.chatwoot_bot_token) {
      throw new Error(`La empresa "${tenant.slug}" no tiene configurado Chatwoot (url, cuenta y token del bot).`);
    }
  }

  private async request(method: string, path: string, body?: unknown) {
    const url = `${this.tenant.chatwoot_url!.replace(/\/$/, "")}/api/v1/accounts/${this.tenant.chatwoot_account_id}${path}`;
    const res = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        // Chatwoot acepta el token del bot en este encabezado (y Bearer en versiones recientes).
        api_access_token: this.tenant.chatwoot_bot_token!,
        Authorization: `Bearer ${this.tenant.chatwoot_bot_token}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`Chatwoot ${method} ${path} respondió ${res.status}: ${await res.text()}`);
    return res.json();
  }

  /** Envía una respuesta pública al cliente en la conversación. */
  sendMessage(conversationId: number, content: string) {
    return this.request("POST", `/conversations/${conversationId}/messages`, {
      content, message_type: "outgoing", private: false,
    });
  }

  /** Nota interna visible solo para los asesores. */
  sendPrivateNote(conversationId: number, content: string) {
    return this.request("POST", `/conversations/${conversationId}/messages`, {
      content, message_type: "outgoing", private: true,
    });
  }

  /** Pasa la conversación a un humano: de "pending" (bot) a "open" (asesores). */
  handoff(conversationId: number) {
    return this.request("POST", `/conversations/${conversationId}/toggle_status`, { status: "open" });
  }

  /** Mensajes de una conversación, para aprender de chats que no pasaron por el webhook. */
  async listMessages(conversationId: number): Promise<any[]> {
    const data = await this.request("GET", `/conversations/${conversationId}/messages`);
    return data.payload ?? [];
  }
}
