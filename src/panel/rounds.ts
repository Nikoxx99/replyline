import { createHash } from "node:crypto";
import { html, htmlRes, textRes, cookieHeader, redirect, type HttpReq, type HtmlSafe } from "../channels/http.js";
import { getTenant, type Tenant } from "../core/tenants.js";
import { ExampleError } from "../core/examples.js";
import { items, type Rating } from "../core/feedback.js";
import * as reviews from "../core/reviews.js";
import { fmtDate, icon, page } from "./layout.js";
import { replyCards } from "./feedback.js";

const headers = { "cache-control":"private, no-store", "referrer-policy":"same-origin", "x-frame-options":"DENY",
  "content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" };
const pageNumber = (req: HttpReq) => Math.min(1000000,Math.max(1,Math.floor(Number(req.query.get("page"))) || 1));
const buttons = (url: string, n: number, more: boolean) => html`<div class="bar">
  ${n>1 && html`<a class="btn" href="${url}&page=${n-1}">Previous</a>`}
  ${more && html`<a class="btn" href="${url}&page=${n+1}">Next page</a>`}</div>`;
const summary = (ratings: Rating[]) => ratings.map((r,i)=>html`<p>${ratings.length===2 ? (i?"B · ":"A · "):""}${r.rating==="corrected" ? "Rewrite" : r.rating==="good" ? "Good" : "Bad"}${r.correction && html`<br>${r.correction}`}</p>`);

export async function roundsPanel(t: Tenant, req: HttpReq, csrf: HtmlSafe, form?: URLSearchParams) {
  const path = `/panel/${t.slug}/feedback/rounds`;
  const round = req.query.get("round") || "";
  if (round && !reviews.uuid(round)) return textRes("Round not found",404);
  const list = await reviews.rounds(t.id,round || undefined);
  const r = list[0];
  if (round && !r) return textRes("Round not found",404);
  const url = path+"?round="+round;
  const add = req.query.get("add");
  if (add!==null && add!=="bot" && add!=="comparisons") return textRes("Source unavailable",403);
  if (add && (!round || (add==="bot" && t.settings.review_replies!==true)))
    return textRes("Source unavailable",403);
  const attention = req.query.get("filter")==="attention";
  const filtered = url+(attention?"&filter=attention":"");
  const team = req.query.get("view")==="team";
  const n = pageNumber(req);
  let invitation: HtmlSafe | undefined;
  let error = "";
  if (form) {
    const action = form.get("action"), id = form.get("id") ?? "";
    try {
      if (!round && action==="create")
        return redirect(path+"?round="+await reviews.createRound(t.id,form.get("name") ?? ""));
      if (!round) throw new ExampleError("Choose a round first.");
      if (action==="add" && add) {
        if (!form.has("checked")) throw new ExampleError("Check permission and remove personal details before sharing.");
        const rows = form.getAll("case").map(key=>({id:key,question:form.get("q"+key)??"",replies:form.getAll("a"+key)}));
        if (rows.some(row=>!row.question.trim())) throw new ExampleError("Fill in missing questions or deselect those cases.");
        const count = await reviews.addCases(t.id,round,add,rows);
        return redirect(url+"&added="+count);
      }
      if (action==="decide") {
        await reviews.decide(t.id,round,id,Number(form.get("revision")??-1),form.get("selected")??"");
        return redirect(filtered+"&page="+n);
      }
      if (action==="revoke") {
        await reviews.revoke(t.id,round,id);
        return redirect(url+"&view=team");
      }
      if (team && (action==="invite" || action==="replace")) {
        if (action==="replace" && !id) throw new ExampleError("Select a reviewer.");
        const invite = await reviews.invite(t.id,round,form.get("name")??"",action==="replace"?id:undefined);
        const link = `/panel/${t.slug}/review/${invite.id}#${invite.token}`;
        invitation = html`<div class="invite stack">
          <strong>Private link for ${invite.name}</strong>
          <div class="bar"><input type="text" aria-label="Private link" readonly id="share" value="${link}">
          <button type="button" class="btn" id="copy">Copy link</button></div>
          <span class="muted">Shown once. Share privately with this reviewer. Anyone with the link can review this round for 30 days.</span>
          <script>const field=document.getElementById('share'),copy=document.getElementById('copy');
          field.value=new URL(field.value,location.origin).href;
          copy.onclick=async()=>{field.select();try{await navigator.clipboard.writeText(field.value);copy.textContent='Copied'}catch{copy.textContent='Select and copy'}};</script>
        </div>`;
      } else throw new ExampleError("Choose an action.");
    } catch(e) {
      if (!(e instanceof ExampleError)) throw e;
      error=e.message;
    }
  }
  const render = (body: HtmlSafe) => htmlRes(page({title:"Review rounds",tenantName:t.name,slug:t.slug,tab:"feedback",
    flash:error ? {text:error,bad:true} : undefined,body:html`<div class="rounds">${body}</div>`}),error?422:200,headers);
  if (!round) return render(html`<div class="bar"><a href="/panel/${t.slug}/feedback">← Feedback</a></div>
    <div class="bar"><h1 class="grow">Review rounds</h1></div>
    <form class="bar" method="post">${csrf}<input type="text" name="name" aria-label="Round name" maxlength="80" required placeholder="Round name or specialty">
      <button class="btn primary" name="action" value="create">${icon("plus")} Create round</button></form>
    ${list.length ? html`<table class="cards"><thead><tr><th>Round</th><th class="num">Active reviewers</th><th class="num">Cases closed</th></tr></thead>
    <tbody>${list.map(row=>html`<tr><td><a href="${path}?round=${row.id}">${row.name}</a></td>
      <td class="num" data-label="Active reviewers">${row.people}</td><td class="num" data-label="Cases closed">${row.closed} / ${row.total}</td></tr>`)}</tbody></table>` :
      html`<div class="empty">Create a round to prepare cases and invite reviewers.</div>`}`);

  const heading = html`<div class="bar"><a href="${path}">← Review rounds</a></div>
    <div class="bar"><h1 class="grow">${r.name}</h1>
      ${!add && !team && html`${t.settings.review_replies===true && html`<a class="btn" href="${url}&add=bot">${icon("plus")} Bot replies</a>`}
        <a class="btn primary" href="${url}&add=comparisons">${icon("plus")} Comparisons</a>`}</div>
    <div class="bar"><div class="example-tabs">
      <a href="${url}" class="${!team&&!add?"active":""}">Cases <b>${r.total}</b></a>
      <a href="${url}&view=team" class="${team?"active":""}">Reviewers <b>${r.people}</b></a>
    </div><div class="grow"></div><span class="muted">${r.closed} of ${r.total} closed</span></div>`;
  if (add) {
    const rows = await items(t.id,add,add==="bot"?true:null,(n-1)*20,21);
    return render(html`${heading}<h2>${add==="bot"?"Reviewed bot replies":"Comparisons"}</h2>
      <p>Select cases and edit the copies below. Remove names, private details and any details that could identify a customer. Reviewers will see only the saved text.</p>
      ${!rows.length ? html`<div class="empty">No cases available on this page.</div>` : html`<form method="post">
      ${csrf}<input type="hidden" name="action" value="add">
      <div class="bar"><label class="selbox"><input type="checkbox" onchange="for(const el of this.form.querySelectorAll('[name=case]'))el.checked=this.checked"> Select page</label></div>
      ${rows.slice(0,20).map(row=>html`<section class="example stack">
        <label class="selbox"><input type="checkbox" name="case" value="${row.id}" ${form?.getAll("case").includes(row.id) && html`checked`}>
        ${row.previous ? "Check or supply the original question" : "Include case"} ${row.shortened && " · Shortened text"}</label>
        <label>Question<textarea name="q${row.id}" maxlength="2000" dir="auto">${form?.get("q"+row.id)??row.question}</textarea></label>
        ${row.candidates.map((reply,i)=>html`<label>Reply ${row.candidates.length===2?(i?"B":"A"):""}
          <textarea name="a${row.id}" maxlength="2000" dir="auto">${form?.getAll("a"+row.id)[i]??reply.text}</textarea></label>`)}
      </section>`)}
      <div class="sticky"><div class="row"><label class="selbox grow"><input required type="checkbox" name="checked">
        I verified the context, removed personal details and can share these cases with this round.</label>
        <button class="btn primary">${icon("plus")} Add selected</button></div></div>
      </form>`}${buttons(url+"&add="+add,n,rows.length>20)}`);
  }
  if (team) {
    const people = await reviews.reviewers(t.id,round);
    return render(html`${heading}${invitation}<form class="bar" method="post">${csrf}
      <input type="text" name="name" aria-label="Reviewer name" required maxlength="80" placeholder="Reviewer name">
      <button class="btn primary" name="action" value="invite">${icon("plus")} Create link</button></form>
      <p class="muted">Each link opens all current and future cases in this round. Replacing or revoking a link ends access on every device.</p>
      ${!people.length ? html`<div class="empty">No reviewers yet.</div>` : html`<table class="cards"><thead><tr><th>Reviewer</th><th>Access</th><th class="num">Reviewed</th><th></th></tr></thead>
      <tbody>${people.map(p=>html`<tr><td>${p.name}</td><td>${p.active ? html`<span class="badge ok">${icon("check")} Until ${fmtDate(p.expires_at)}</span>` : "Inactive"}</td>
      <td class="num" data-label="Reviewed">${p.done}</td><td class="end"><form method="post">${csrf}<input type="hidden" name="id" value="${p.id}">
        <button class="btn" name="action" value="replace">New link</button>
        ${p.active && html`<button class="btn danger" name="action" value="revoke">Revoke</button>`}</form></td></tr>`)}</tbody></table>`}`);
  }
  const cases = await reviews.results(t.id,round,n,attention);
  const count = Number(req.query.get("added"));
  return render(html`${heading}
    ${req.query.has("added") && html`<p>${count ? `Cases added: ${count}.` : "No new cases. Check the existing cases below."}</p>`}
    ${r.total>0 && html`<div class="bar"><a href="${attention?url:url+"&filter=attention"}">${attention?"Show all cases":"Show flags, doubts and disagreements"}</a></div>`}
    ${!cases.length && (attention || n>1) && html`<div class="empty">No matching cases on this page.</div>`}
    ${!r.total && html`<div class="empty">Add cases, then open <a href="${url}&view=team">Reviewers</a> to create private links.</div>`}
    ${cases.slice(0,20).map(c=>{
      const unsafe = c.votes.some(v=>v.verdict==="unsafe");
      const split = new Set(c.votes.filter(v=>v.verdict==="rated").map(v=>JSON.stringify(v.ratings))).size>1;
      return html`<details class="example"><summary>${c.question}
        <span class="badge ${c.decision==="approved"?"ok":unsafe?"bad":"warn"}">${c.decision || (unsafe?"Safety flag":split?"Disagreement":c.votes.some(v=>v.verdict==="unsure")?"Not sure":c.votes.length?"Review votes":"Waiting")} · ${c.votes.length}</span></summary>
        ${c.replies.map((text,i)=>html`<p class="reply"><strong>Reply ${c.replies.length===2?(i?"B":"A"):""}</strong><br>${text}</p>`)}
        <form method="post">${csrf}<input type="hidden" name="action" value="decide"><input type="hidden" name="id" value="${c.id}">
        <input type="hidden" name="revision" value="${c.revision}">
        ${c.votes.map(v=>html`<div class="vote"><strong>${v.name}</strong>
          ${v.verdict==="rated"?summary(v.ratings):html`<p>${v.verdict==="unsafe"?"Safety concern":"Not sure"}</p>`}
          ${v.note && html`<p>${v.note}</p>`}${c.selected===v.reviewer_id && html`<span class="badge ok">Selected</span>`}
          ${!c.decision && !unsafe && v.verdict==="rated" && html`<button class="btn" name="selected" value="${v.reviewer_id}">${icon("check")} Approve review</button>`}</div>`)}
        ${!c.decision && html`<div class="vote bar"><span class="grow muted">${unsafe?"Safety flags block approval.":"Approval includes the selected review in the export."} Closing is final and stops further votes.</span>
          <button class="btn danger" name="selected" value="exclude">Exclude case</button></div>`}</form>
      </details>`;
    })}${buttons(filtered,n,cases.length>20)}
    ${r.closed>0 && html`<details><summary>Export approved reviews</summary><code>replyline -t ${t.slug} feedback export approved --round ${round} -o reviews.json</code></details>`}`);
}

// The secret travels in the URL fragment and then in a POST body, never in HTTP request URLs.
export async function reviewPortal(req: HttpReq, slug: string, id: string) {
  const t = await getTenant(slug).catch(()=>null);
  if (!t || !reviews.uuid(id)) return textRes("Unavailable",404);
  const path = `/panel/${slug}/review/${id}`;
  const form = req.method==="POST" ? new URLSearchParams(await req.text()) : undefined;
  const origin = req.header("origin");
  if (form && origin && (!URL.canParse(origin) || new URL(origin).host!==req.header("host"))) return textRes("Origin not allowed",403);
  const login = form?.get("key");
  const token = login ?? req.cookie("rl_review") ?? "";
  const a = await reviews.access(t.id,id,token);
  if (!a) return htmlRes(html`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
    <title>Review access</title><body style="font:16px system-ui;margin:12vh auto;max-width:32em;padding:24px">
    <form method="post" action="${path}"><input type="hidden" name="key"></form>
    <p>Open your private review link with JavaScript enabled. If the link has expired, request a new one from the organizer.</p>
    <script>if(/^#[a-zA-Z0-9_-]{43}$/.test(location.hash)){
      const form=document.forms[0];form.elements.key.value=location.hash.slice(1);
      history.replaceState(null,'',location.pathname);form.submit()
    }</script></body></html>`,401,headers);
  const cookie = (age: number) => cookieHeader("rl_review",age?token:"",{path,httpOnly:true,sameSite:"Strict",
    secure:req.header("x-forwarded-proto")==="https" || new URL(req.url).protocol==="https:",maxAge:age});
  if (login) return redirect(path,{...headers,"set-cookie":cookie(30*86400)});
  const csrf = createHash("sha256").update("review:"+token).digest("hex");
  const field = html`<input type="hidden" name="csrf" value="${csrf}">`;
  const done = req.query.get("view")==="reviewed";
  const n = pageNumber(req);
  const url = (p: number, history=done)=>`${path}?view=${history?"reviewed":"pending"}&page=${p}`;
  const input = (i: number): Rating=>({rating:form?.get("rating"+i) as Rating["rating"],correction:form?.get("correction"+i)??""});
  let error = "";
  if (form) {
    if (form.get("csrf")!==csrf) return textRes("Reload this page.",403);
    if (form.has("logout")) return redirect(path,{...headers,"set-cookie":cookie(0)});
    try {
      await reviews.vote(a,form.get("id")??"",Number(form.get("revision")??-1),form.get("verdict")??"",
        form.get("size")==="2"?[input(0),input(1)]:[input(0)],form.get("note")??"");
      return redirect(url(n)+"&saved=1",headers);
    } catch(e) {
      if (!(e instanceof ExampleError)) throw e;
      error=e.message;
    }
  }
  const {total,reviewed,count,position,item} = await reviews.assignment(a,done,n);
  const retry = item && form?.get("id")===item.id && form.get("revision")===String(item.revision);
  const body = html`<div class="feedback reviewer">
    <div class="bar"><h1 class="grow">${a.title}</h1><span class="muted">${a.name}</span>
      <form method="post">${field}<button class="btn" name="logout">Sign out</button></form></div>
    <div class="bar"><div class="example-tabs">
      <a href="${url(1,false)}" class="${done?"":"active"}">To review <b>${total-reviewed}</b></a>
      <a href="${url(1,true)}" class="${done?"active":""}">Reviewed <b>${reviewed}</b></a></div>
      <div class="grow"></div>${total>0 && html`<div class="feedback-progress"><progress value="${reviewed}" max="${total}" aria-label="Reviewed"></progress>${reviewed} of ${total} reviewed</div>`}</div>
    ${!item ? html`<div class="empty">${done?"No reviews yet.":"All caught up."}</div>` : html`
      <div class="feedback-prompt"><div class="muted">Question</div><div class="feedback-text" dir="auto">${item.question}</div></div>
      <form method="post" action="${url(position)}">${field}
        <input type="hidden" name="id" value="${item.id}"><input type="hidden" name="revision" value="${item.revision}">
        <input type="hidden" name="size" value="${item.replies.length}">
        ${item.decision ? html`<div class="example">${item.replies.map(text=>html`<p class="reply">${text}</p>`)}
          ${summary(item.ratings)}<p>${item.note}</p><p>Review closed · ${item.verdict}</p></div>` : html`
          ${replyCards(item.replies.map(text=>({text})),retry?item.replies.map((_,i)=>input(i)):item.ratings,false,true)}
          <label class="review-note">Note for the organizer<textarea name="note" dir="auto" rows="2" maxlength="2000"
            placeholder="Explain a concern or your reasoning. Leave out personal details.">${retry?form?.get("note"):item.note}</textarea></label>
          ${item.verdict && item.verdict!=="rated" && html`<p>Saved as ${item.verdict==="unsafe"?"a safety flag":"not sure"}.</p>`}
          <div class="bar"><button class="btn primary" name="verdict" value="rated">${icon("check")} ${done?"Update ratings":"Save ratings"}</button>
            <button class="btn" name="verdict" value="unsure">Not sure</button>
            <button class="btn danger" name="verdict" value="unsafe">${icon("alert")} Flag risk</button></div>
          <p class="muted feedback-note">Not sure and Flag risk save the note without ratings. A risk flag blocks approval. Saving never contacts customers.</p>`}
        <div class="feedback-pager">${position>1 && html`<a class="btn" href="${url(position-1)}">Previous</a>`}
          <span class="muted">${position} / ${count}</span>
          ${position<count && html`<a class="btn" href="${url(position+1)}">${done?"Next":"Skip"}</a>`}</div>
      </form>`}</div>`;
  return htmlRes(page({title:"Review",slug,tenantName:t.name,tab:"review",body,
    flash:error?{text:error,bad:true}:req.query.has("saved")?{text:"Review saved."}:undefined}),error?422:200,headers);
}
