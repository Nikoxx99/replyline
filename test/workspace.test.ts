import "./env.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../src/channels/webhook.js";
import { channelConversation } from "../src/channels/api.js";
import { createTenant, getTenant, rotatePanelToken, updateSettings } from "../src/core/tenants.js";
import { migrate, query, closeDb } from "../src/core/db.js";
import { logEvent } from "../src/core/conversations.js";
import { saveGoal, recordOutcome } from "../src/core/outcomes.js";
import { learnPatterns } from "../src/core/learn-patterns.js";
import { propose, checkProposal } from "../src/core/learn.js";
import { localActivity, recordActivity, shareReport, tenantActivity } from "../src/cli/adoption.js";

after(closeDb);

test("opt-in local activity only records command and day, counts distinct UTC weeks", async () => {
  const dir = await mkdtemp(join(tmpdir(),"rl-usage-"));
  try {
    const file = join(dir,"activity");
    await recordActivity("check",file);
    assert.match(await readFile(file,"utf8"),/^\d{4}-\d\d-\d\d check\n$/);
    await writeFile(file,"2026-12-01 check\n2026-12-31 check\n2026-12-20 studio\n2026-12-21 check\n2026-12-22 check\n");
    assert.deepEqual(await localActivity(file,new Date("2026-12-30T00:10Z")), {studios:1,checks:2,active_weeks:2});
    const calls: unknown[] = [];
    const post = async (url: any, init?: RequestInit) => { calls.push([String(url),init?.body,init?.redirect]); return new Response("ok"); };
    await assert.rejects(shareReport("{}", "http://example.org",post));
    await shareReport("{}", "https://example.org",post);
    assert.deepEqual(calls,[["https://example.org/","{}","error"]]);
  } finally { await rm(dir,{recursive:true}); }
});

test("Inbox isolates conversations, masks previews, and hands HTTP chats to people and back", async () => {
  await migrate();
  const slug = "inbox-" + Date.now();
  const t = await createTenant({slug, name:"Tide & Timber · Support", chatwootUrl:"https://desk.example.org",accountId:42});
  const other = await createTenant({slug:slug+"-b",name:"Other workspace"});
  try {
    const app = createApp(), path = "/panel/"+slug+"/inbox";
    const headers = { cookie:"rl_panel="+await rotatePanelToken(slug) };
    const load = async () => (await app.request(path,{headers})).text();
    assert.equal((await app.request(path)).status,401);
    assert.match(await load(),/Conversations appear here/);
    const conv = await channelConversation(t.id,"outside");
    const foreign = await channelConversation(other.id,"outside");
    await logEvent(other.id,foreign.conversation_id,"answered",{question:"private"});
    await logEvent(t.id,42,"handoff",{category:"asked_for_human",question:"Can a person help?"});
    await logEvent(t.id,conv.conversation_id,"answered",{question:"Where is my order? customer@example.org <script>"});
    assert.doesNotMatch(await load(),/Where is my order/);
    await updateSettings(slug,{review_replies:true});
    const body = await load();
    assert.match(body,/Where is my order\? \[email\] &lt;script&gt;/);
    assert.match(body,/desk.example.org\/app\/accounts\/42\/conversations\/42/);
    assert.match(body,new RegExp("outcomes\\?conversation="+conv.conversation_id));
    assert.match(body,/HTTP <bdi>outside<\/bdi>/);
    assert.doesNotMatch(body,/private|customer@example.org/);
    await saveGoal(t.id,{goal:"paid",name:"Order paid",active:true});
    assert.match(await (await app.request("/panel/"+slug+"/outcomes?conversation="+conv.conversation_id,{headers})).text(),
      /App conversation <bdi>outside<\/bdi>/);
    await query("INSERT INTO messages(tenant_id,conversation_id,role,content) VALUES ($1,42,'customer','How long does shipping take?')",[t.id]);
    await recordOutcome(t.id,{id:"order",conversation_id:42,goal:"paid",status:"failure",reason:"missing_info",human_minutes:4});
    const refreshed = await getTenant(slug);
    const [group] = await learnPatterns(refreshed);
    const proposal = await propose(refreshed,group.id,{reviewed:true,question:"When do orders ship?",answer:"Orders ship on Monday.",include:"Monday"});
    assert.equal((await checkProposal(refreshed,proposal.id)).status,"passed");
    const preview = process.env.WORKSPACE_PREVIEW_DIR;
    for (const section of ["inbox","outcomes?conversation=42","learn?id="+proposal.id]) {
      const response = await app.request("/panel/"+slug+"/"+section,{headers});
      assert.equal(response.status,200);
      const html = await response.text();
      assert.match(html,/Order paid|Orders ship on Monday/);
      if (preview) await writeFile(join(preview,section.split("?")[0]+".html"),
        html.replace(/name="csrf" value="[^"]+"/g,'name="csrf" value=""'));
    }
    const post = (source:string,owner:string,id=conv.conversation_id) => app.request(path,{method:"POST",headers,
      body:new URLSearchParams({owner,conversation:String(id),csrf:source.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "",
        revision:source.match(/name="revision" value="([^"]+)"/)?.[1] ?? ""}).toString()});
    assert.equal((await post("","human")).status,403);
    const stale = await post(body,"human",foreign.conversation_id);
    assert.equal(stale.status,409);
    assert.match(await stale.text(),/Review the updated inbox/);
    assert.equal((await post(body,"human")).status,302);
    assert.equal((await post(body,"human")).status,409);
    const current = await load();
    assert.match(current,/Resume bot/);
    assert.equal((await post(current,"bot")).status,302);
    assert.match(await load(),/Take over/);
    const stats = await tenantActivity(slug,"2000-01-01T00:00Z","2100-01-01T00:00Z");
    assert.equal(stats.conversations,2);
    assert.doesNotMatch(JSON.stringify(stats),new RegExp(t.id+"|customer|"+slug));
    for (const ref of ["+12025550184","buyer@example.org"]) {
      const c = await channelConversation(t.id,ref);
      await logEvent(t.id,c.conversation_id,"answered",{});
      const outcome = await app.request("/panel/"+slug+"/outcomes?conversation="+c.conversation_id,{headers});
      for (const page of [await load(),await outcome.text()]) {
        assert.ok(!page.includes(ref));
        assert.ok(page.includes("· #"+Math.abs(c.conversation_id)));
      }
    }

    // Pagination and handoffs filter across >25 conversations.
    for (let i = 100; i < 128; i++) {
      await logEvent(t.id, i, i % 10 === 0 ? "handoff" : "answered", { question: `Q${i}`, category: "asked_for_human" });
    }
    const page1 = await (await app.request(path + "?view=all&page=1", { headers })).text();
    const page2 = await (await app.request(path + "?view=all&page=2", { headers })).text();
    const handoffs = await (await app.request(path + "?view=handoffs&page=1", { headers })).text();
    assert.match(page1, /Chatwoot #127/);
    assert.match(page1, /page=2/);
    assert.match(page2, /Chatwoot #100/);
    assert.match(handoffs, /Chatwoot #120/);
    assert.doesNotMatch(handoffs, /Chatwoot #127/);
  } finally { await query("DELETE FROM tenants WHERE id IN ($1,$2)", [t.id,other.id]); }
});
