import { query } from "./db.js";
import type { ChatMessage } from "./llm.js";
import { config } from "./config.js";

export type Role = "customer" | "bot" | "human";

export async function saveMessage(tenantId: string, m: {
  conversationId: number; chatwootMessageId?: number; role: Role; content: string;
}) {
  await query(
    `INSERT INTO messages (tenant_id, conversation_id, chatwoot_message_id, role, content)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, chatwoot_message_id) DO NOTHING`,
    [tenantId, m.conversationId, m.chatwootMessageId ?? null, m.role, m.content],
  );
}

export async function getTranscript(tenantId: string, conversationId: number, limit = 200) {
  const { rows } = await query<{ role: Role; content: string; created_at: Date }>(
    `SELECT role, content, created_at FROM (
       SELECT * FROM messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY created_at DESC, id DESC LIMIT $3
     ) t ORDER BY created_at, id`,
    [tenantId, conversationId, limit],
  );
  return rows;
}

/** Historial reciente en el formato que espera el modelo. */
export async function recentHistory(tenantId: string, conversationId: number): Promise<ChatMessage[]> {
  const rows = await getTranscript(tenantId, conversationId, config.historyMessages);
  return rows.map((r) => ({ role: r.role === "customer" ? "user" : "assistant", content: r.content }));
}

export async function logEvent(tenantId: string, conversationId: number | null, kind: string, detail: object = {}) {
  await query("INSERT INTO agent_events (tenant_id, conversation_id, kind, detail) VALUES ($1,$2,$3,$4)", [
    tenantId, conversationId, kind, JSON.stringify(detail),
  ]);
}
