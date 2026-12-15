import { lockPool, query } from "./db.js";
import type { ChatMessage } from "./llm.js";
import { config } from "./config.js";

export type Role = "customer" | "bot" | "human";

/**
 * Guarda un mensaje. Devuelve su id, o null si Chatwoot ya lo había enviado (webhook repetido).
 * Los mensajes del cliente nacen sin atender (handled=false) hasta que el bot los responde.
 */
export async function saveMessage(tenantId: string, m: {
  conversationId: number; chatwootMessageId?: number; role: Role; content: string; handled?: boolean;
}): Promise<number | null> {
  const handled = m.handled ?? m.role !== "customer";
  const { rows } = await query<{ id: string }>(
    `INSERT INTO messages (tenant_id, conversation_id, chatwoot_message_id, role, content, handled)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id, chatwoot_message_id) DO NOTHING RETURNING id`,
    [tenantId, m.conversationId, m.chatwootMessageId ?? null, m.role, m.content, handled],
  );
  return rows[0] ? Number(rows[0].id) : null;
}

export async function getTranscript(tenantId: string, conversationId: number, limit = 200) {
  const { rows } = await query<{ id: string; role: Role; content: string; handled: boolean; created_at: Date }>(
    `SELECT id, role, content, handled, created_at FROM (
       SELECT * FROM messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY created_at DESC, id DESC LIMIT $3
     ) t ORDER BY created_at, id`,
    [tenantId, conversationId, limit],
  );
  return rows;
}

const toChat = (r: { role: Role; content: string }): ChatMessage => ({ role: r.role === "customer" ? "user" : "assistant", content: r.content });

/** Si Chatwoot ya había enviado este mensaje (los webhooks se pueden repetir). */
export async function messageExists(tenantId: string, chatwootMessageId?: number): Promise<boolean> {
  if (chatwootMessageId === undefined || chatwootMessageId === null) return false;
  const { rowCount } = await query("SELECT 1 FROM messages WHERE tenant_id=$1 AND chatwoot_message_id=$2", [tenantId, chatwootMessageId]);
  return (rowCount ?? 0) > 0;
}

/** Id del último mensaje del cliente en la conversación. */
export async function lastCustomerMessageId(tenantId: string, conversationId: number): Promise<number | null> {
  const { rows } = await query<{ id: string }>(
    "SELECT max(id) AS id FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='customer'",
    [tenantId, conversationId],
  );
  return rows[0]?.id ? Number(rows[0].id) : null;
}

/** Marca como atendidos los mensajes del cliente (p. ej. cuando responde un asesor). */
export async function markHandled(tenantId: string, conversationId: number, ids?: number[]) {
  await query(
    `UPDATE messages SET handled=true WHERE tenant_id=$1 AND conversation_id=$2 AND NOT handled
       AND ($3::bigint[] IS NULL OR id = ANY($3))`,
    [tenantId, conversationId, ids ?? null],
  );
}

export type Turn = { burst: { id: number; content: string }[]; history: ChatMessage[] };

/**
 * Atiende una conversación de a un turno a la vez, aunque haya varias instancias de Replyline.
 * Dentro del bloqueo, `fn` recibe los mensajes del cliente sin responder (la ráfaga) y el historial anterior.
 * Si otro turno ya respondió esos mensajes, la ráfaga llega vacía.
 */
export async function withConversationTurn<T>(
  tenantId: string, conversationId: number, fn: (turn: Turn) => Promise<T>,
): Promise<T> {
  const client = await lockPool.connect();
  const key = `${tenantId}:${conversationId}`;
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [key]);
    const { rows } = await client.query<{ id: string; role: Role; content: string; handled: boolean }>(
      `SELECT id, role, content, handled FROM (
         SELECT * FROM messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY id DESC LIMIT $3
       ) t ORDER BY id`,
      [tenantId, conversationId, config.historyMessages + 20],
    );
    const pending = (r: { role: Role; handled: boolean }) => r.role === "customer" && !r.handled;
    const burst = rows.filter(pending).map((r) => ({ id: Number(r.id), content: r.content }));
    const history = rows.filter((r) => !pending(r)).slice(-config.historyMessages).map(toChat);
    return await fn({ burst, history });
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]).catch(() => {});
    client.release();
  }
}

export async function logEvent(tenantId: string, conversationId: number | null, kind: string, detail: object = {}) {
  await query("INSERT INTO agent_events (tenant_id, conversation_id, kind, detail) VALUES ($1,$2,$3,$4)", [
    tenantId, conversationId, kind, JSON.stringify(detail),
  ]);
}
