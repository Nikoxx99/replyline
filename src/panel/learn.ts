import { html, htmlRes, redirect, type HtmlSafe, type HttpReq } from "../channels/http.js";
import { BudgetExceededError } from "../core/budget.js";
import { ExampleError } from "../core/examples.js";
import { findPattern, learnPatterns, type Pattern } from "../core/learn-patterns.js";
import { checkProposal, defaultInclude, proposal, proposals, propose, publishProposal, rejectProposal, revise, type Proposal } from "../core/learn.js";
import type { Tenant } from "../core/tenants.js";
import { fmtDate, icon, page } from "./layout.js";

export const learnCss = `
.learn{max-width:1120px;margin:auto;overflow-wrap:anywhere}
.learn .example-tabs{display:flex;width:auto}
.learn .entry{display:flex;align-items:center;gap:16px;padding:16px 0;border-top:1px solid var(--line)}
.learn .entry .subject{flex:1;min-width:0}
.learn .subject a{color:var(--text);font-size:15px;font-weight:600}
.learn .context{color:var(--muted);font-size:13px;margin:4px 0 0}
.learn .actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.learn .actions .primary{margin-left:auto}
.learn .stack{gap:16px}.learn .example-fields{margin:0}
.learn .phrase{display:grid;gap:6px;font-weight:600}.learn .phrase input{font-weight:400}
.learn .note{margin:0;color:var(--muted)}
.learn .feedback-text{margin:0}
.learn .result{padding-block:16px;border-block:1px solid var(--line)}
.learn summary{white-space:normal}
.learn .error{color:var(--bad)}
.learn .secondary{margin:0 0 8px;color:var(--muted);font-size:13px}
.learn h2{margin:0}
.learn .entry p{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
@media(max-width:700px){
.learn .entry{gap:10px}.learn .btn{height:40px;justify-content:center}
.learn .actions .primary{flex:1 0 100%}.learn .bar{gap:8px}
.learn .entry .btn{font-size:13px;padding:0 9px}.learn .entry .btn svg{display:none}
.learn .bar h1{flex:1 0 100%}.learn .bar .example-tabs{width:100%}.learn .example-tabs a{justify-content:center;flex:1}
}`;

const sources = {review:"Approved review", comparison:"Comparison", bot:"Bot feedback", outcome:"Missed goal"};
const labels = {draft:"Draft", passed:"Passed", failed:"Failed", published:"Published", rejected:"Rejected"};
function badge(status: Proposal["status"]) {
  const ok = status === "published" || status === "passed";
  return html`<span class="badge ${ok ? "ok" : status === "draft" ? "warn" : "bad"}">${icon(ok ? "check" : status === "draft" ? "edit" : "x",12)}${labels[status]}</span>`;
}
const count = (n: number) => `${n} ${n === 1 ? "case" : "cases"}`;
const context = (g: Pattern) => html`${sources[g.source]} · ${count(g.count)}${g.days && ` in ${g.days} days`}`;
const hidden = (p: Proposal) => html`<input type="hidden" name="id" value="${p.id}"><input type="hidden" name="revision" value="${p.revision}">`;

function editor(path: string, csrf: HtmlSafe, item: Pattern | Proposal, form?: URLSearchParams) {
  const editing = "status" in item;
  const question = form?.get("question") ?? item.question;
  const answer = form?.get("answer") ?? item.answer;
  const include = form?.get("include") ?? (editing ? item.must_include : defaultInclude(item.answer));
  const back = editing ? `${path}?id=${item.id}` : path;
  return html`<form method="post" class="stack">
    ${csrf}${editing ? hidden(item) : html`<input type="hidden" name="pattern" value="${item.id}"><input type="hidden" name="days" value="${item.days ?? 30}">`}
    <h2>${editing ? "Edit proposal" : "New proposal"}</h2>
    ${!editing && html`<div><strong dir="auto">${item.title}</strong><div class="context">${context(item)}</div></div>
      ${item.similar.length > 0 && html`<details><summary>Similar cases (${item.similar.length})</summary>
        ${item.similar.map(s=>html`<p><span class="muted">${sources[s.source]}</span><br><bdi>${s.question}</bdi> <bdi>${s.answer}</bdi></p>`)}
      </details>`}`}
    <div class="example-fields">
      <label>Test question<textarea name="question" dir="auto" required maxlength="2000" rows="4" placeholder="What would a customer ask?">${question}</textarea></label>
      <label>Knowledge to add<textarea name="answer" dir="auto" required maxlength="2000" rows="4" placeholder="Write an answer that applies to everyone.">${answer}</textarea></label>
    </div>
    <label class="phrase">Required phrase<input type="text" dir="auto" name="include" maxlength="2000" value="${include}" placeholder="A key fact from the answer"></label>
    <p class="note">The test checks that the agent answers with this phrase. Leave it blank to use the first sentence.</p>
    <label><input type="checkbox" name="reviewed" required> I verified the facts, have permission to reuse them and removed personal details.</label>
    <div class="actions"><a class="btn" href="${back}">Cancel</a>
      <button class="btn primary" name="action" value="${editing ? "edit" : "propose"}">${icon("check")}Save draft</button></div>
  </form>`;
}

function detail(path: string, csrf: HtmlSafe, p: Proposal) {
  const closed = p.status === "published" || p.status === "rejected";
  return html`<section class="stack">
    <div class="example-row"><h2>${sources[p.source]} · ${count(p.occurrences)}</h2>${badge(p.status)}</div>
    <div class="example-fields"><div><div class="secondary">Test question</div><div dir="auto">${p.question}</div></div>
      <div><div class="secondary">${p.status==="published" ? "Published answer" : "Knowledge to add"}</div><div dir="auto">${p.answer}</div></div></div>
    <div>Required phrase · <strong dir="auto">${p.must_include}</strong></div>
    ${(p.preview || p.failures.length > 0) && html`<div class="result"><div class="secondary">Test reply</div>
      ${p.preview && html`<div class="feedback-text" dir="auto">${p.preview}</div>`}
      ${p.failures.map(f=>html`<p class="error">${f}</p>`)}</div>`}
    ${closed ? html`<div class="actions"><a class="btn" href="${path}?view=proposals">All proposals</a>
      ${p.status === "published" && html`<a class="btn" href="${path.slice(0,-5)}evals">${icon("flask")}View evals</a>`}</div>` :
    html`<p class="note">The check uses your model and includes the draft in its context. It won’t run tools or message customers.</p>
    <form class="actions" method="post">${csrf}${hidden(p)}
      <a class="btn" href="${path}?id=${p.id}&edit=1">${icon("edit")}Edit</a>
      <button class="btn danger" name="action" value="reject">${icon("x")}Reject</button>
      <button class="btn ${p.status !== "passed" ? "primary" : ""}" name="action" value="check">${icon("play")}Run check</button>
    </form>
    ${p.status === "passed" && html`<form method="post" class="actions">${csrf}${hidden(p)}
      <label><input type="checkbox" name="approved" required> I approve this answer and its regression test.</label>
      <button class="btn primary" name="action" value="publish">${icon("check")}Publish</button></form>`}`}
  </section>`;
}

export async function learnPanel(t: Tenant, req: HttpReq, csrf: HtmlSafe, form?: URLSearchParams) {
  const path = `/panel/${encodeURIComponent(t.slug)}/learn`;
  const q = req.query;
  const history = q.get("view") === "proposals" || q.has("id");
  let flash: {text:string; bad:boolean} | undefined;
  if (form) {
    const id = form.get("id") ?? "", revision = Number(form.get("revision"));
    const edits = {question:form.get("question") ?? "",answer:form.get("answer") ?? "",
      include:form.get("include") || undefined,reviewed:form.has("reviewed")};
    let p: Proposal;
    try {
      switch (form.get("action")) {
        case "propose": p = await propose(t,form.get("pattern") ?? "",edits,Number(form.get("days"))); break;
        case "edit": p = await revise(t,id,revision,edits); break;
        case "check": p = await checkProposal(t,id,revision); break;
        case "publish": p = await publishProposal(t,id,form.has("approved"),revision); break;
        case "reject": p = await rejectProposal(t,id,revision); break;
        default: throw new ExampleError("Reload this proposal and try again.");
      }
      return redirect(`${path}?id=${p.id}`);
    } catch (e) {
      if (!(e instanceof ExampleError || e instanceof BudgetExceededError) && !["check","publish"].includes(form.get("action") ?? "")) throw e;
      flash = {bad:true,text:e instanceof ExampleError || e instanceof BudgetExceededError ? e.message :
        "The model request failed. Check your provider settings and try again."};
    }
  }
  let content: HtmlSafe;
  const n = Math.min(1000000,Math.max(1,Math.floor(Number(q.get("page"))) || 1)), offset = (n-1)*20;
  const url = (page: number) => `${path}?view=${history ? "proposals" : "patterns"}&page=${page}`;
  const pager = (more: boolean) => html`<div class="actions">
    ${n>1 && html`<a class="btn" href="${url(n-1)}">Previous</a>`}
    ${more && html`<a class="btn" href="${url(n+1)}">Next</a>`}</div>`;
  try {
    if (q.has("id")) {
      const p = await proposal(t,q.get("id")!);
      const retry = form?.get("revision") === String(p.revision) ? form : undefined;
      content = q.has("edit") && !["published","rejected"].includes(p.status) ? editor(path,csrf,p,retry) : detail(path,csrf,p);
    } else if (history) {
      const rows = await proposals(t,offset,21);
      content = html`${!rows.length && html`<div class="empty">No proposals here. <a href="${path}">Review patterns</a></div>`}
        ${rows.slice(0,20).map(p=>html`<div class="entry"><div class="subject">
          <a dir="auto" href="${path}?id=${p.id}">${p.question}</a><div class="context">${sources[p.source]} · ${fmtDate(p.updated_at)}</div>
          </div>${badge(p.status)}</div>`)}${pager(rows.length>20)}`;
    } else {
      const groups = await learnPatterns(t,Number(q.get("days")));
      if (q.has("pattern") || q.has("reason")) {
        const match = (g: Pattern) => g.source==="outcome" && g.goal===q.get("goal") && g.reason===q.get("reason");
        const target = q.has("pattern") ? findPattern(groups,q.get("pattern")!) : groups.find(match)
          ?? (!q.has("days") ? (await learnPatterns(t,90)).find(match) : undefined);
        if (!target) throw new ExampleError("This group is no longer available. Choose a recent pattern.");
        content = editor(path,csrf,target,form);
      } else {
        content = html`${!groups.length && html`<div class="empty">No patterns yet. <a href="${path.slice(0,-5)}feedback">Review replies</a> or <a href="${path.slice(0,-5)}outcomes">record a missed goal</a>.</div>`}
          ${groups.slice(offset,offset+20).map(g=>{
            const href = g.proposal ? `${path}?id=${g.proposal.id}` : g.needsRewrite
              ? path.slice(0,-5)+"feedback?source=bot&view=reviewed" : `${path}?pattern=${g.id}${g.days ? "&days="+g.days : ""}`;
            return html`<div class="entry"><div class="subject">
            <a dir="auto" href="${href}">${g.title}</a>
            ${g.question && g.answer && html`<p class="context" dir="auto">${g.answer}</p>`}
            <div class="context">${context(g)}</div></div>
            ${g.proposal ? html`<a href="${href}">${badge(g.proposal.status)}</a>` :
              html`<a class="btn" href="${href}">${g.needsRewrite ? html`${icon("edit")}Review` : html`${icon("plus")}Propose`}</a>`}</div>`;
          })}
          ${pager(groups.length>offset+20)}`;
      }
    }
  } catch (e) {
    if (!(e instanceof ExampleError)) throw e;
    flash = {bad:true,text:e.message};
    content = html`<a class="btn" href="${path}">View patterns</a>`;
  }
  const body = html`<div class="learn">
    <div class="bar"><h1 class="grow">Learn</h1><div class="example-tabs">
      <a class="${!history ? "active" : ""}" href="${path}">Patterns</a>
      <a class="${history ? "active" : ""}" href="${path}?view=proposals">Proposals</a>
    </div></div>${content}</div>`;
  return htmlRes(page({title:"Learn",tenantName:t.name,slug:t.slug,tab:"learn",body,css:learnCss,flash}),
    flash ? 422 : 200,{"cache-control":"private, no-store"});
}
