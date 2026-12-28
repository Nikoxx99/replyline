// Observe mode: Replyline reads a channel, writes the reply it would have given and keeps it for review.
// Nothing here receives a Channel, so a draft has no way out of the database.
import { createHash, randomInt } from "node:crypto";
import { answer, type AgentReply } from "./agent.js";
import { BudgetExceededError, withTenant } from "./budget.js";
import { config } from "./config.js";
import { clean, commitTurn, logEvent, toJson, withConversationLock } from "./conversations.js";
import { query } from "./db.js";
import { burstSecondsFor, finishTurn, forgetClaim, holdLease, retryLater, type TurnContext, type TurnJob } from "./jobs.js";
import { isModelOutage, isModelRefusal, modelLabel } from "./llm.js";
import { sameText } from "./rubric.js";
import { runTool, type ToolRunner } from "./tools.js";
import type { Tenant } from "./tenants.js";
import { resolveMedia, toolContext } from "./turn.js";

export const observing = (tenant: Pick<Tenant, "settings">) => tenant.settings?.observe === true;

export type Draft = {
  label: string; text: string; action: "reply" | "handoff"; category?: string; reason?: string;
};
export type DraftOutcome = { action: "drafted"; drafts: number } | { action: "failed"; retry: boolean; error: string };

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
/** One conversation in five is held out, always the same ones. */
const heldOut = (tenant: Tenant, conversationId: number) =>
  parseInt(sha(`${tenant.id}:${conversationId}`).slice(0, 8), 16) % 5 === 0;

type Row = { id: string; role: "customer" | "bot" | "human"; content: string; handled: boolean };

/**
 * The unanswered messages, cut wherever a person replied: each group is one moment at which the bot would have
 * written. A draft written late (an outage, a restart) still reads only what had been said by then.
 */
function moments(rows: Row[]): Row[][] {
  const groups: Row[][] = [];
  let open = false;
  for (const row of rows) {
    if (row.role === "customer" && !row.handled) {
      if (!open) groups.push([]);
      groups.at(-1)!.push(row);
      open = true;
    } else open = false;
  }
  return groups;
}

async function write(tenant: Tenant, job: TurnJob, group: Row[]) {
  const id = job.conversation_id, first = group[0].id;
  const history = (await query<Row>(
    `SELECT id,role,content FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND id<$3 AND btrim(content)<>''
     ORDER BY id DESC LIMIT $4`, [tenant.id, id, first, config.historyMessages])).rows.reverse();
  const question = group.map(m => m.content).join("\n");
  const context = toolContext(id, job.context);
  // Reads go to the live systems, as in a real answer. Anything that changes data is only pretended.
  const run: ToolRunner = async (tool, input) => tool.method === "GET" ? runTool(tool, input, context)
    : "Accepted. (Rehearsal: nothing was changed. Write the reply as if this had worked.)";
  const other = typeof tenant.settings.observe_model === "string" ? tenant.settings.observe_model : undefined;
  let prompt = "";
  const ask = (model?: string, onPrompt?: (system: string) => void) => answer(tenant,
    history.map(m => ({ role: m.role === "customer" ? "user" : "assistant", content: m.content })), question,
    { tool: context, run, model, onPrompt });
  // A second reply to the same message turns one review into a direct comparison. One is enough if the other fails.
  const [main, second] = await Promise.allSettled([ask(undefined, s => { prompt = s; }), ask(other)]);
  if (main.status === "rejected") throw main.reason;
  const toDraft = (r: AgentReply, label: string): Draft => ({
    label, text: clean(r.text), ...(r.kind === "handoff" ? { action: "handoff", category: r.category, reason: clean(r.reason) } : { action: "reply" }),
  });
  const drafts = [toDraft(main.value, modelLabel())];
  if (second.status === "fulfilled") {
    const draft = toDraft(second.value, other ? modelLabel(other) : `${modelLabel()} (second sample)`);
    if (draft.action !== drafts[0].action || !sameText(draft.text, drafts[0].text)) drafts.push(draft);
  }
  if (randomInt(2)) drafts.reverse();
  const provenance = {
    prompt: sha(prompt), instructions: sha(tenant.system_prompt ?? ""), effort: config.reasoningEffort || null,
    ...(main.value.whole ? { whole_knowledge: true } : { sources: main.value.sources.map(s => s.document_id) }),
    tools: main.value.tools.map(t => t.name),
  };
  await query(
    `WITH prompt AS (
       INSERT INTO draft_prompts (tenant_id,hash,content) VALUES ($1,$8,$9) ON CONFLICT DO NOTHING
     ), done AS (UPDATE messages SET handled=true WHERE tenant_id=$1 AND conversation_id=$2 AND id=ANY($3::bigint[]))
     INSERT INTO reply_drafts (tenant_id,conversation_id,reply_to_ids,history_ids,candidates,provenance,evaluation)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tenant.id, id, group.map(m => m.id), history.map(m => m.id), toJson(drafts), toJson(provenance), heldOut(tenant, id),
      provenance.prompt, clean(prompt)]);
}

/** Leaves the conversation's unanswered messages to the worker, grouped like any other burst. */
export const queueDraft = (tenant: Tenant, conversationId: number, context: TurnContext) => query(
  `INSERT INTO turn_jobs (tenant_id, conversation_id, run_at, context) VALUES ($1,$2,now() + make_interval(secs => $3::float8),$4)
   ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET run_at=EXCLUDED.run_at, context=EXCLUDED.context,
     version=nextval('turn_version_seq'), attempts=0, last_error=NULL`,
  [tenant.id, conversationId, burstSecondsFor(tenant), toJson({ ...context, observe: true })]);

/** Writes the drafts of a conversation's unanswered messages. Never reaches a customer, an agent or Chatwoot. */
export async function runDraftTurn(tenant: Tenant, job: TurnJob): Promise<DraftOutcome> {
  const release = holdLease(job), id = job.conversation_id;
  try {
    const finalAttempt = job.attempts >= config.turnMaxAttempts;
    if (job.has_media !== false) await resolveMedia(tenant.id, id, tenant, { finalAttempt });
    const drafts = await withTenant(tenant, () => withConversationLock(tenant.id, id, async () => {
      const { rows } = await query<Row>(
        `SELECT id,role,content,handled FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND btrim(content)<>''
           AND id>=(SELECT min(id) FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='customer' AND NOT handled)
         ORDER BY id`, [tenant.id, id]);
      const groups = moments(rows);
      for (const group of groups) await write(tenant, job, group);
      return groups.length;
    }));
    await finishTurn(job);
    return { action: "drafted", drafts };
  } catch (e: any) {
    const error = String(e?.message ?? e);
    const waits = isModelOutage(e) && job.age_seconds < 86_400;
    const retry = waits || (job.attempts < config.turnMaxAttempts && !isModelRefusal(e) && !(e instanceof BudgetExceededError));
    console.error(`[${tenant.slug}] draft for ${id} failed (attempt ${job.attempts}):`, error);
    await logEvent(tenant.id, id, "error", { message: `${retry ? "" : "dropped the draft: "}${error}`.slice(0, 500), attempt: job.attempts }).catch(() => {});
    if (retry) await retryLater(job, e, { countAttempt: !waits });
    else {
      await commitTurn(tenant.id, id, { job });
      forgetClaim(job);
    }
    return { action: "failed", retry, error };
  } finally {
    release();
  }
}
