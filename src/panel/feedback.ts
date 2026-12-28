import { html, htmlRes, redirect, type HtmlSafe, type HttpReq } from "../channels/http.js";
import { feedbackPage, feedbackResults, hasDrafts, rateReply, type FeedbackSource, type FeedbackView, type Line } from "../core/feedback.js";
import { ExampleError } from "../core/examples.js";
import { toInput } from "../core/rubric.js";
import type { Tenant } from "../core/tenants.js";
import { fmtDate, icon, page } from "./layout.js";
import { keyboardHint, modelName, readReview, scoringCss, scoringForm } from "./scoring.js";

const speakers = { customer: "Customer", bot: "Bot", human: "Team" };
const said = (l: Line) => html`<div dir="auto"><b>${speakers[l.role]}</b><span>${l.text}</span></div>`;
const verdicts = { good: "Good", mixed: "Mixed", bad: "Bad", corrected: "Rewrite" };
/** The last lines are in view; the earlier ones are one click away. */
const thread = (lines: Line[]) => lines.length > 0 && html`<div class="thread">
  ${lines.length > 4 && html`<details><summary>Show ${lines.length - 4} earlier</summary>${lines.slice(0, -4).map(said)}</details>`}
  ${lines.slice(-4).map(said)}</div>`;

async function results(t: Tenant, source: FeedbackSource) {
  const r = await feedbackResults(t.id, source), score = (n: number | null) => n === null ? "–" : n.toFixed(1);
  if (!r.scored) return html`<div class="empty">Results appear after the first scored review.</div>`;
  const most = Math.max(1, ...r.issues.map(i => i.count));
  return html`<div class="kpis">
      <div class="kpi"><b>${r.scored}</b>Scored</div><div class="kpi"><b>${r.pairs}</b>Preference pairs</div>
      ${source === "drafts" && html`<div class="kpi"><b>${r.reviewed - r.evaluation}</b>For training</div><div class="kpi"><b>${r.evaluation}</b>Held out for evaluation</div>`}</div>
    <div class="cols"><div><h2>Average score</h2><table class="results"><thead><tr><th></th>${r.labels.map(l => html`<th title="${l}">${modelName(l)}</th>`)}</tr></thead>
      <tbody>${r.scores.map(s => html`<tr><td>${s.name}</td>${s.means.map(m => html`<td>${score(m)}</td>`)}</tr>`)}</tbody></table></div>
    <div><h2>What goes wrong</h2>${r.issues.length ? r.issues.map(i => html`<div class="meter"><span>${i.name}</span>
      <div class="track"><div class="fill" style="width:${Math.round(i.count / most * 100)}%"></div></div><span>${i.count}</span></div>`)
      : html`<p class="muted">No problems marked.</p>`}</div></div>`;
}

export async function feedbackPanel(t: Tenant, req: HttpReq, csrf: HtmlSafe, form?: URLSearchParams) {
  const path = `/panel/${encodeURIComponent(t.slug)}/feedback`;
  const enabled = t.settings.review_replies === true;
  const drafts = enabled && (t.settings.observe === true || await hasDrafts(t.id));
  const asked = req.query.get("source");
  const source: FeedbackSource = asked === "comparisons" || asked === "bot" || (asked === "drafts" && drafts) ? asked
    : t.settings.observe === true && drafts ? "drafts" : enabled ? "bot" : "comparisons";
  const section = req.query.get("view") ?? "";
  const view: FeedbackView = section === "reviewed" || section === "unscored" ? section : "pending";
  const showResults = section === "results", pending = view === "pending";
  const index = Math.min(10000000, Math.max(1, Math.floor(Number(req.query.get("page"))) || 1));
  const url = (n: number, to: string = view) => `${path}?source=${source}&view=${to}&page=${n}`;
  let flash = req.query.get("saved") === "1" ? { text: "Feedback saved.", bad: false } : undefined;
  const disabled = source === "bot" && !enabled;
  const { item, position, size, total, reviewed, unscored } = disabled
    ? { item: undefined, position: 1, size: 0, total: 0, reviewed: 0, unscored: 0 }
    : await feedbackPage(t.id, source, view, index);
  const input = form && readReview(form, form.has("score1") || form.has("preference") || form.get("size") === "2" ? 2 : 1);
  if (form && input) {
    try {
      if (disabled) throw new ExampleError("Bot reply review is off.");
      if (form.get("source") !== source) throw new ExampleError("Reload this review.");
      await rateReply(t.id, source, form.get("id") ?? "", Number(form.get("revision") ?? -1), input);
      return redirect(url(index) + "&saved=1");
    } catch (err) {
      if (!(err instanceof ExampleError)) throw err;
      flash = { text: err.message, bad: true };
    }
  }
  const retry = item && form?.get("id") === item.id && form.get("revision") === String(item.revision);
  const old = item?.ratings && !item.ratings[0].score;
  const tab = (to: string, label: string, count?: number) => html`<a href="${url(1, to)}" class="${(showResults ? "results" : view) === to ? "active" : ""}">${label}${count !== undefined && html` <b>${count}</b>`}</a>`;
  const link = (to: FeedbackSource, label: string) => html`<a href="${path}?source=${to}" ${source === to && html`aria-current="page"`}>${label}</a>`;
  const empty = !pending ? "No feedback saved yet." : total ? html`All caught up. <a href="${url(1, "reviewed")}">See reviewed replies</a>`
    : source === "comparisons" ? "No comparisons yet. Import two replies to the same question with replyline feedback import."
    : source === "drafts" ? "Drafts appear here when a customer writes." : "Bot replies will appear here after the first conversation.";
  const body = html`<div class="feedback">
    <div class="bar"><h1 class="grow">Feedback</h1>
      <a class="btn" href="${path}/rounds">${icon("team")} Review rounds</a>
      <div class="feedback-source">${drafts && link("drafts", "Drafts")}${link("bot", "Bot replies")}${link("comparisons", "Comparisons")}</div>
    </div>
    <div class="bar">
      <div class="example-tabs">${tab("pending", "To review", total - reviewed)}${tab("reviewed", "Reviewed", reviewed)}
        ${unscored > 0 && tab("unscored", "Without scores", unscored)}${reviewed > 0 && tab("results", "Results")}</div>
      <div class="grow"></div>
      ${total > 0 && html`<div class="feedback-progress"><progress value="${reviewed}" max="${total}" aria-label="Reviewed"></progress>${reviewed} of ${total} reviewed</div>`}
    </div>
    ${disabled ? html`<div class="empty">Bot reply review is off. A workspace owner can enable it with <code>replyline tenant edit ${t.slug} --review-replies on</code>.</div>`
    : showResults ? await results(t, source)
    : !item ? html`<div class="empty">${empty}</div>`
    : html`<form method="post" action="${url(position)}">
        ${csrf}<input type="hidden" name="id" value="${item.id}"><input type="hidden" name="source" value="${source}">
        <input type="hidden" name="revision" value="${item.revision}"><input type="hidden" name="size" value="${item.candidates.length}">
        ${thread(item.context)}
        <div class="feedback-prompt">
          <div class="example-row muted">${source === "comparisons" ? "Test question" : item.previous ? "Previous customer message" : "Customer message"}
            <span>${fmtDate(item.created_at)}</span></div>
          <div class="feedback-text" dir="auto">${item.question || "No customer message available."}</div>
        </div>
        ${item.shortened && html`<p class="muted">Long messages are shortened to 2,000 characters. This review cannot produce preference pairs.</p>`}
        ${old && html`<p class="muted">Earlier review: ${item.ratings!.map(r => verdicts[r.rating]).join(" and ")}</p>`}
        ${scoringForm(item.candidates, retry ? input! : toInput(item.ratings, item.assessment, item.candidates.length), { reveal: !pending, staff: item.staff })}
        <div class="sticky feedback-actions">
          <div class="feedback-pager">
            ${position > 1 && html`<a class="btn" href="${url(position-1)}">Previous</a>`}
            <span class="muted">${position} / ${size}</span>
            ${position < size && html`<a class="btn" href="${url(position+1)}">${pending ? "Skip" : "Next"}</a>`}
          </div>
          ${keyboardHint}
          <button class="btn primary">${icon("check")}${view === "reviewed" ? "Update feedback" : size > 1 ? "Save and continue" : "Save feedback"}</button>
        </div>
        <p class="muted feedback-note">Feedback stays private. Saving won’t send a message or train the bot.</p>
      </form>`}
  </div>`;
  return htmlRes(page({ title: "Feedback", tenantName: t.name, slug: t.slug, tab: "feedback", body, flash, css: scoringCss }),
    form ? 422 : 200, { "cache-control": "private, no-store" });
}
