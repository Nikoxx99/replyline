// Métricas por empresa sobre el registro de eventos: qué tanto resuelve solo, por qué pasa a humano
// y qué preguntan los clientes que el conocimiento todavía no responde.
import { query } from "./db.js";

export type Metrics = {
  days: number;
  conversations: number;          // conversaciones que atendió Replyline en el periodo
  withoutHuman: number;           // de esas, cuántas no pasaron a humano ni tuvieron respuesta de un asesor
  resolutionRate: number;         // withoutHuman / conversations (0 a 1)
  answers: number;                // respuestas enviadas
  handoffs: number;               // traspasos a humano
  resolved: number;               // conversaciones marcadas como resueltas en Chatwoot
  handoffReasons: { category: string; count: number }[];
  unanswered: { question: string; count: number; last: Date }[];
  topDocuments: { id: string; title: string; count: number }[]; // documento principal de cada respuesta
  tools: { name: string; count: number }[];
  media: { kind: string; ok: number; failed: number }[];
  daily: { day: string; answers: number; handoffs: number }[];
};

export async function getMetrics(tenantId: string, days = 30): Promise<Metrics> {
  const since = `now() - make_interval(days => $2::int)`;
  const p = [tenantId, days];

  const [conv, counts, reasons, unanswered, docs, tools, media, daily] = await Promise.all([
    query<{ conversations: number; without_human: number }>(
      `WITH attended AS (
         SELECT DISTINCT conversation_id FROM agent_events
         WHERE tenant_id=$1 AND kind IN ('answered','handoff') AND created_at >= ${since} AND conversation_id IS NOT NULL
       )
       SELECT count(*)::int AS conversations,
         count(*) FILTER (WHERE NOT EXISTS (
           SELECT 1 FROM agent_events e WHERE e.tenant_id=$1 AND e.conversation_id=a.conversation_id AND e.kind='handoff')
           AND NOT EXISTS (
           SELECT 1 FROM messages m WHERE m.tenant_id=$1 AND m.conversation_id=a.conversation_id AND m.role='human')
         )::int AS without_human
       FROM attended a`, p),
    query<{ kind: string; n: number }>(
      `SELECT kind, count(*)::int AS n FROM agent_events WHERE tenant_id=$1 AND created_at >= ${since} GROUP BY kind`, p),
    query<{ category: string; count: number }>(
      `SELECT coalesce(detail->>'category','otro') AS category, count(*)::int AS count FROM agent_events
       WHERE tenant_id=$1 AND kind='handoff' AND created_at >= ${since} GROUP BY 1 ORDER BY 2 DESC`, p),
    query<{ question: string; count: number; last: Date }>(
      `SELECT min(detail->>'question') AS question, count(*)::int AS count, max(created_at) AS last FROM agent_events
       WHERE tenant_id=$1 AND kind='handoff' AND detail->>'category'='sin_informacion' AND created_at >= ${since}
         AND coalesce(detail->>'question','') <> ''
       GROUP BY lower(regexp_replace(detail->>'question', '[^[:alnum:]]+', ' ', 'g'))
       ORDER BY count(*) DESC, max(created_at) DESC LIMIT 20`, p),
    query<{ id: string; title: string; count: number }>(
      `SELECT d.id, d.title, count(*)::int AS count
       FROM agent_events e JOIN documents d ON d.id::text = e.detail->'sources'->>0 AND d.tenant_id = e.tenant_id
       WHERE e.tenant_id=$1 AND e.kind='answered' AND e.created_at >= ${since}
       GROUP BY d.id, d.title ORDER BY 3 DESC LIMIT 10`, p),
    query<{ name: string; count: number }>(
      `SELECT t.name, count(*)::int AS count
       FROM agent_events e CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(e.detail->'tools','[]')) AS t(name)
       WHERE e.tenant_id=$1 AND e.kind IN ('answered','handoff') AND e.created_at >= ${since}
       GROUP BY 1 ORDER BY 2 DESC`, p),
    query<{ kind: string; ok: number; failed: number }>(
      `SELECT detail->>'kind' AS kind, count(*) FILTER (WHERE (detail->>'ok')::boolean)::int AS ok,
         count(*) FILTER (WHERE NOT (detail->>'ok')::boolean)::int AS failed
       FROM agent_events WHERE tenant_id=$1 AND kind='media' AND created_at >= ${since} GROUP BY 1 ORDER BY 1`, p),
    query<{ day: string; answers: number; handoffs: number }>(
      `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
         count(*) FILTER (WHERE kind='answered')::int AS answers, count(*) FILTER (WHERE kind='handoff')::int AS handoffs
       FROM agent_events WHERE tenant_id=$1 AND kind IN ('answered','handoff') AND created_at >= ${since}
       GROUP BY 1 ORDER BY 1`, p),
  ]);

  const n = (k: string) => counts.rows.find((r) => r.kind === k)?.n ?? 0;
  const c = conv.rows[0] ?? { conversations: 0, without_human: 0 };
  return {
    days,
    conversations: c.conversations,
    withoutHuman: c.without_human,
    resolutionRate: c.conversations ? c.without_human / c.conversations : 0,
    answers: n("answered"),
    handoffs: n("handoff"),
    resolved: n("resolved"),
    handoffReasons: reasons.rows,
    unanswered: unanswered.rows,
    topDocuments: docs.rows,
    tools: tools.rows,
    media: media.rows,
    daily: daily.rows,
  };
}

export const CATEGORY_LABELS: Record<string, string> = {
  sin_informacion: "No sabía la respuesta",
  pide_persona: "Pidió una persona",
  reclamo: "Reclamo",
  pago: "Pago",
  molesto: "Cliente molesto",
  otro: "Otro motivo",
};

export const pct = (x: number) => `${Math.round(x * 100)}%`;
