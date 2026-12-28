import { html, htmlRes, redirect, type HtmlSafe, type HttpReq } from "../channels/http.js";
import { query, withTx } from "../core/db.js";
import { CATEGORY_LABELS } from "../core/metrics.js";
import { conversationLabel, redact } from "../core/redact.js";
import type { Tenant } from "../core/tenants.js";
import { fmtDate, icon, page } from "./layout.js";

type Entry = {
  external_id: string | null;
  conversation_id: number; created_at: Date; category: string | null; state: string;
  question: string | null; goal: string | null; status: string | null; revision: string | null;
};

function chatwootOrigin(t: Tenant) {
  if (!t.chatwoot_url || !t.chatwoot_account_id) return;
  const url = URL.parse(t.chatwoot_url);
  if (url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
    return `${url.origin}/app/accounts/${t.chatwoot_account_id}/conversations/`;
}

// Change ownership only for the exact HTTP conversation shown. Chatwoot owns
// its own assignments. A new inbound message invalidates a stale form.
async function changeOwner(tenantId: string, form: URLSearchParams) {
  const id = Number(form.get("conversation")), owner = form.get("owner");
  if (!Number.isInteger(id) || id >= 0 || id < -2147483648 || (owner !== "human" && owner !== "bot")) return false;
  return withTx(async c => {
    const result = await c.query(
      `UPDATE channel_conversations SET status=$3, updated_at=clock_timestamp()
       WHERE tenant_id=$1 AND conversation_id=$2 AND channel='api' AND status=$4
         AND extract(epoch FROM updated_at)::text=$5`,
      [tenantId, id, owner, owner === "bot" ? "human" : "bot", form.get("revision")]);
    if (!result.rowCount) return false;
    if (owner === "human") await c.query(
      "UPDATE messages SET handled=true WHERE tenant_id=$1 AND conversation_id=$2 AND NOT handled", [tenantId,id]);
    return true;
  });
}

export async function inboxPanel(t: Tenant, req: HttpReq, csrf: HtmlSafe, form?: URLSearchParams) {
  const base = `/panel/${encodeURIComponent(t.slug)}`;
  const human = req.query.get("view") === "handoffs";
  const n = Math.max(1, Math.min(5000, parseInt(req.query.get("page") ?? "", 10) || 1));
  const url = (i: number, filter = human) => `${base}/inbox?view=${filter ? "handoffs" : "all"}&page=${i}`;
  if (form && await changeOwner(t.id, form)) {
    return redirect(url(n) + "&saved=" + form.get("owner"));
  }
  const offset = (n - 1) * 25;
  const reviewReplies = t.settings.review_replies === true;
  const enrichTail = `, latest_outcome AS (
       SELECT DISTINCT ON (r.conversation_id) r.conversation_id, g.name AS goal, a.status
       FROM recent r
       JOIN outcomes a ON a.tenant_id=$1 AND a.conversation_id=r.conversation_id
       JOIN outcome_goals g ON g.tenant_id=a.tenant_id AND g.goal=a.goal
       ORDER BY r.conversation_id, a.updated_at DESC, a.goal
     )
     SELECT r.*, CASE WHEN $3::boolean THEN e.detail->>'question' END AS question,
       e.detail->>'category' AS category, o.goal, o.status
     FROM recent r
     JOIN agent_events e ON e.tenant_id=$1 AND e.id=r.id
     LEFT JOIN latest_outcome o ON o.conversation_id=r.conversation_id
     ORDER BY r.created_at DESC, r.id DESC`;

  // Walk newest-first via agent_events_tenant_idx for normal pages, narrow handoff candidates via
  // agent_events_tenant_kind_created_idx, and fall back to DISTINCT ON for deep pagination.
  const inboxSql = human
    ? `WITH candidates AS MATERIALIZED (
         SELECT DISTINCT conversation_id FROM (
           SELECT conversation_id FROM agent_events
           WHERE tenant_id=$1 AND kind='handoff' AND created_at >= now()-interval '30 days'
             AND conversation_id IS NOT NULL
           UNION ALL
           SELECT conversation_id FROM channel_conversations
           WHERE tenant_id=$1 AND channel='api' AND status='human'
         ) u
       ), latest AS (
         SELECT DISTINCT ON (e.conversation_id) e.conversation_id, e.id, e.created_at, e.kind
         FROM agent_events e
         WHERE e.tenant_id=$1 AND e.created_at >= now()-interval '30 days'
           AND e.kind IN ('answered','handoff','resolved')
           AND e.conversation_id = ANY(ARRAY(SELECT conversation_id FROM candidates))
         ORDER BY e.conversation_id, e.created_at DESC, e.id DESC
       ), recent AS MATERIALIZED (
         SELECT l.*, c.external_id, coalesce(c.status, l.kind) AS state,
           extract(epoch FROM c.updated_at)::text AS revision
         FROM latest l
         LEFT JOIN channel_conversations c
           ON c.tenant_id=$1 AND c.channel='api' AND c.conversation_id=l.conversation_id
         WHERE coalesce(c.status, l.kind) IN ('handoff','human')
         ORDER BY l.created_at DESC, l.id DESC LIMIT 26 OFFSET $2
       )${enrichTail}`
    : offset <= 250
      ? `WITH RECURSIVE walk AS (
           (SELECT conversation_id, id, created_at, kind, ARRAY[conversation_id] AS seen, 1 AS n
            FROM agent_events
            WHERE tenant_id=$1 AND created_at >= now()-interval '30 days'
              AND conversation_id IS NOT NULL AND kind IN ('answered','handoff','resolved')
            ORDER BY created_at DESC, id DESC LIMIT 1)
           UNION ALL
           SELECT nxt.conversation_id, nxt.id, nxt.created_at, nxt.kind,
             w.seen || nxt.conversation_id, w.n + 1
           FROM walk w
           CROSS JOIN LATERAL (
             SELECT e.conversation_id, e.id, e.created_at, e.kind
             FROM agent_events e
             WHERE e.tenant_id=$1 AND e.created_at >= now()-interval '30 days'
               AND e.created_at <= w.created_at
               AND (e.created_at < w.created_at OR e.id < w.id)
               AND e.conversation_id IS NOT NULL AND e.kind IN ('answered','handoff','resolved')
               AND NOT (e.conversation_id = ANY(w.seen))
             ORDER BY e.created_at DESC, e.id DESC LIMIT 1
           ) nxt
           WHERE w.n < $2 + 26
         ), recent AS MATERIALIZED (
           SELECT w.conversation_id, w.id, w.created_at, w.kind, c.external_id,
             coalesce(c.status, w.kind) AS state, extract(epoch FROM c.updated_at)::text AS revision
           FROM walk w
           LEFT JOIN channel_conversations c
             ON c.tenant_id=$1 AND c.channel='api' AND c.conversation_id=w.conversation_id
           WHERE w.n > $2
           ORDER BY w.n LIMIT 26
         )${enrichTail}`
      : `WITH latest AS (
           SELECT DISTINCT ON (conversation_id) conversation_id, id, created_at, kind
           FROM agent_events WHERE tenant_id=$1 AND created_at >= now()-interval '30 days'
             AND conversation_id IS NOT NULL AND kind IN ('answered','handoff','resolved')
           ORDER BY conversation_id, created_at DESC, id DESC
         ), recent AS MATERIALIZED (
           SELECT l.*, c.external_id, coalesce(c.status, l.kind) AS state,
             extract(epoch FROM c.updated_at)::text AS revision
           FROM latest l
           LEFT JOIN channel_conversations c
             ON c.tenant_id=$1 AND c.channel='api' AND c.conversation_id=l.conversation_id
           ORDER BY l.created_at DESC, l.id DESC LIMIT 26 OFFSET $2
         )${enrichTail}`;

  const { rows } = await query<Entry>(inboxSql, [t.id, offset, reviewReplies]);
  const cwBase = chatwootOrigin(t);
  const saved = req.query.get("saved");
  const flash = form ? { text: "This conversation changed. Review the updated inbox before trying again.", bad: true }
    : saved === "human" ? { text: "The bot is paused. Reply in your connected app." }
    : saved === "bot" ? { text: "The bot will answer the next message." } : undefined;
  const body = html`<div class="bar"><h1>Inbox</h1><span class="muted grow">Last 30 days</span>
    <div class="example-tabs"><a href="${url(1,false)}" class="${!human ? "active" : ""}">All conversations</a>
      <a href="${url(1,true)}" class="${human ? "active" : ""}">With a person</a></div></div>
    ${rows.length ? html`<table class="cards inbox"><thead><tr><th>Conversation</th><th>Last activity</th><th>Latest outcome</th><th class="end">Actions</th></tr></thead>
    <tbody>${rows.slice(0,25).map(r => {
      const id = r.conversation_id, link = cwBase && id > 0 ? cwBase + id : undefined;
      const person = ["human","handoff"].includes(r.state);
      const reason = person && r.category && Object.hasOwn(CATEGORY_LABELS,r.category) && CATEGORY_LABELS[r.category];
      return html`<tr><td><strong>${id > 0 ? "Chatwoot #" + id : html`HTTP <bdi>${conversationLabel(r.external_id,id)}</bdi>`}</strong>
        <span class="faint">${fmtDate(r.created_at)}</span>
        ${r.question && html`<div dir="auto" class="excerpt">${redact(r.question).slice(0,180)}</div>`}</td>
        <td data-label="Last activity">${person ? html`${icon("team")} With a person` : r.state === "resolved" ? "Resolved" : "Bot"}
          ${reason && html`<div class="muted">${reason}</div>`}</td>
        <td data-label="Latest outcome">${r.goal ? html`${r.goal}<div class="muted">${r.status}</div>` : "Unrecorded"}</td>
        <td class="end"><div class="ops">
          ${link && html`<a class="btn" href="${link}" rel="noreferrer">${icon("chat")}Open in Chatwoot</a>`}
          ${r.revision && r.state !== "resolved" && html`<form method="post" action="${url(n)}">${csrf}
            <input type="hidden" name="conversation" value="${id}"><input type="hidden" name="revision" value="${r.revision}">
            <button class="btn" name="owner" value="${person ? "bot" : "human"}">${person ? icon("play") : icon("team")}${person ? "Resume bot" : "Take over"}</button>
          </form>`}
          <a class="btn" href="${base}/outcomes?conversation=${id}">${icon("target")}Record outcome</a>
        </div></td></tr>`;
    })}</tbody></table>` : html`<div class="empty">${human ? "No recent conversations with a person." : "Conversations appear here after the bot answers or hands off."}</div>`}
    <div class="bar pages">${n>1 && html`<a class="btn" href="${url(n-1)}">Previous</a>`}${rows.length>25 && html`<a class="btn" href="${url(n+1)}">Next</a>`}</div>`;
  return htmlRes(page({ title:"Inbox", slug:t.slug, tenantName:t.name, tab:"inbox", body, flash,
    css: `.inbox .ops{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}.inbox .excerpt{overflow-wrap:anywhere;max-width:55ch}
          .inbox td{white-space:normal;overflow-wrap:anywhere}.pages{margin-top:16px}@media(max-width:640px){.inbox .ops{justify-content:flex-start}}` }),
    form ? 409 : 200, { "cache-control": "private, no-store" });
}
