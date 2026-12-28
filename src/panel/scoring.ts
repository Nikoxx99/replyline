// The scoring form shared by the panel and the reviewer portal: scores per reply, the comparison, the right
// action, what went wrong and the reply that should have been sent. It works without JavaScript; the script adds
// the keyboard, which is what makes a long queue bearable.
import { html, raw, type HtmlSafe } from "../channels/http.js";
import { ACTIONS, DIMENSIONS, ISSUES, type Assessment, type Rating, type ReviewInput } from "../core/rubric.js";
import { icon } from "./layout.js";

export type Reply = { text: string; label?: string; action?: "reply" | "handoff"; category?: string; reason?: string };

const PREFERENCES = [
  [3, "A much better"], [2, "A better"], [1, "A slightly better"], [0, "Same"],
  [-1, "B slightly better"], [-2, "B better"], [-3, "B much better"],
] as const;
const rows = [["score", "Overall", "1 harmful · 3 needs edits · 5 send as is"], ...DIMENSIONS] as const;
const nameOf = (i: number, count: number) => count === 2 ? `Reply ${i ? "B" : "A"}` : "Reply";

/** Reads the form back. The number of replies comes from the stored case, never from the browser. */
export const readReview = (form: URLSearchParams, count: number): ReviewInput => ({
  replies: Array.from({ length: count }, (_, i) => ({
    score: form.get(`score${i}`) ?? undefined, issues: form.getAll(`issue${i}`),
    scores: Object.fromEntries(DIMENSIONS.map(([d]) => [d, form.get(`${d}${i}`) ?? undefined])),
  })),
  action: form.get("action") ?? undefined, preference: form.get("preference") ?? undefined,
  ideal: form.get("ideal") ?? undefined, idealFrom: form.get("ideal_from") ?? undefined,
  reason: form.get("reason") ?? undefined, seconds: form.get("seconds") ?? undefined, staffSeen: form.get("staff_seen") === "1",
});

export function scoringForm(replies: Reply[], input: ReviewInput, opts: { reveal?: boolean; /** The reviewer portal: other buttons save without scores, and it has its own note. */ optional?: boolean; staff?: { text: string; direct: boolean } | null } = {}): HtmlSafe {
  const count = replies.length, required = !opts.optional && html`required`;
  const radio = (name: string, value: string, label: string, title: string, current?: string) => html`<label class="pick" title="${title}">
    <input type="radio" name="${name}" value="${value}" aria-label="${title}" ${required} ${current === value && html`checked`}><span>${label}</span></label>`;
  return html`<div class="feedback-replies ${count === 2 ? "paired" : ""}">
    ${replies.map((reply, i) => {
      const title = nameOf(i, count), r = input.replies[i];
      return html`<section class="example">
        <div class="example-row"><h2>${title}</h2>
          ${reply.action === "handoff" && html`<span class="badge warn">${icon("team", 13)} Hands off${reply.category && ` · ${reply.category.replaceAll("_", " ")}`}</span>`}
          ${opts.reveal && reply.label && html`<span class="muted" title="${reply.label}">${modelName(reply.label)}</span>`}</div>
        <div class="feedback-text" dir="auto" data-reply="${i}">${reply.text}</div>
        <div class="scores">${rows.map(([code, name, hint]) => html`<fieldset class="score" data-row>
          <legend>${name}</legend><small>${hint}</small>
          <div class="scale">${[1, 2, 3, 4, 5].map(n => radio(`${code}${i}`, String(n), String(n), `${title}, ${name}: ${n} of 5`,
            code === "score" ? r?.score : r?.scores[code]))}
            ${code === "score" ? html`<span class="pick"></span>` : radio(`${code}${i}`, "na", "N/A", `${title}, ${name}: can't tell`, r?.scores[code])}</div>
        </fieldset>`)}</div>
        <fieldset class="issues"><legend>What went wrong</legend>
          ${ISSUES.map(([code, name]) => html`<label><input type="checkbox" name="issue${i}" value="${code}" ${r?.issues.includes(code) && html`checked`}>${name}</label>`)}
        </fieldset>
      </section>`;
    })}
  </div>
  ${count === 2 && html`<fieldset class="prefer" data-row><legend>Which reply is better?</legend>
    <div class="scale">${PREFERENCES.map(([value, label]) => radio("preference", String(value), label, label, input.preference))}</div></fieldset>`}
  <div class="case">
    <div class="stack">
      <label>What should happen here?
        <select name="action" ${required}><option value="">Choose</option>
          ${ACTIONS.map(([code, name]) => html`<option value="${code}" ${input.action === code && html`selected`}>${name}</option>`)}</select></label>
      ${!opts.optional && html`<label>Why? <span class="muted">Optional</span>
        <textarea name="reason" dir="auto" rows="2" maxlength="2000" placeholder="What decided it, without personal details.">${input.reason ?? ""}</textarea></label>`}
      ${opts.staff && html`<details class="staff"><summary>${icon("team")} See what your team replied</summary>
        <div class="feedback-text" dir="auto" data-reply="team">${opts.staff.text}</div>
        ${!opts.staff.direct && html`<p class="muted">The customer had written again before this reply.</p>`}</details>`}
    </div>
    <div class="stack">
      <label>Best reply <span class="muted">Optional</span>
        <textarea name="ideal" dir="auto" rows="5" maxlength="2000" placeholder="What you would send, without personal details.">${input.ideal ?? ""}</textarea></label>
      <div class="bar starters">${replies.map((_, i) => html`<button type="button" class="btn" data-start="${i}">${icon("edit")} ${count === 2 ? `Edit ${i ? "B" : "A"}` : "Edit reply"}</button>`)}
        ${opts.staff && html`<button type="button" class="btn" data-start="team" hidden>${icon("team")} Use team reply</button>`}</div>
    </div>
  </div>
  <input type="hidden" name="ideal_from" value="${input.idealFrom ?? ""}"><input type="hidden" name="staff_seen" value="${input.staffSeen ? "1" : ""}">
  <input type="hidden" name="seconds" value="${input.seconds ?? ""}">
  ${raw(`<script>${SCRIPT}</script>`)}`;
}

export const keyboardHint = html`<span class="keys muted"><kbd>1</kbd>–<kbd>5</kbd> score <kbd>0</kbd> N/A <kbd>⌫</kbd> back <kbd>Ctrl</kbd> <kbd>Enter</kbd> save</span>`;

// Digits answer the highlighted row and move to the next one. Time counts only while the page is visible.
const SCRIPT = `(()=>{
const form=document.currentScript.closest('form'),rows=[...form.querySelectorAll('[data-row]')],field=n=>form.elements[n];
const answered=r=>r.querySelector('input:checked');let at=-1;
const go=(i,scroll)=>{rows[at]?.classList.remove('on');at=Math.max(0,Math.min(rows.length,i));const r=rows[at];
  if(!r){const a=field('action');if(!a.value){a.focus({preventScroll:true});a.scrollIntoView({block:'center'})}return}
  r.classList.add('on');if(scroll){const b=r.getBoundingClientRect();if(b.top<80||b.bottom>innerHeight-110)r.scrollIntoView({block:'center'})}};
const next=()=>{const i=rows.findIndex((r,n)=>n>at&&!answered(r));const j=i<0?rows.findIndex(r=>!answered(r)):i;go(j<0?rows.length:j,true)};
go(Math.max(0,rows.findIndex(r=>!answered(r))));
form.addEventListener('change',e=>{const i=rows.indexOf(e.target.closest('[data-row]'));if(i>=0&&!e.target.dataset.key)go(i)});
addEventListener('keydown',e=>{
  if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();form.querySelector('.primary').click();return}
  if(e.ctrlKey||e.metaKey||e.altKey||/^(TEXTAREA|SELECT)$/.test(e.target.tagName)||(e.target.tagName==='INPUT'&&e.target.type==='text'))return;
  if(e.key==='Backspace'){e.preventDefault();go(at-1,true);return}
  if(!/^[0-9]$/.test(e.key)||!rows[at])return;
  const options=[...rows[at].querySelectorAll('input')],pick=e.key==='0'?options.find(o=>o.value==='na'):options[e.key-1];
  if(!pick||(pick.value==='na'&&e.key!=='0'))return;
  e.preventDefault();pick.checked=true;document.activeElement?.blur();next()});
form.querySelector('.staff')?.addEventListener('toggle',e=>{if(e.target.open){field('staff_seen').value='1';form.querySelector('[data-start=team]').hidden=false}});
form.addEventListener('click',e=>{const b=e.target.closest('[data-start]');if(!b)return;const from=b.dataset.start;
  field('ideal').value=form.querySelector('[data-reply="'+from+'"]').textContent.trim();
  field('ideal_from').value=from==='team'?'team':from==='0'?'a':'b';field('ideal').focus()});
let since=document.hidden?0:Date.now(),spent=(Number(field('seconds').value)||0)*1000;
document.addEventListener('visibilitychange',()=>{if(document.hidden){if(since)spent+=Date.now()-since;since=0}else since=Date.now()});
form.addEventListener('submit',()=>{field('seconds').value=Math.min(3600,Math.round((spent+(since?Date.now()-since:0))/1000))});
})()`;

/** A saved review in one line per reply, for lists. */
export function reviewSummary(ratings: Rating[], assessment?: Assessment | null) {
  const verdict = (r: Rating) => r.rating === "corrected" ? "Rewrite" : r.rating === "good" ? "Good" : "Bad";
  const scores = (r: Rating) => DIMENSIONS.map(([d, name]) => `${name} ${r.scores?.[d] ?? "N/A"}`).join(" · ");
  const issues = (r: Rating) => r.issues?.map(code => ISSUES.find(([c]) => c === code)?.[1]).join(" · ");
  const preferred = PREFERENCES.find(([v]) => v === assessment?.preference)?.[1];
  const action = ACTIONS.find(([c]) => c === assessment?.action)?.[1];
  // One line per element: these paragraphs keep the line breaks of what people wrote.
  return html`${ratings.map((r, i) => html`<p>${ratings.length === 2 && html`<strong>${i ? "B" : "A"}</strong> · `}${r.score ? html`${r.score} of 5 <span class="muted">${scores(r)}</span>` : verdict(r)}${issues(r) && html`<br>${issues(r)}`}${r.correction && html`<br>${r.correction}`}</p>`)}
    ${action && html`<p>${[preferred, action].filter(Boolean).join(" · ")}${assessment?.reason && html`<br>${assessment.reason}`}</p>`}`;
}

/** "cloudflare:@cf/google/gemma-4-26b" is "gemma-4-26b" to a reader. */
export const modelName = (label: string) => label.replace(/^\w+:(?:\S*\/)?/, "");

export const scoringCss = `
.feedback{max-width:1440px}.feedback .example{padding:20px}
.feedback [hidden]{display:none}.feedback-replies .example{display:grid;grid-template-rows:subgrid;grid-row:span 4;row-gap:0;align-content:start}.feedback .example .feedback-text{margin-bottom:16px}
.feedback-replies .example-row{min-height:26px;justify-content:flex-start;gap:12px}
@media(min-width:1001px){.feedback-replies:not(.paired) .example{grid-template-columns:minmax(0,1fr) minmax(0,1fr);column-gap:40px;grid-template-rows:auto auto 1fr}
 .feedback-replies:not(.paired) .scores{grid-column:2;grid-row:1/4;border:0;padding:0}.feedback-replies:not(.paired) .issues{grid-column:1}}
.thread{display:grid;gap:10px;padding:4px}.thread div{display:grid;grid-template-columns:76px minmax(0,1fr);gap:12px;white-space:pre-wrap;overflow-wrap:anywhere;max-width:90ch}
.thread b{font-weight:500;color:var(--muted)}.thread details>summary{margin-bottom:0}.thread details[open]>summary{margin-bottom:10px}.thread details>div{margin-bottom:10px}
.feedback .scores{border-top:1px solid var(--line);padding-top:8px}
.feedback fieldset.score{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:16px;padding:7px 10px;margin:0 -10px;border:0;border-radius:var(--r);align-items:center}
.feedback .score legend{float:left;font-weight:600;padding:0;grid-column:1}.score small{grid-column:1;color:var(--muted);font-size:13px;line-height:1.35}
.score .scale{grid-column:2;grid-row:1/3}.scale{display:flex;gap:4px}
.feedback .score.on,.feedback .prefer.on{background:color-mix(in srgb,var(--accent) 8%,transparent)}
.pick{position:relative;display:block;width:36px}.pick:last-child{width:44px}.pick input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.pick span{display:flex;align-items:center;justify-content:center;min-height:34px;padding:0 6px;border:1px solid var(--line);border-radius:7px;font-variant-numeric:tabular-nums;font-weight:500;background:var(--surface);text-align:center}
.pick:hover span{border-color:var(--faint)}.pick:has(:focus-visible) span{outline:2px solid var(--accent);outline-offset:1px}
.pick :checked+span{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.score .pick :is([value="1"],[value="2"]):checked+span{background:var(--bad);border-color:var(--bad);color:var(--surface)}
.score .pick [value="3"]:checked+span{background:var(--warn);border-color:var(--warn);color:var(--surface)}
.score .pick :is([value="4"],[value="5"]):checked+span{background:var(--ok);border-color:var(--ok);color:var(--surface)}
.score .pick [value="na"]:checked+span{background:var(--line);border-color:var(--faint);color:var(--text)}
.feedback fieldset.issues{display:none;border:0;min-width:0;margin:8px 0 0;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:4px 14px;border-top:1px solid var(--line);padding:14px 0 0;align-content:start}
.example:has(.scores :is([value="1"],[value="2"],[value="3"]):checked) .issues,.example:has(.issues :checked) .issues{display:grid}
.feedback .issues legend{float:left;font-weight:600;grid-column:1/-1;padding:0}.issues label{display:flex;gap:8px;align-items:center;min-height:30px;cursor:pointer}.issues input{accent-color:var(--accent);width:16px;height:16px;margin:0;flex:none}
.feedback fieldset.prefer{display:block;border:0;border-radius:var(--r);padding:12px 10px;margin:0 -10px 8px}.feedback .prefer legend{float:left;font-weight:600;padding:0 0 8px;width:100%}
.prefer .scale{clear:both}.prefer .pick{flex:1;width:auto}.prefer .pick span{min-height:42px;font-size:13px;line-height:1.2}
.case{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px;margin:8px 0 16px}.case .stack{gap:14px;align-content:start}
.case label{font-weight:600}.case label .muted{font-weight:400;font-size:13px}.case select,.case textarea{display:block;margin-top:6px;font-weight:400}.case select{width:100%;height:38px}
.starters{margin:0;gap:8px}.staff .feedback-text{border-left:3px solid var(--line);padding-left:12px}
.feedback .sticky{z-index:2;background:var(--bg);margin-top:0}.keys{font-size:13px}kbd{font:inherit;font-size:12px;border:1px solid var(--line);border-radius:4px;padding:1px 5px;background:var(--surface)}
.feedback .cols h2{margin-bottom:12px}.results th:not(:first-child),.results td:not(:first-child){text-align:right;font-variant-numeric:tabular-nums}.results td:first-child{font-weight:500}
@media(max-width:1000px){.keys{display:none}}
@media(hover:none){.keys{display:none}}
@media(max-width:760px){.case{grid-template-columns:minmax(0,1fr);gap:14px}.feedback .example{padding:14px}.thread div{grid-template-columns:64px minmax(0,1fr);gap:8px}
 .feedback fieldset.score{grid-template-columns:minmax(0,1fr);row-gap:2px;padding:9px 8px;margin:0 -8px}.score .scale{grid-column:1;grid-row:auto;margin-top:6px}.score .pick{flex:1;width:auto}.score .pick span{min-height:42px}.score .pick span:empty{visibility:hidden}
 .prefer .pick span{font-size:11px;padding:0 2px;min-height:52px}.starters .btn{flex:1;justify-content:center;height:40px}.feedback fieldset.issues{grid-template-columns:minmax(0,1fr)}.issues label{min-height:38px}.example-tabs a{padding:8px 4px}}
`;
