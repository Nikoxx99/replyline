// Per-tenant web panel: review learned FAQs, see metrics and run evals.
// Access: `replyline tenant panel <slug>` prints a private link; opening it sets a session cookie.
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { html, raw } from "hono/html";
import { createHash } from "node:crypto";
import { getTenant, checkPanelToken, type Tenant } from "../core/tenants.js";
import { listFaqs, approveFaq, rejectFaq } from "../core/learning.js";
import { getMetrics, CATEGORY_LABELS, pct } from "../core/metrics.js";
import { addDocument } from "../core/knowledge.js";
import { listCases, listRuns, runEvals } from "../core/evals.js";
import { page, icon, fmtDate } from "./layout.js";

type Env = { Variables: { tenant: Tenant; csrf: string } };

const COOKIE = "rl_panel";
const csrfFor = (token: string) => createHash("sha256").update(`${token}:csrf`).digest("hex").slice(0, 32);
const num = (n: number) => n.toLocaleString("en");

const FLASH: Record<string, { text: string; bad?: boolean }> = {
  approved: { text: "Done: the approved FAQs are now in the knowledge base." },
  rejected: { text: "FAQs rejected." },
  none: { text: "You did not select any FAQ.", bad: true },
  added: { text: "Answer added to the knowledge base. The agent uses it from now on." },
  empty: { text: "Write the answer before saving it.", bad: true },
  ran: { text: "Evals finished." },
  "no-evals": { text: "This tenant has no evals yet. Add them with: replyline eval add \"<question>\"", bad: true },
  error: { text: "The action could not be completed. Check the server log.", bad: true },
};

const isHttps = (c: Context) => c.req.header("x-forwarded-proto") === "https" || new URL(c.req.url).protocol === "https:";

export function createPanel() {
  const panel = new Hono<Env>();

  // Entry through the private link: stores the session and drops the token from the URL.
  panel.get("/:slug", async (c) => {
    const slug = c.req.param("slug");
    const tenant = await getTenant(slug).catch(() => null);
    const token = c.req.query("token");
    if (!tenant || !checkPanelToken(tenant, token)) {
      return c.html(html`<!doctype html><meta charset="utf-8"><title>Invalid link</title>
<p style="font-family:system-ui;padding:32px">This link is not valid or was replaced. Get a new one with <code>replyline tenant panel ${slug}</code>.</p>`, 401);
    }
    setCookie(c, COOKIE, token!, {
      path: `/panel/${encodeURIComponent(slug)}`, httpOnly: true, sameSite: "Strict", secure: isHttps(c), maxAge: 60 * 60 * 24 * 30,
    });
    return c.redirect(`/panel/${encodeURIComponent(slug)}/faqs`);
  });

  panel.use("/:slug/*", async (c, next) => {
    const tenant = await getTenant(c.req.param("slug")!).catch(() => null);
    const token = getCookie(c, COOKIE);
    if (!tenant || !checkPanelToken(tenant, token)) {
      return c.html(html`<!doctype html><meta charset="utf-8"><title>Session expired</title>
<p style="font-family:system-ui;padding:32px">Your session is not valid. Open the panel link again or get a new one with <code>replyline tenant panel</code>.</p>`, 401);
    }
    c.set("tenant", tenant);
    c.set("csrf", csrfFor(token!));
    if (c.req.method === "POST") {
      const origin = c.req.header("origin");
      if (origin && new URL(origin).host !== c.req.header("host")) return c.text("Origin not allowed", 403);
      const body = await c.req.parseBody({ all: true });
      if (body.csrf !== c.get("csrf")) return c.text("This form expired: reload the page.", 403);
    }
    await next();
  });

  const base = (t: Tenant) => `/panel/${encodeURIComponent(t.slug)}`;
  const csrfField = (c: Context<Env>) => html`<input type="hidden" name="csrf" value="${c.get("csrf")}">`;
  const flash = (c: Context<Env>) => FLASH[c.req.query("ok") ?? ""];

  // ---------- FAQs ----------
  panel.get("/:slug/faqs", async (c) => {
    const t = c.get("tenant");
    const status = ["pending", "approved", "rejected"].includes(c.req.query("status") ?? "") ? c.req.query("status")! : "pending";
    const faqs = await listFaqs(t.id, status);
    const pending = status === "pending";
    const filter = html`<form method="get"><select name="status" aria-label="Status" onchange="this.form.submit()">
      ${[["pending", "To review"], ["approved", "Approved"], ["rejected", "Rejected"]].map(([v, l]) =>
        html`<option value="${v}" ${v === status ? raw("selected") : ""}>${l}</option>`)}
      </select><noscript><button class="btn">Show</button></noscript></form>`;

    const rows = faqs.map((f) => html`<tr>
      ${pending ? html`<td class="sel"><label class="selbox"><input type="checkbox" name="sel" value="${f.id}" aria-label="Select"><span class="m-only">Select</span></label></td>` : ""}
      <td data-label="Question">${pending ? html`<input type="text" name="q_${f.id}" value="${f.question}" aria-label="Question">` : f.question}</td>
      <td data-label="Answer">${pending ? html`<textarea name="a_${f.id}" rows="2" aria-label="Answer">${f.answer}</textarea>` : f.answer}</td>
      <td data-label="Source" class="faint">Conversation ${f.conversation_id ?? "—"}<br>${fmtDate(f.created_at)}</td>
      <td class="end">${pending
        ? html`<button class="btn" name="action" value="approve:${f.id}">${icon("check")}Approve</button>
               <button class="btn danger" name="action" value="reject:${f.id}" aria-label="Reject">${icon("x")}</button>`
        : html`<span class="badge ${f.status === "approved" ? "ok" : "bad"}">${icon(f.status === "approved" ? "check" : "x", 12)}${f.status === "approved" ? "Approved" : "Rejected"}</span>`}</td>
    </tr>`);

    const body = html`
      <div class="bar"><h1>Learned FAQs</h1><span class="faint">${faqs.length}</span><div class="grow"></div>${filter}</div>
      ${faqs.length === 0
        ? html`<div class="empty">${pending ? "No FAQs to review. They show up when a conversation is resolved in Chatwoot." : "Nothing here yet."}</div>`
        : html`<form method="post" action="${base(t)}/faqs">${csrfField(c)}
          <table class="cards"><thead><tr>${pending ? html`<th class="sel"><input type="checkbox" aria-label="Select all" onclick="for(const b of this.form.querySelectorAll('[name=sel]'))b.checked=this.checked"></th>` : ""}
          <th class="col-q">Question</th><th class="col-a">Answer</th><th>Source</th><th class="end">${pending ? "Action" : "Status"}</th></tr></thead>
          <tbody>${rows}</tbody></table>
          ${pending ? html`<div class="sticky"><div class="row">
            <span class="muted grow">Review and fix before approving: approved FAQs go into the knowledge base.</span>
            <button class="btn primary" name="action" value="approve-selected">${icon("check")}Approve selected</button>
            <button class="btn danger" name="action" value="reject-selected">${icon("x")}Reject selected</button></div></div>` : ""}
        </form>`}`;
    return c.html(page({ title: "FAQs", tenantName: t.name, slug: t.slug, tab: "faqs", body, flash: flash(c) }));
  });

  panel.post("/:slug/faqs", async (c) => {
    const t = c.get("tenant");
    const form = await c.req.parseBody({ all: true });
    const action = String(form.action ?? "");
    const [verb, one] = action.split(":");
    const selected = one ? [one] : ([] as string[]).concat((form.sel as string[] | string | undefined) ?? []);
    if (!selected.length) return c.redirect(`${base(t)}/faqs?ok=none`);
    try {
      for (const id of selected) {
        if (verb.startsWith("approve")) {
          await approveFaq(t.id, id, { question: String(form[`q_${id}`] ?? "").trim() || undefined, answer: String(form[`a_${id}`] ?? "").trim() || undefined, reviewer: "panel" });
        } else {
          await rejectFaq(t.id, id, "panel");
        }
      }
    } catch (e) {
      console.error(`[${t.slug}] panel`, e);
      return c.redirect(`${base(t)}/faqs?ok=error`);
    }
    return c.redirect(`${base(t)}/faqs?ok=${verb.startsWith("approve") ? "approved" : "rejected"}`);
  });

  // ---------- Metrics ----------
  panel.get("/:slug/metrics", async (c) => {
    const t = c.get("tenant");
    const days = [7, 30, 90].includes(Number(c.req.query("days"))) ? Number(c.req.query("days")) : 30;
    const m = await getMetrics(t.id, days);
    const maxReason = Math.max(1, ...m.handoffReasons.map((r) => r.count));
    const period = html`<form method="get"><select name="days" aria-label="Period" onchange="this.form.submit()">
      ${[7, 30, 90].map((d) => html`<option value="${d}" ${d === days ? raw("selected") : ""}>Last ${d} days</option>`)}
      </select><noscript><button class="btn">Show</button></noscript></form>`;

    const body = html`
      <div class="bar"><h1>Metrics</h1><div class="grow"></div>${period}</div>
      <div class="kpis">
        <div class="kpi"><span class="muted">Conversations</span><b>${num(m.conversations)}</b></div>
        <div class="kpi"><span class="muted">Resolved without a human</span><b>${pct(m.resolutionRate)}</b><span class="faint">${m.withoutHuman} of ${m.conversations}</span></div>
        <div class="kpi"><span class="muted">Bot answers</span><b>${num(m.answers)}</b></div>
        <div class="kpi"><span class="muted">Handed to a human</span><b>${num(m.handoffs)}</b></div>
      </div>
      <div class="cols">
        <div class="section"><h2>Handoff reasons</h2>
          ${m.handoffReasons.length === 0 ? html`<p class="muted">No handoffs in this period.</p>` : m.handoffReasons.map((r) => html`
            <div class="meter"><span>${CATEGORY_LABELS[r.category] ?? r.category}</span>
            <div class="track"><div class="fill" style="width:${Math.round((r.count / maxReason) * 100)}%"></div></div>
            <span class="num" style="text-align:right">${r.count}</span></div>`)}
        </div>
        <div class="section"><h2>Most used documents</h2>
          ${m.topDocuments.length === 0 ? html`<p class="muted">No answers with sources yet.</p>` : html`
          <table><thead><tr><th>Document</th><th class="num">Uses</th></tr></thead>
          <tbody>${m.topDocuments.map((d) => html`<tr><td>${d.title}</td><td class="num">${d.count}</td></tr>`)}</tbody></table>`}
        </div>
      </div>
      <div class="section"><h2>Unanswered questions</h2>
        <p class="muted" style="margin-top:0">What customers asked that the knowledge base did not cover. Answer them here and the agent uses the answer right away.</p>
        ${m.unanswered.length === 0 ? html`<div class="empty">None in this period.</div>` : html`
        <table class="cards"><thead><tr><th>Question</th><th class="num">Times</th><th>Last asked</th><th class="end">Action</th></tr></thead><tbody>
        ${m.unanswered.map((u) => html`<tr><td data-label="Question">${u.question}</td><td class="num" data-label="Times">${u.count}</td>
          <td data-label="Last asked" class="faint">${fmtDate(u.last)}</td>
          <td class="end"><details><summary>${icon("plus")} Answer</summary>
            <form method="post" action="${base(t)}/knowledge" class="stack" style="min-width:280px;text-align:left">${csrfField(c)}
              <input type="hidden" name="question" value="${u.question}">
              <textarea name="answer" rows="3" placeholder="The answer the agent should give" required></textarea>
              <button class="btn primary">${icon("check")}Save</button></form></details></td></tr>`)}
        </tbody></table>`}
      </div>
      ${m.tools.length || m.media.length ? html`<div class="cols">
        <div class="section"><h2>Tools used</h2>${m.tools.length === 0 ? html`<p class="muted">None.</p>` : html`
          <table><thead><tr><th>Tool</th><th class="num">Calls</th></tr></thead><tbody>
          ${m.tools.map((x) => html`<tr><td>${x.name}</td><td class="num">${x.count}</td></tr>`)}</tbody></table>`}</div>
        <div class="section"><h2>Images and voice notes</h2>${m.media.length === 0 ? html`<p class="muted">None.</p>` : html`
          <table><thead><tr><th>Type</th><th class="num">Read</th><th class="num">Failed</th></tr></thead><tbody>
          ${m.media.map((x) => html`<tr><td>${{ audio: "Voice notes", image: "Images", other: "Other attachments" }[x.kind] ?? x.kind}</td><td class="num">${x.ok}</td><td class="num">${x.failed}</td></tr>`)}</tbody></table>`}</div>
      </div>` : ""}`;
    return c.html(page({ title: "Metrics", tenantName: t.name, slug: t.slug, tab: "metrics", body, flash: flash(c) }));
  });

  panel.post("/:slug/knowledge", async (c) => {
    const t = c.get("tenant");
    const form = await c.req.parseBody();
    const question = String(form.question ?? "").trim();
    const answer = String(form.answer ?? "").trim();
    if (!question || !answer) return c.redirect(`${base(t)}/metrics?ok=empty`);
    await addDocument(t.id, {
      title: question, content: `Question: ${question}\nAnswer: ${answer}`, source: "manual", sourceRef: "panel", tags: ["unanswered"],
    });
    return c.redirect(`${base(t)}/metrics?ok=added`);
  });

  // ---------- Evals ----------
  panel.get("/:slug/evals", async (c) => {
    const t = c.get("tenant");
    const [cases, runs] = await Promise.all([listCases(t.id), listRuns(t.id, 1)]);
    const run = runs[0];
    const body = html`
      <div class="bar"><h1>Evals</h1>
        ${run ? html`<span class="badge ${run.passed === run.total ? "ok" : "bad"}">${run.passed} of ${run.total} pass</span>
          <span class="faint">${fmtDate(run.created_at)} · ${run.model}</span>` : ""}
        <div class="grow"></div>
        <form method="post" action="${base(t)}/evals">${csrfField(c)}
          <button class="btn primary" ${cases.length ? "" : raw("disabled")}>${icon("play")}Run ${cases.length} ${cases.length === 1 ? "eval" : "evals"}</button></form>
      </div>
      ${!run ? html`<div class="empty">${cases.length
        ? "They have not run yet. Run them to see how the agent answers."
        : html`No evals yet. Add them from the terminal with <code>replyline eval add "Do you ship?" --must-include shipping</code>.`}</div>`
      : html`<table class="cards"><thead><tr><th>Result</th><th>Question</th><th>Agent answer</th><th>What failed</th></tr></thead><tbody>
        ${run.results.map((r) => html`<tr>
          <td data-label="Result"><span class="badge ${r.passed ? "ok" : "bad"}">${icon(r.passed ? "check" : "x", 12)}${r.passed ? "Pass" : "Fail"}</span></td>
          <td data-label="Question">${r.question}</td>
          <td data-label="Answer"><div class="reply">${r.kind === "handoff" ? html`<span class="badge warn">Handed to a human</span> ${r.reason ?? ""}` : r.reply}</div>
            ${r.sources.length ? html`<div class="faint">Sources: ${r.sources.join(" · ")}</div>` : ""}</td>
          <td data-label="What failed">${r.failures.length ? r.failures.join("; ") : html`<span class="faint">—</span>`}</td></tr>`)}
      </tbody></table>`}`;
    return c.html(page({ title: "Evals", tenantName: t.name, slug: t.slug, tab: "evals", body, flash: flash(c) }));
  });

  panel.post("/:slug/evals", async (c) => {
    const t = c.get("tenant");
    if (!(await listCases(t.id)).length) return c.redirect(`${base(t)}/evals?ok=no-evals`);
    try {
      await runEvals(t);
    } catch (e) {
      console.error(`[${t.slug}] panel`, e);
      return c.redirect(`${base(t)}/evals?ok=error`);
    }
    return c.redirect(`${base(t)}/evals?ok=ran`);
  });

  return panel;
}
