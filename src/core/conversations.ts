import { lockPool, query } from "./db.js";
import type { ChatMessage } from "./llm.js";
import { config } from "./config.js";

export type Role = "customer" | "bot" | "human";

/**
 * Saves a message. Returns its id, or null when Chatwoot already sent it (repeated webhook).
 * Customer messages start unhandled (handled=false) until the bot answers them.
 */
export async function saveMessage(tenantId: string, m: {
  conversationId: number; chatwootMessageId?: number; role: Role; content: string; handled?: boolean;
  /** Attachments still to be turned into text (the turn does it). */
  attachments?: unknown[];
}): Promise<number | null> {
  const handled = m.handled ?? m.role !== "customer";
  const { rows } = await query<{ id: string }>(
    `INSERT INTO messages (tenant_id, conversation_id, chatwoot_message_id, role, content, handled, attachments)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id, chatwoot_message_id) DO NOTHING RETURNING id`,
    [tenantId, m.conversationId, m.chatwootMessageId ?? null, m.role, m.content, handled,
      m.attachments?.length ? JSON.stringify(m.attachments) : null],
  );
  return rows[0] ? Number(rows[0].id) : null;
}

/** Messages whose attachments are not text yet. */
export async function pendingMedia(tenantId: string, conversationId: number) {
  const { rows } = await query<{ id: string; content: string; attachments: any[] }>(
    "SELECT id, content, attachments FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND attachments IS NOT NULL ORDER BY id",
    [tenantId, conversationId],
  );
  return rows.map((r) => ({ id: Number(r.id), content: r.content, attachments: r.attachments }));
}

/** Stores the text of a message's attachments; an empty result closes the message. */
export async function setMessageText(tenantId: string, id: number, content: string) {
  await query(
    "UPDATE messages SET content=$3, attachments=NULL, handled = handled OR $3 = '' WHERE tenant_id=$1 AND id=$2",
    [tenantId, id, content],
  );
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

/** Whether Chatwoot already sent this message (webhooks can be repeated). */
export async function messageExists(tenantId: string, chatwootMessageId?: number): Promise<boolean> {
  if (chatwootMessageId === undefined || chatwootMessageId === null) return false;
  const { rowCount } = await query("SELECT 1 FROM messages WHERE tenant_id=$1 AND chatwoot_message_id=$2", [tenantId, chatwootMessageId]);
  return (rowCount ?? 0) > 0;
}

/** Id of the latest customer message in the conversation. */
export async function lastCustomerMessageId(tenantId: string, conversationId: number): Promise<number | null> {
  const { rows } = await query<{ id: string }>(
    "SELECT max(id) AS id FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='customer'",
    [tenantId, conversationId],
  );
  return rows[0]?.id ? Number(rows[0].id) : null;
}

/** Marks customer messages as handled (e.g. when a human agent replies). */
export async function markHandled(tenantId: string, conversationId: number, ids?: number[]) {
  await query(
    `UPDATE messages SET handled=true WHERE tenant_id=$1 AND conversation_id=$2 AND NOT handled
       AND ($3::bigint[] IS NULL OR id = ANY($3))`,
    [tenantId, conversationId, ids ?? null],
  );
}

export type Turn = { burst: { id: number; content: string }[]; history: ChatMessage[] };

/**
 * Handles one turn of a conversation at a time, even across several Replyline instances.
 * Inside the lock, `fn` gets the unanswered customer messages (the burst) and the earlier history.
 * If another turn already answered those messages, the burst is empty.
 */
export async function withConversationTurn<T>(
  tenantId: string, conversationId: number, fn: (turn: Turn) => Promise<T>,
): Promise<T> {
  const client = await lockPool.connect();
  // If Postgres drops this connection mid-turn, the query fails (and the turn retries); the process stays up.
  const onError = (e: Error) => console.error("[db] lock connection error:", e.message);
  client.on("error", onError);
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
    client.off("error", onError);
    client.release();
  }
}

export async function logEvent(tenantId: string, conversationId: number | null, kind: string, detail: object = {}) {
  await query("INSERT INTO agent_events (tenant_id, conversation_id, kind, detail) VALUES ($1,$2,$3,$4)", [
    tenantId, conversationId, kind, JSON.stringify(detail),
  ]);
}
