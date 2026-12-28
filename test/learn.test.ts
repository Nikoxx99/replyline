import "./env.js";
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { closeDb, migrate, query } from "../src/core/db.js";
import { learnPatterns, reusable } from "../src/core/learn-patterns.js";
import { checkProposal, proposal, proposals, propose, publishProposal, rejectProposal, revise } from "../src/core/learn.js";
import { createTenant, rotatePanelToken, updateSettings, type Tenant } from "../src/core/tenants.js";
import { importComparisons, items, rateReply } from "../src/core/feedback.js";
import { access, addCases, createRound, decide, invite, results, vote } from "../src/core/reviews.js";
import { saveMessage } from "../src/core/conversations.js";
import { recordOutcome, saveGoal } from "../src/core/outcomes.js";
import { addDocument, listDocuments } from "../src/core/knowledge.js";
import { listCases, runEvals } from "../src/core/evals.js";
import { createHttpApp } from "../src/channels/http.js";
import { handlePanelRoute } from "../src/panel/panel.js";

test("business names, locations, marked prices and general policies survive privacy checks", () => {
  for (const text of ["Harbor Cycles accepts Apple Pay.", "Visit Buenos Aires.", "El precio es $50.000 COP.",
    "La consulta cuesta 80.000 pesos.", "El total es 120000 COP.", "The plan costs $150.00 per month.",
    "Hello there, bookings open today.", "El paciente debe llegar temprano."]) assert.equal(reusable(text), text);
  for (const text of ["Hola Juan.", "Patient Mary", "La cita cuesta $50.000, llama al 3001234567",
    "My name is John.", "Call 1234567", "See [email]"]) assert.equal(reusable(text), "");
});
import { monthUsage } from "../src/core/budget.js";

const tenants: string[] = [];
before(async () => { await migrate(); });
after(async () => {
  await query("DELETE FROM tenants WHERE id=ANY($1::uuid[])",[tenants]);
  await closeDb();
});
async function shop() {
  const t = await createTenant({slug:"learn-"+randomUUID(),name:"Demo shop"});
  tenants.push(t.id);
  return t;
}
async function comparison(t: Tenant, question = "When does shipping start?", correction = "Shipping starts on Monday.") {
  await importComparisons(t.id,[{question,candidates:[{label:"A",text:"Do not reuse me."},{label:"B",text:"Do not copy me."}]}]);
  const [row] = await items(t.id,"comparisons",false,0,1);
  await rateReply(t.id,"comparisons",row.id,0,[{rating:"corrected",correction},{rating:"bad"}]);
  return row;
}
const reviewed = {reviewed:true,include:"Monday"};

test("patterns group similar mistakes without reading conversations or copying identifiers", async () => {
  const t = await shop(), other = await shop();
  await comparison(t);
  await comparison(t,"What time does shipping start?");
  await comparison(t,"Send me the schedule at private@example.org","Hi Mary, call 123456789.");
  const bot = await saveMessage(t.id,{conversationId:123,role:"bot",content:"Private bot reply."});
  await rateReply(t.id,"bot",String(bot),0,[{rating:"corrected",correction:"Closed on weekends."}]);
  const groups = await learnPatterns(t);
  assert.equal(groups.length,1);
  assert.equal(groups[0].count,2);
  assert.equal(groups[0].similar.length,1);
  assert.doesNotMatch(JSON.stringify(groups),/Private|Mary|email|number|Do not|weekend/i);
  const enabled = await updateSettings(t.slug,{review_replies:true});
  const botGroup = (await learnPatterns(enabled)).find(g=>g.source==="bot")!;
  assert.equal(botGroup.question,"");
  assert.equal(botGroup.answer,"Closed on weekends.");
  await assert.rejects(propose(enabled,botGroup.id,{reviewed:true}),/general question/);
  const bad = await saveMessage(t.id,{conversationId:124,role:"bot",content:"Private second reply."});
  await rateReply(t.id,"bot",String(bad),0,[{rating:"bad"}]);
  const missing = (await learnPatterns(enabled)).find(g=>g.needsRewrite)!;
  assert.equal(missing.count,1);
  await assert.rejects(propose(enabled,missing.id,reviewed),/Feedback/);
  const app = createHttpApp(handlePanelRoute);
  const page = await app.request("/panel/"+t.slug+"/learn",{headers:{cookie:"rl_panel="+await rotatePanelToken(t.slug)}});
  const body = await page.text();
  assert.match(body,/feedback\?source=bot&amp;view=reviewed/);
  assert.doesNotMatch(body,/Private second/);
  assert.deepEqual(await learnPatterns(other),[]);
  await assert.rejects(propose(other,groups[0].id,reviewed),/no longer/);
});

test("only the explicitly selected specialist assessment can replace a review",async()=>{
  const t = await shop(), row = await comparison(t);
  const round = await createRound(t.id,"Fulfillment");
  await addCases(t.id,round,"comparisons",[{id:row.id,question:row.question!,replies:row.candidates.map(c=>c.text)}]);
  const r = await invite(t.id,round,"Private reviewer");
  const a = (await access(t.id,r.id,r.token))!;
  const [c] = await results(t.id,round,1);
  await vote(a,c.id,0,"rated",[{rating:"corrected",correction:"Shipping starts on Tuesday."},{rating:"bad"}],"Private comment");
  assert.deepEqual(await learnPatterns(t),[]);
  const [changed] = await results(t.id,round,1);
  await decide(t.id,round,c.id,changed.revision,r.id);
  const patterns = await learnPatterns(t);
  assert.equal(patterns.length,1);
  assert.equal(patterns[0].source,"review");
  assert.equal(patterns[0].answer,"Shipping starts on Tuesday.");
  assert.doesNotMatch(JSON.stringify(patterns),/private|monday|do not/i);
});

test("review, preview and concurrent publication create one real source and one regression case",async()=>{
  const t = await shop(), other = await shop();
  await comparison(t);
  const [group] = await learnPatterns(t);
  await assert.rejects(propose(t,group.id,{}),/Confirm/);
  await assert.rejects(propose(t,group.id,{...reviewed,question:"Call 777-777-7777"}),/general question/);
  await assert.rejects(propose(t,group.id,{...reviewed,include:"Tuesday"}),/phrase/);
  const draft = await propose(t,group.id,reviewed);
  assert.equal((await propose(t,group.id,reviewed)).id,draft.id);
  await assert.rejects(publishProposal(t,draft.id,true),/successful check/);
  await assert.rejects(checkProposal(other,draft.id),/unavailable/);
  assert.deepEqual(await proposals(other),[]);
  const pass = await checkProposal(t,draft.id);
  assert.equal(pass.status,"passed");
  assert.match(pass.preview!,/Monday/);
  assert.ok((await monthUsage(t.id)).calls>0);
  assert.deepEqual(await listDocuments(t.id),[]);
  assert.deepEqual(await listCases(t.id),[]);
  await assert.rejects(publishProposal(t,draft.id,false),/confirm/);
  await assert.rejects(publishProposal(other,draft.id,true),/unavailable/);
  await assert.rejects(rejectProposal(t,draft.id,draft.revision),/changed/);
  const [a,b] = await Promise.all([publishProposal(t,draft.id,true),publishProposal(t,draft.id,true)]);
  assert.equal(a.document_id,b.document_id);
  assert.deepEqual((await learnPatterns(t))[0].proposal,{id:draft.id,status:"published"});
  const app = createHttpApp(handlePanelRoute);
  const page = await app.request("/panel/"+t.slug+"/learn",{headers:{cookie:"rl_panel="+await rotatePanelToken(t.slug)}});
  const body = await page.text();
  assert.ok(body.includes("?id="+draft.id));
  assert.match(body,/Published/);
  assert.doesNotMatch(body,/>Propose</);
  assert.equal((await listDocuments(t.id)).length,1);
  assert.equal((await listCases(t.id)).length,1);
  assert.equal((await runEvals(t)).passed,1);
  await assert.rejects(rejectProposal(t,draft.id),/changed/);
});

test("an edit, handoff, changed knowledge or rejection blocks publication",async()=>{
  const t = await shop();
  await comparison(t);
  const [group] = await learnPatterns(t);
  const draft = await propose(t,group.id,{...reviewed,question:"Can a human check shipping?"});
  const fail = await checkProposal(t,draft.id);
  assert.equal(fail.status,"failed");
  await assert.rejects(publishProposal(t,draft.id,true),/successful check/);
  const edit = await revise(t,draft.id,fail.revision,{...reviewed,question:group.question});
  assert.equal(edit.status,"draft");
  const pass = await checkProposal(t,draft.id);
  assert.equal(pass.status,"passed");
  await addDocument(t.id,{title:"Other",content:"Another answer"});
  await assert.rejects(publishProposal(t,draft.id,true),/changed/);
  const redraft = await revise(t,draft.id,pass.revision,{...reviewed,answer:"Orders ship on Monday."});
  assert.equal(redraft.preview,null);
  await assert.rejects(publishProposal(t,draft.id,true),/successful check/);
  await rejectProposal(t,draft.id);
  assert.deepEqual((await learnPatterns(t))[0].proposal,{id:draft.id,status:"rejected"});
  await assert.rejects(checkProposal(t,draft.id),/unavailable/);
  assert.deepEqual(await listCases(t.id),[]);
});

test("an outcome link preselects only a real group, with session and CSRF protection", async()=>{
  const t = await shop();
  await saveGoal(t.id,{goal:"booking",name:"Appointment",active:true});
  await saveMessage(t.id,{conversationId:93812,role:"customer",content:"Private customer"});
  await recordOutcome(t.id,{id:"event",conversation_id:93812,goal:"booking",status:"failure",reason:"missing_info",human_minutes:1});
  const [group] = await learnPatterns(t);
  assert.doesNotMatch(JSON.stringify(group),/93812|Private|conversation/);
  const app = createHttpApp(handlePanelRoute), base = "/panel/"+t.slug+"/learn";
  const path = base+"?goal=booking&reason=missing_info";
  assert.equal((await app.request(path)).status,401);
  const headers = {cookie:"rl_panel="+await rotatePanelToken(t.slug)};
  const page = await (await app.request(path,{headers})).text();
  assert.match(page,/Appointment · Missing information/);
  const csrf = page.match(/name="csrf" value="([^"]+)"/)![1];
  const invalid = await app.request(base+"?reason=secret-name&goal=booking",{headers});
  assert.equal(invalid.status,422);
  assert.doesNotMatch(await invalid.text(),/secret-name/);
  await query("UPDATE outcomes SET updated_at=now()-interval '50 days' WHERE tenant_id=$1",[t.id]);
  assert.deepEqual(await learnPatterns(t),[]);
  for (const suffix of ["", "&days=90"]) {
    const older = await app.request(path+suffix,{headers});
    assert.match(await older.text(),/in 90 days/);
  }
  const post = (values:Record<string,string>)=>app.request(path,{method:"POST",headers,body:new URLSearchParams(values)});
  assert.equal((await post({action:"propose"})).status,403);
  const r = await post({csrf,action:"propose",pattern:group.id,days:"90",reviewed:"on",question:"When can I book?",answer:"Bookings open on Monday."});
  assert.equal(r.status,302);
  const id = new URL(r.headers.get("location")!,"http://localhost").searchParams.get("id")!;
  assert.equal((await proposal(t,id)).must_include,"Bookings open on Monday");
});
