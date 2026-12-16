import { lockPool, query } from "./db.js";
import type { ChatMessage } from "./llm.js";
import type { Flow, Session } from "./flows.js";
import type { TurnJob } from "./jobs.js";
import type { AgentTool } from "./tools.js";
import { config } from "./config.js";

/** Removes emails, phone numbers and long numbers before saving. */
export const redact = (text: string) =>
  text.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]").replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]");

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
  const { rows } = await query<{ id: string }>(
    `INSERT INTO messages (tenant_id, conversation_id, chatwoot_message_id, role, content, handled, attachments)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id, chatwoot_message_id) DO NOTHING RETURNING id`,
    [tenantId, m.conversationId, m.chatwootMessageId ?? null, m.role, m.content,
      m.handled ?? m.role !== "customer", m.attachments?.length ? JSON.stringify(m.attachments) : null],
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
export const setMessageText = (tenantId: string, id: number, content: string) =>
  query("UPDATE messages SET content=$3, attachments=NULL, handled = handled OR $3 = '' WHERE tenant_id=$1 AND id=$2", [tenantId, id, content]);

export async function getTranscript(tenantId: string, conversationId: number, limit = 200) {
  return (await query<{ id: string; role: Role; content: string; handled: boolean; created_at: Date }>(
    `SELECT id, role, content, handled, created_at FROM (
       SELECT * FROM messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY created_at DESC, id DESC LIMIT $3
     ) t ORDER BY created_at, id`,
    [tenantId, conversationId, limit],
  )).rows;
}

/** Marks customer messages as handled (e.g. when a human agent replies). */
export const markHandled = (tenantId: string, conversationId: number, ids?: number[]) =>
  query(
    "UPDATE messages SET handled=true WHERE tenant_id=$1 AND conversation_id=$2 AND NOT handled AND ($3::bigint[] IS NULL OR id = ANY($3))",
    [tenantId, conversationId, ids ?? null],
  );

export const logEvent = (tenantId: string, conversationId: number | null, kind: string, detail: object = {}) =>
  query("INSERT INTO agent_events (tenant_id, conversation_id, kind, detail) VALUES ($1,$2,$3,$4)", [
    tenantId, conversationId, kind, JSON.stringify(detail),
  ]);

export type Turn = {
  burst: { id: number; content: string; hasMedia?: boolean }[];
  history: ChatMessage[];
  botTurns: number;
  flows: Flow[];
  session: Session | null;
  rawTools: (AgentTool & { headers_enc: string | null })[];
};

type RawMsg = { id: number; role: Role; content: string; handled: boolean; has_media: boolean };

/**
 * Handles one turn of a conversation at a time, even across several Replyline instances.
 * Inside the advisory lock, fetches the unanswered customer messages (the burst), earlier history,
 * recent bot turns, active flows, flow session and active tools in one query.
 * If another turn already answered those messages, the burst is empty.
 */
export async function withConversationTurn<T>(tenantId: string, conversationId: number, fn: (turn: Turn) => Promise<T>): Promise<T> {
  const client = await lockPool.connect();
  // If Postgres drops this connection mid-turn, the query fails (and the turn retries); the process stays up.
  const onError = (e: Error) => console.error("[db] lock connection error:", e.message);
  client.on("error", onError);
  const key = `${tenantId}:${conversationId}`;
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [key]);
    const { rows: [st] } = await client.query<{
      messages: RawMsg[]; bot_turns: number; flows: Flow[]; session: Session | null;
      tools: (AgentTool & { headers_enc: string | null })[];
    }>(
      `SELECT
         (SELECT coalesce(json_agg(t ORDER BY id), '[]'::json) FROM (
            SELECT id, role, content, handled, (attachments IS NOT NULL) AS has_media
            FROM messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY id DESC LIMIT $3
          ) t) AS messages,
         (SELECT count(*)::int FROM agent_events
            WHERE tenant_id=$1 AND conversation_id=$2 AND kind='answered' AND created_at > now() - interval '10 minutes') AS bot_turns,
         (SELECT coalesce(json_agg(f.definition ORDER BY f.flow_id), '[]'::json) FROM flows f WHERE f.tenant_id=$1 AND f.active) AS flows,
         (SELECT row_to_json(s) FROM (
            SELECT flow_id, node, mode, vars, retries, updated_at FROM flow_sessions WHERE tenant_id=$1 AND conversation_id=$2
          ) s) AS session,
         (SELECT coalesce(json_agg(a ORDER BY a.name), '[]'::json) FROM agent_tools a WHERE a.tenant_id=$1 AND a.active) AS tools`,
      [tenantId, conversationId, config.historyMessages + 20],
    );
    const pending = (r: RawMsg) => r.role === "customer" && !r.handled;
    const burst = st.messages.filter(pending).map((r) => ({ id: Number(r.id), content: r.content, hasMedia: r.has_media }));
    const history: ChatMessage[] = st.messages.filter((r) => !pending(r)).slice(-config.historyMessages)
      .map((r) => ({ role: r.role === "customer" ? "user" : "assistant", content: r.content }));
    return await fn({ burst, history, botTurns: st.bot_turns, flows: st.flows, session: st.session, rawTools: st.tools });
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]).catch(() => {});
    client.off("error", onError);
    client.release();
  }
}

/** Atomically persists a turn's bot reply, marks burst handled, updates/clears flow session, logs event and finishes turn_job in one query. */
export async function commitTurn(tenantId: string, conversationId: number, opts: {
  botReply?: string;
  burstIds: number[];
  session?: Session | null; // undefined = leave untouched, null = delete, object = upsert
  event?: { kind: string; detail: object };
  finishJob?: TurnJob;
}) {
  const s = opts.session;
  const sessionMode = s === undefined ? 0 : s === null ? 1 : 2;
  await query(
    `WITH
       bot AS (
         INSERT INTO messages (tenant_id, conversation_id, role, content, handled)
         SELECT $1, $2, 'bot', $3::text, true WHERE $3::text IS NOT NULL
       ),
       handled AS (
         UPDATE messages SET handled=true
         WHERE tenant_id=$1 AND conversation_id=$2 AND NOT handled AND id = ANY($4::bigint[])
       ),
       sdel AS (
         DELETE FROM flow_sessions WHERE $5::int = 1 AND tenant_id=$1 AND conversation_id=$2
       ),
       sups AS (
         INSERT INTO flow_sessions (tenant_id, conversation_id, flow_id, node, mode, vars, retries, updated_at)
         SELECT $1, $2, $6::text, $7::text, $8::text, $9::jsonb, $10::int, now() WHERE $5::int = 2
         ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET
           flow_id=EXCLUDED.flow_id, node=EXCLUDED.node, mode=EXCLUDED.mode, vars=EXCLUDED.vars, retries=EXCLUDED.retries, updated_at=now()
       ),
       ev AS (
         INSERT INTO agent_events (tenant_id, conversation_id, kind, detail)
         SELECT $1, $2, $11::text, $12::jsonb WHERE $11::text IS NOT NULL
       ),
       jdel AS (
         DELETE FROM turn_jobs WHERE $13::int IS NOT NULL AND tenant_id=$1 AND conversation_id=$2 AND version=$13::int RETURNING 1
       )
     UPDATE turn_jobs SET locked_until=NULL
     WHERE $13::int IS NOT NULL AND tenant_id=$1 AND conversation_id=$2 AND NOT EXISTS (SELECT 1 FROM jdel)`,
    [
      tenantId, conversationId,
      opts.botReply || null,
      opts.burstIds,
      sessionMode,
      s?.flow_id ?? null, s?.node ?? null, s?.mode ?? null, s ? JSON.stringify(s.vars) : null, s?.retries ?? null,
      opts.event?.kind ?? null, opts.event ? JSON.stringify(opts.event.detail) : null,
      opts.finishJob?.version ?? null,
    ],
  );
}
