import type pg from "pg";
import { lockPool, query } from "./db.js";
import type { ChatMessage } from "./llm.js";
import type { Flow, Session } from "./flows.js";
import type { TurnJob } from "./jobs.js";
import type { AgentTool } from "./tools.js";
import { config } from "./config.js";

/** Removes emails, phone numbers and long numbers before saving. */
export const redact = (text: string) =>
  text.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]").replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]");

/**
 * Text Postgres always accepts: no NUL characters (text rejects them) and no half emoji (jsonb rejects a lone
 * surrogate, and a cut at a fixed length can leave one) (R06, R10).
 */
export const clean = (text: string) => text.toWellFormed().replaceAll("\u0000", "");

/** JSON for a jsonb column, with every string cleaned. */
export const toJson = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "string" ? clean(v) : v));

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
    tenantId, conversationId, kind, toJson(detail),
  ]);

export type BurstMessage = { id: number; content: string; hasMedia?: boolean };
export type Turn = {
  /** Every unanswered customer message, in the order the customer wrote them. */
  burst: BurstMessage[];
  history: ChatMessage[];
  botTurns: number;
  flows: Flow[];
  session: Session | null;
  rawTools: (AgentTool & { headers_enc: string | null })[];
};

/** Most messages one turn answers; the rest wait for the next turn. */
const MAX_BURST = 200;

/**
 * Runs `fn` for one conversation at a time in this process, in arrival order. A busy conversation then holds one
 * lock connection, not one per waiting request: the others never run out of connections (R21).
 */
const queues = new Map<string, Promise<unknown>>();
function inOrder<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

/** Holds the conversation's lock while `fn` runs, even across several Replyline instances. */
export function withConversationLock<T>(tenantId: string, conversationId: number, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const key = `${tenantId}:${conversationId}`;
  return inOrder(key, async () => {
    const client = await lockPool.connect();
    // If Postgres drops this connection mid-turn, the query fails (and the turn retries); the process stays up.
    const onError = (e: Error) => console.error("[db] lock connection error:", e.message);
    client.on("error", onError);
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [key]);
      return await fn(client);
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]).catch(() => {});
      client.off("error", onError);
      client.release();
    }
  });
}

/**
 * Handles one turn of a conversation at a time. Inside the lock, fetches the unanswered customer messages
 * (the burst, all of them: R09), the history before them, recent bot turns, active flows, the flow session and
 * active tools in one query. If another turn already answered those messages, the burst is empty.
 */
export function withConversationTurn<T>(tenantId: string, conversationId: number, fn: (turn: Turn) => Promise<T>): Promise<T> {
  return withConversationLock(tenantId, conversationId, async (client) => {
    const { rows: [st] } = await client.query<{
      burst: { id: string; content: string; has_media: boolean; chatwoot_message_id: string | null }[];
      history: { role: Role; content: string }[]; bot_turns: number; flows: Flow[]; session: Session | null;
      tools: (AgentTool & { headers_enc: string | null })[];
    }>(
      `SELECT
         (SELECT coalesce(json_agg(t ORDER BY t.id), '[]'::json) FROM (
            SELECT id, content, chatwoot_message_id, (attachments IS NOT NULL) AS has_media FROM messages
            WHERE tenant_id=$1 AND conversation_id=$2 AND role='customer' AND NOT handled ORDER BY id LIMIT ${MAX_BURST}
          ) t) AS burst,
         (SELECT coalesce(json_agg(t ORDER BY t.id), '[]'::json) FROM (
            SELECT id, role, content FROM messages
            WHERE tenant_id=$1 AND conversation_id=$2 AND (handled OR role <> 'customer') ORDER BY id DESC LIMIT $3
          ) t) AS history,
         (SELECT count(*)::int FROM agent_events
            WHERE tenant_id=$1 AND conversation_id=$2 AND kind='answered' AND created_at > now() - interval '10 minutes') AS bot_turns,
         (SELECT coalesce(json_agg(f.definition ORDER BY f.flow_id), '[]'::json) FROM flows f WHERE f.tenant_id=$1 AND f.active) AS flows,
         (SELECT row_to_json(s) FROM (
            SELECT flow_id, node, mode, vars, retries, updated_at FROM flow_sessions WHERE tenant_id=$1 AND conversation_id=$2
          ) s) AS session,
         (SELECT coalesce(json_agg(a ORDER BY a.name), '[]'::json) FROM agent_tools a WHERE a.tenant_id=$1 AND a.active) AS tools`,
      [tenantId, conversationId, config.historyMessages],
    );
    // Chatwoot can deliver webhooks out of order: its message ids keep the order the customer wrote in (R29).
    const rows = st.burst.every((r) => r.chatwoot_message_id !== null)
      ? [...st.burst].sort((a, b) => Number(a.chatwoot_message_id) - Number(b.chatwoot_message_id))
      : st.burst;
    const burst = rows.map((r) => ({ id: Number(r.id), content: r.content, hasMedia: r.has_media }));
    const history: ChatMessage[] = st.history.map((r) => ({ role: r.role === "customer" ? "user" : "assistant", content: r.content }));
    return fn({ burst, history, botTurns: st.bot_turns, flows: st.flows, session: st.session, rawTools: st.tools });
  });
}

export type TurnCommit = {
  botReply?: string;
  /** The messages this turn answered; absent = every unanswered message of the conversation. */
  burstIds?: number[];
  /** Absent = leave untouched, null = delete, object = save (and refresh its idle timer). */
  session?: Session | null;
  event?: { kind: string; detail: object };
};

/**
 * Stores a finished turn in one statement: the bot's reply, the burst marked handled, the flow session, the event,
 * and the durable turn (deleted, or left for the newer messages that arrived meanwhile, unlocked and with a clean
 * state). Only the claim that ran the turn can finish it.
 */
export async function commitTurn(tenantId: string, conversationId: number, opts: TurnCommit & { job?: TurnJob }) {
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
         WHERE tenant_id=$1 AND conversation_id=$2 AND NOT handled AND ($4::bigint[] IS NULL OR id = ANY($4::bigint[]))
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
         DELETE FROM turn_jobs WHERE $14::uuid IS NOT NULL AND tenant_id=$1 AND conversation_id=$2 AND version=$13::int AND claimed_by=$14::uuid RETURNING 1
       )
     UPDATE turn_jobs SET locked_until=NULL, claimed_by=NULL, state=NULL
     WHERE $14::uuid IS NOT NULL AND tenant_id=$1 AND conversation_id=$2 AND claimed_by=$14::uuid AND NOT EXISTS (SELECT 1 FROM jdel)`,
    [
      tenantId, conversationId,
      opts.botReply ? clean(opts.botReply) : null,
      opts.burstIds ?? null,
      sessionMode,
      s?.flow_id ?? null, s?.node ?? null, s?.mode ?? null, s ? toJson(s.vars) : null, s?.retries ?? null,
      opts.event?.kind ?? null, opts.event ? toJson(opts.event.detail) : null,
      opts.job?.version ?? null, opts.job?.claimed_by ?? null,
    ],
  );
}
