import { randomUUID } from "node:crypto";
import { conversationLabel } from "../core/redact.js";
import { html, htmlRes, redirect, type HtmlSafe, type HttpReq } from "../channels/http.js";
import { appConversationRef, conversationOutcomes, OUTCOME_REASONS, OutcomeError, outcomeReport, recordOutcome, saveGoal } from "../core/outcomes.js";
import type { Tenant } from "../core/tenants.js";
import { icon, page } from "./layout.js";

export const outcomesCss = `.outcomes{overflow-wrap:anywhere}
.outcomes .workspace{display:grid;grid-template-columns:minmax(0,1fr) minmax(340px,26%);gap:32px;align-items:start}
.outcomes .stack{gap:16px}.outcomes .example{padding:20px}.outcomes .example h2{margin:0}
.outcomes .entry{display:grid;gap:16px}.outcomes .switch-goal{display:none}.outcomes .actions h2{flex:1;min-width:0}
.outcomes .stack label{font-weight:500;display:grid;gap:6px;min-width:0}
.outcomes .stack input,.outcomes .stack select{font-weight:400;width:100%;min-width:0}
.outcomes .ref{display:grid;grid-template-columns:130px 1fr;gap:10px}
.outcomes .result{display:flex;gap:6px;flex-wrap:wrap;border:0;padding:0;margin:0;min-width:0}
.outcomes legend{padding:0;margin-bottom:6px;font-weight:500}
.outcomes .result .choice{display:flex;flex:1;padding:8px 4px;font-size:13px}
.outcomes .result input{height:100%}.outcomes .result:has(.bad input:checked) .reason{display:grid}
.outcomes .result .reason{display:none;width:100%;margin-top:8px}
.outcomes .btn{justify-content:center}.outcomes .stack>.btn{height:40px}
.outcomes td{vertical-align:middle}.outcomes .note{font-size:13px;color:var(--muted);margin:10px 0 24px}
.outcomes .result-title{font-size:18px}.outcomes summary{white-space:normal}.outcomes .goal-fields{max-width:510px;margin:16px 0}
.outcomes .actions{display:flex;align-items:center;flex-wrap:wrap;gap:12px}
.outcomes .selected{background:color-mix(in srgb,var(--accent) 5%,var(--surface))}
.outcomes .goal-name{font-weight:600}.outcomes .num{font-variant-numeric:tabular-nums}
.outcomes .rate{font-size:16px;font-weight:600}
@media(max-width:1180px){.outcomes .workspace{grid-template-columns:minmax(0,1fr);gap:16px}.outcomes .editor{grid-row:1}.outcomes .entry{grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:20px}.outcomes .switch-goal{display:inline}}
@media(max-width:760px){.outcomes .entry{grid-template-columns:minmax(0,1fr);gap:16px}.outcomes .example{padding:14px}.outcomes .section{margin-bottom:20px}
.outcomes table,.outcomes tbody{display:block}.outcomes thead{display:none}.outcomes tr{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:12px;gap:10px;border-bottom:1px solid var(--line)}
.outcomes tr:last-child{border:0}.outcomes td{border:0;padding:0;white-space:normal}.outcomes td:first-child{grid-column:1/-1}
.outcomes td[data-label]::before{content:attr(data-label);font-size:12px;font-weight:400;color:var(--muted);display:block}
.outcomes .reasons tr{grid-template-columns:1fr auto auto;align-items:center}.outcomes .bar{gap:8px}.outcomes .ref{grid-template-columns:116px 1fr}}`;

const results = [
  ["pending", "Pending", "corrected", "inbox"], ["success", "Success", "good", "check"], ["failure", "Failure", "bad", "x"],
] as const;

export async function outcomesPanel(t: Tenant, req: HttpReq, csrf: HtmlSafe, form?: URLSearchParams) {
  const base = `/panel/${encodeURIComponent(t.slug)}`, path = `${base}/outcomes`;
  const days = [7, 30, 90].includes(Number(req.query.get("days"))) ? Number(req.query.get("days")) : 30;
  const conversation = Number(req.query.get("conversation"));
  const pinned = Number.isInteger(conversation) && conversation !== 0 && conversation >= -2147483648 && conversation <= 2147483647;
  const target = `${path}?days=${days}${pinned ? `&conversation=${conversation}` : ""}`;
  const field = (name: string) => form?.get(name) ?? "";
  const goal = field("goal") || req.query.get("goal");
  let flash = req.query.get("saved") === "1" ? { text: "Outcome saved.", bad: false } : undefined;

  if (form) {
    try {
      if (field("action") === "goal") {
        await saveGoal(t.id, { goal: field("goal").trim(), name: field("name"), active: true });
        return redirect(`${target}&goal=${field("goal").trim()}#record`);
      }
      if (field("action") !== "record") throw new OutcomeError("Reload this page and try again.");
      if (!/^\d+$/.test(field("minutes")) || Number(field("minutes")) > 525600) throw new OutcomeError("Enter whole minutes between 0 and 525,600.");
      if (field("status") === "failure" && !Object.hasOwn(OUTCOME_REASONS, field("reason"))) throw new OutcomeError("Choose a reason for the missed goal.");
      const ref = field("ref");
      if (!pinned && field("channel") === "chatwoot" && !/^[1-9]\d*$/.test(ref)) throw new OutcomeError("Enter a positive Chatwoot conversation number.");
      await recordOutcome(t.id, {
        id: field("id"), goal, status: field("status"), human_minutes: Number(field("minutes")),
        reason: field("status") === "failure" ? field("reason") : undefined,
        conversation_id: pinned ? conversation : field("channel") === "chatwoot" ? Number(ref) : ref,
      }, pinned ? "panel" : "public");
      return redirect(`${target}&goal=${goal}&saved=1`);
    } catch (err) {
      if (!(err instanceof OutcomeError)) throw err;
      flash = { text: err.message, bad: true };
    }
  }

  const [{ goals, failures }, existing, appRef] = await Promise.all([
    outcomeReport(t.id, days), pinned ? conversationOutcomes(t.id, conversation) : [],
    pinned && conversation < 0 ? appConversationRef(t.id, conversation) : undefined,
  ]);
  const active = goals.filter((g) => g.active);
  const current = active.find((g) => g.goal === goal) ?? active[0];
  const previous = existing.find((o) => o.goal === current?.goal);
  const retry = field("action") === "record";
  const status = retry ? field("status") : previous?.status ?? "pending";
  const reason = retry ? field("reason") : previous?.reason;
  const creating = field("action") === "goal";
  const goalForm = html`<form class="stack goal-fields" method="post" action="${target}">${csrf}
      <label>Goal name<input type="text" name="name" placeholder="Order paid" required maxlength="80" value="${creating ? field("name") : ""}"></label>
      <label>Goal code<input type="text" name="goal" placeholder="paid" required maxlength="48" value="${creating ? field("goal") : ""}"></label>
      <span class="muted">Use the same code in your app. Reusing a code renames that goal.</span>
      <button class="btn primary" name="action" value="goal">${icon("check")} Save goal</button>
    </form>`;
  const body = html`<div class="outcomes">
    <div class="bar"><h1 class="grow">Outcomes</h1>
      <form method="get">${pinned && html`<input type="hidden" name="conversation" value="${conversation}">`}
        ${current && html`<input type="hidden" name="goal" value="${current.goal}">`}
        <select name="days" aria-label="Period" onchange="this.form.submit()">
          ${[7,30,90].map((n) => html`<option value="${n}" ${n === days && html`selected`}>Last ${n} days</option>`)}
        </select><noscript><button class="btn">Show</button></noscript></form>
    </div>
    ${!current && html`<h2>Create a goal to track results</h2><p class="muted">Choose a result you can confirm, like an attended appointment or a paid order.</p>`}
    <div class="section">${current ? html`<details ${creating && html`open`}><summary class="btn">${icon("plus")}New goal</summary>${goalForm}</details>` : goalForm}</div>
    <div class="workspace">
      <div>
        ${goals.length > 0 && html`<section class="section" id="goals"><h2>Results by goal</h2>
          <table><thead><tr><th>Goal</th>${["Pending", "Success", "Failure", "Human min", "Close rate", "Closes / human hr"].map((label) => html`<th class="num">${label}</th>`)}<th></th></tr></thead>
          <tbody>${goals.map((g) => {
            const link = `${target}&goal=${g.goal}#record`;
            return html`<tr class="${g === current ? "selected" : ""}">
              <td><div class="goal-name">${g.active ? html`<a href="${link}">${g.name}</a>` : html`${g.name} · Retired`}</div><span class="muted">${g.goal}</span></td>
              <td class="num" data-label="Pending">${g.pending}</td><td class="num" data-label="Success">${g.success}</td>
              <td class="num" data-label="Failure">${g.failure}</td><td class="num" data-label="Human min">${g.human_minutes}</td>
              <td class="num rate" data-label="Close rate">${g.close_rate === null ? "—" : `${+(100*g.close_rate).toFixed(1)}%`}</td>
              <td class="num rate" data-label="Closes / hr">${g.closes_per_human_hour === null ? "—" : +g.closes_per_human_hour.toFixed(2)}</td>
              <td class="end">${g.active && html`<a class="btn" href="${link}">${icon("edit")}Record</a>`}</td></tr>`;
          })}</tbody></table>
          <p class="note">Close rate counts successes among decided cases. Closes per hour includes all human time, even on pending cases.</p>
        </section>`}
        ${failures.length > 0 && html`<section><h2>Why goals were missed</h2>
          <table class="reasons"><thead><tr><th>Goal</th><th>Reason</th><th class="num">Failures</th><th></th></tr></thead>
            <tbody>${failures.map((f) => html`<tr><td>${f.name}</td><td>${OUTCOME_REASONS[f.reason]}</td>
              <td class="num" data-label="Failures">${f.count}</td><td class="end"><a href="${base}/learn?goal=${f.goal}&amp;reason=${f.reason}&amp;days=${days}">${icon("learn")} Learn</a></td></tr>`)}</tbody></table>
        </section>`}
      </div>
      ${current && html`<form id="record" class="editor example stack" method="post" action="${target}">
        ${csrf}<input type="hidden" name="goal" value="${current.goal}"><input type="hidden" name="id" value="${randomUUID()}">
        <div class="actions"><h2 class="result-title">${current.name}</h2>${active.length > 1 && html`<a class="switch-goal" href="#goals">Change goal</a>`}</div>
        <div class="entry"><div class="stack">
        ${pinned ? html`<div class="actions">${conversation > 0 ? "Chatwoot conversation #" + conversation : html`App conversation <bdi>${appRef ? conversationLabel(appRef,conversation) : "Unavailable"}</bdi>`} <a href="${path}?days=${days}&goal=${current.goal}#record">Change</a></div>` :
          html`<div class="ref"><label>Channel<select name="channel">
            <option value="chatwoot">Chatwoot</option><option value="api" ${field("channel") === "api" && html`selected`}>App API</option></select></label>
            <label>Conversation ID<input type="text" name="ref" maxlength="200" required autocomplete="off" value="${retry ? field("ref") : ""}"></label></div>`}
        <label>Human minutes<input type="text" inputmode="numeric" name="minutes" pattern="[0-9]+" maxlength="6" required value="${retry ? field("minutes") : previous?.human_minutes ?? 0}"></label>
        </div>
        <fieldset class="result"><legend>Result</legend>
          ${results.map(([value,label,style,ic]) => html`<label class="choice ${style}"><input type="radio" name="status" value="${value}" ${status === value && html`checked`} required>${icon(ic)}${label}</label>`)}
          <label class="reason">Reason<select name="reason"><option value="">Choose a reason</option>
            ${Object.entries(OUTCOME_REASONS).map(([value,label]) => html`<option value="${value}" ${value === reason && html`selected`}>${label}</option>`)}</select></label>
        </fieldset></div>
        <span class="muted">Enter the total time spent on this goal. Saving replaces the previous result and minutes for this conversation.</span>
        <button class="btn primary" name="action" value="record">${icon("check")} ${previous ? "Update result" : "Save result"}</button>
      </form>`}
    </div></div>`;
  return htmlRes(page({ title: "Outcomes", slug: t.slug, tenantName: t.name, tab: "outcomes", css: outcomesCss, body, flash }),
    form ? 422 : 200, { "cache-control": "private, no-store" });
}
