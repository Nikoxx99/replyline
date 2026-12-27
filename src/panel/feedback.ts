import { html, htmlRes, redirect, type HtmlSafe, type HttpReq } from "../channels/http.js";
import { feedbackPage, rateReply, type Rating } from "../core/feedback.js";
import { ExampleError } from "../core/examples.js";
import type { Tenant } from "../core/tenants.js";
import { fmtDate, icon, page } from "./layout.js";

const options = [
  ["good", "Good", "up"], ["bad", "Bad", "down"], ["corrected", "Rewrite", "edit"],
] as const;

export function replyCards(candidates: {text:string;label?:string}[], ratings: Rating[] | null, reveal=false, optional=false) {
  const compare = candidates.length===2;
  return html`<div class="feedback-replies ${compare ? "paired" : ""}">
          ${candidates.map((answer,i) => {
            const label = compare ? `Reply ${i ? "B" : "A"}` : "Bot reply";
            const current = ratings?.[i];
            return html`<section class="example">
              <div class="example-row"><h2>${label}</h2>${compare && reveal && html`<span class="muted">${answer.label}</span>`}</div>
              <div class="feedback-text" dir="auto">${answer.text}</div>
              <fieldset aria-label="Rate ${label}">
                ${options.map(([value, title, ic]) => html`<label class="choice ${value}">
                  <input type="radio" name="rating${i}" value="${value}" ${!optional && html`required`} ${current?.rating === value && html`checked`}>
                  ${icon(ic)}${title}</label>`)}
                <label class="revision">Your suggested reply
                  <textarea name="correction${i}" dir="auto" rows="4" maxlength="2000" placeholder="Write what you would send, without personal details.">${current?.correction ?? ""}</textarea>
                </label>
              </fieldset>
            </section>`;
          })}
        </div>`;
}

export async function feedbackPanel(t: Tenant, req: HttpReq, csrf: HtmlSafe, form?: URLSearchParams) {
  const path = `/panel/${encodeURIComponent(t.slug)}/feedback`;
  const enabled = t.settings.review_replies === true;
  const compare = req.query.get("source") === "comparisons" || (!enabled && !req.query.has("source"));
  const source = compare ? "comparisons" : "bot";
  const rated = req.query.get("view") === "reviewed";
  const index = Math.min(10000000, Math.max(1, Math.floor(Number(req.query.get("page"))) || 1));
  const url = (n: number, history = rated) =>
    `${path}?source=${source}&view=${history ? "reviewed" : "pending"}&page=${n}`;
  let flash = req.query.get("saved") === "1" ? { text: "Feedback saved.", bad: false } : undefined;
  const input = (i: number) => ({
    rating: form?.get(`rating${i}`) as Rating["rating"],
    correction: form?.get(`correction${i}`) ?? "",
  });
  const disabled = !compare && !enabled;
  if (form) {
    try {
      if (disabled) throw new ExampleError("Bot reply review is off.");
      if (form.get("source") !== source) throw new ExampleError("Reload this review.");
      const ratings = compare ? [input(0), input(1)] : [input(0)];
      await rateReply(t.id, source, form.get("id") ?? "", Number(form.get("revision") ?? -1), ratings);
      return redirect(url(index) + "&saved=1");
    } catch (err) {
      if (!(err instanceof ExampleError)) throw err;
      flash = { text: err.message, bad: true };
    }
  }

  const { item, position, size, total, reviewed } = disabled
    ? { item: undefined, position: 1, size: 0, total: 0, reviewed: 0 }
    : await feedbackPage(t.id, source, rated, index);
  const retry = item && form?.get("id") === item.id && form.get("revision") === String(item.revision);
  const body = html`<div class="feedback">
    <div class="bar"><h1 class="grow">Feedback</h1>
      <a class="btn" href="${path}/rounds">${icon("team")} Review rounds</a>
      <div class="feedback-source">
        <a href="${path}?source=bot" ${!compare && html`aria-current="page"`}>Bot replies</a>
        <a href="${path}?source=comparisons" ${compare && html`aria-current="page"`}>Comparisons</a>
      </div>
    </div>
    <div class="bar">
      <div class="example-tabs">
        <a href="${url(1,false)}" class="${!rated ? "active" : ""}">To review <b>${total-reviewed}</b></a>
        <a href="${url(1,true)}" class="${rated ? "active" : ""}">Reviewed <b>${reviewed}</b></a>
      </div>
      <div class="grow"></div>
      ${total > 0 && html`<div class="feedback-progress"><progress value="${reviewed}" max="${total}" aria-label="Reviewed"></progress>${reviewed} of ${total} reviewed</div>`}
    </div>
    ${disabled ? html`<div class="empty">Bot reply review is off. A workspace owner can enable it with <code>replyline tenant edit ${t.slug} --review-replies on</code>.</div>` :
    !item ? html`<div class="empty">${rated ? "No feedback saved yet." : total ?
        html`All caught up. <a href="${url(1,true)}">See reviewed replies</a>` : compare ?
        "No comparisons yet. Import two replies to the same question with replyline feedback import." :
        "Bot replies will appear here after the first conversation."}</div>` :
      html`<form method="post" action="${url(position)}">
        ${csrf}<input type="hidden" name="id" value="${item.id}"><input type="hidden" name="source" value="${source}">
        <input type="hidden" name="revision" value="${item.revision}">
        <div class="feedback-prompt">
          <div class="example-row muted">${compare ? "Test question" : item.previous ? "Previous customer message" : "Customer message"}
            <span>${fmtDate(item.created_at)}</span></div>
          <div class="feedback-text" dir="auto">${item.question || "No customer message available."}</div>
        </div>
        ${item.shortened && html`<p class="muted">Long messages are shortened to 2,000 characters. This review cannot produce preference pairs.</p>`}
        ${replyCards(item.candidates, retry ? item.candidates.map((_,i)=>input(i)) : item.ratings, rated)}
        <div class="feedback-actions">
          <div class="feedback-pager">
            ${position > 1 && html`<a class="btn" href="${url(position-1)}">Previous</a>`}
            <span class="muted">${position} / ${size}</span>
            ${position < size && html`<a class="btn" href="${url(position+1)}">${rated ? "Next" : "Skip"}</a>`}
          </div>
          <button class="btn primary">${icon("check")}${rated ? "Update feedback" : size > 1 ? "Save and continue" : "Save feedback"}</button>
        </div>
        <p class="muted feedback-note">${compare && !rated ? "Rate both replies to reveal their sources in Reviewed. " : ""}Feedback stays private. Saving won’t send a message or train the bot.</p>
      </form>`}
  </div>`;
  return htmlRes(page({ title: "Feedback", tenantName: t.name, slug: t.slug, tab: "feedback", body, flash }),
    form ? 422 : 200, { "cache-control": "private, no-store" });
}
