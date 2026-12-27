import { html, htmlRes, redirect, type HtmlSafe, type HttpReq } from "../channels/http.js";
import { ExampleError, exampleStates, listExamples, queueExamples, recentPairs, reviewExample } from "../core/examples.js";
import type { Tenant } from "../core/tenants.js";
import { page, fmtDate, icon } from "./layout.js";

const names = { pending: "To review", training: "Training", evaluation: "Evaluation", rejected: "Rejected" };
const sources = { manual: "Manual", import: "Import", chatwoot: "Chatwoot", conversation: "Conversation" };
const notices = new Map([
  ["training", "Approved for training."], ["evaluation", "Reserved for evaluation."],
  ["rejected", "Example rejected. Its text has been removed from the queue."],
  ["added", "Example added for review."], ["duplicate", "This example has already been collected."],
]);

const fields = (question = "", answer = "") => html`<div class="example-fields">
  <label>Customer message<textarea name="question" rows="3" required maxlength="2000" dir="auto">${question}</textarea></label>
  <label>Ideal reply<textarea name="answer" rows="3" required maxlength="2000" dir="auto">${answer}</textarea></label>
</div>`;

export async function examplesPanel(t: Tenant, req: HttpReq, csrf: HtmlSafe, form?: URLSearchParams) {
  const path = `/panel/${encodeURIComponent(t.slug)}/examples`;
  const status = exampleStates.find(s => s === req.query.get("status")) ?? "pending";
  const search = (req.query.get("q") ?? "").trim().slice(0,100);
  const n = Math.min(1000000, Math.max(1, Math.floor(Number(req.query.get("page"))) || 1));
  const url = (p: number) => path + "?" + new URLSearchParams({ status, q: search, page: String(p) });
  const notice = req.query.get("ok") ?? "";
  const text = notices.get(notice) ?? (/^collected-\d{1,4}$/.test(notice) ? `New examples queued for review: ${notice.slice(10)}.` : "");
  let flash = text ? { text, bad: false } : undefined;
  if (form) {
    const action = form.get("action") ?? "";
    const question = form.get("question") ?? "", answer = form.get("answer") ?? "";
    try {
      if (action === "collect") {
        const r = await queueExamples(t.id, "conversation", await recentPairs(t.id));
        return redirect(path + "?ok=collected-" + r.queued);
      }
      if (action === "add") {
        const r = await queueExamples(t.id, "manual", [{ question, answer }]);
        return redirect(path + "?ok=" + (r.queued ? "added" : "duplicate"));
      }
      if (action !== "rejected" && !form.has("checked"))
        throw new ExampleError("Check permission, accuracy and privacy before approving.");
      await reviewExample(t.id, form.get("id") ?? "", action, { question, answer }, "panel");
      return redirect(url(n) + "&ok=" + action);
    } catch (err) {
      if (!(err instanceof ExampleError)) throw err;
      flash = { text: err.message, bad: true };
    }
  }

  const { counts, items, more } = await listExamples(t.id, status, search, (n-1)*20);
  const pending = status === "pending";
  const body = html`<div class="bar example-heading"><h1 class="grow">Examples</h1>
      <a class="btn" href="${path}?new=1#new">${icon("plus")}New example</a>
      <a class="btn primary" href="${path}?collect=1#collect">${icon("inbox")}Find examples</a></div>
    ${req.query.has("collect") ? html`<form id="collect" class="example" method="post">${csrf}
      <h2>Find replies from your team</h2>
      <p>Review pairs from the last 2,000 messages stored by Replyline. Only include conversations you have permission to use. Names and sensitive details may remain after masking.</p>
      <button class="btn primary" name="action" value="collect">Collect for review</button> <a class="btn" href="${path}">Cancel</a></form>` : ""}
    ${req.query.has("new") ? html`<form id="new" class="example" method="post">${csrf}
      <h2>New example</h2><p>Use a fictional or de-identified exchange. Leave out names and personal details.</p>
      ${fields(form?.get("question") ?? "", form?.get("answer") ?? "")}
      <button class="btn primary" name="action" value="add">${icon("plus")}Add to review</button> <a class="btn" href="${path}">Cancel</a></form>` : ""}
    <div class="bar"><div class="example-tabs">${exampleStates.map(s => html`<a href="${path}?status=${s}" class="${s === status ? "active" : ""}">${names[s]} <b>${counts[s] ?? 0}</b></a>`)}</div>
      <div class="grow"></div>${status !== "rejected" ? html`<form class="example-search" method="get">
        <input type="hidden" name="status" value="${status}"><input type="text" aria-label="Search examples" placeholder="Search messages and replies" maxlength="100" name="q" value="${search}">
        <button class="btn">Search</button>${search ? html`<a href="${path}?status=${status}">Clear</a>` : ""}</form>` : ""}</div>
    ${!items.length ? html`<div class="empty">${search ? "No matches. Try another phrase." : n > 1 ? "No more examples on this page." : pending ? "No examples to review. Find replies from your team or write a new example." : "No examples in this set yet."}</div>` : ""}
    ${items.map(x => {
      const retry = form?.get("id") === x.id;
      return html`<form class="example" method="post" action="${url(n)}">
        <div class="example-row muted">${sources[x.source]} · ${fmtDate(x.created_at)}
          ${x.split && pending ? html`<span>Conversation assigned to ${names[x.split]}</span>` : ""}
          ${!pending ? html`<span class="badge ${status === "rejected" ? "bad" : "ok"}">${icon(status === "rejected" ? "x" : "check",12)}${names[status]}</span>` : ""}</div>
        ${pending ? html`${csrf}<input type="hidden" name="id" value="${x.id}">
          ${fields(retry ? form?.get("question") ?? "" : x.question, retry ? form?.get("answer") ?? "" : x.answer)}
          <div class="example-row">
            <label><input type="checkbox" name="checked" required> I checked accuracy, consent and removal of personal details.</label>
            <button class="btn danger" name="action" value="rejected" formnovalidate>${icon("x")}Reject</button>
            ${x.split !== "training" ? html`<button class="btn" name="action" value="evaluation">${icon("flask")}Use for evaluation</button>` : ""}
            ${x.split !== "evaluation" ? html`<button class="btn primary" name="action" value="training">${icon("check")}Use for training</button>` : ""}
          </div>` : status === "rejected" ? "" : html`<div class="example-fields"><div dir="auto">${x.question}</div><div dir="auto">${x.answer}</div></div>`}
      </form>`;
    })}
    <div class="bar">${n > 1 ? html`<a class="btn" href="${url(n-1)}">Previous</a>` : ""}${more ? html`<a class="btn" href="${url(n+1)}">Next</a>` : ""}</div>`;
  return htmlRes(page({ title: "Examples", tenantName: t.name, slug: t.slug, tab: "examples", body, flash }),
    form ? 422 : 200, { "cache-control": "private, no-store" });
}
