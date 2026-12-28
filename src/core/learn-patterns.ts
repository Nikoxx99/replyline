import { createHash } from "node:crypto";
import { query } from "./db.js";
import { ExampleError, maskExample } from "./examples.js";
import type { Rating } from "./rubric.js";
import { stripAccents } from "./flows.js";
import type { Proposal } from "./learn.js";
import { outcomeFailures, OUTCOME_REASONS } from "./outcomes.js";
import type { Tenant } from "./tenants.js";

export const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const normalize = (s: string) => stripAccents(s.normalize("NFKC")).trim().replace(/\s+/gu, " ");

// Do not copy partial identifiers or masked examples into knowledge. Names and sensitive
// facts still need a human check. No conversation text, notes, labels or reviewer IDs enter Learn.
export function reusable(text: string) {
  const value = text.trim().normalize("NFKC");
  if (!value || value.length > 2000 || /[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\r\t]/g, ""))) return "";
  // Screen the rest of the text normally even when a marked price has five or more digits.
  const screened = value
    .replace(/(?:[$€£]|\b(?:COP|USD|EUR)\b)\s*(?:\d{1,3}(?:[.,]\d{3}){1,2}|\d{1,8})(?:[.,]\d{2})?(?!\d|[.,]\d)/giu, "amount")
    .replace(/(?<![\w.,#])(?:\d{1,3}(?:[.,]\d{3}){1,2}|\d{1,8})(?:[.,]\d{2})?\s*(?:pesos|COP|USD|EUR|euros|dollars)\b/giu, "amount");
  if (maskExample(screened) !== screened || /@|\[(email|number|link|phone|name|address)\]|\b\w+\.[a-z]{2,}\b|(?:\d[\s._/-]*){5}|#\d|(?:\p{L}+\d+){2}/iu.test(screened)) return "";
  if (/\b(?:my name is|i am called|me llamo|mi nombre es|dear|mr|mrs|ms|sr|sra|dr)\b/iu.test(value)) return "";
  if (/\b(?:[Pp]atient|[Pp]aciente|[Hh]i|[Hh]ello|[Hh]ola)[,:]?\s+\p{Lu}\p{Ll}+/u.test(value)) return "";
  return value;
}

export type LearnSource = "review" | "comparison" | "bot" | "outcome";
type Evidence = { source: LearnSource; question: string; answer: string };
export type Pattern = Evidence & {
  id: string; count: number; similar: Evidence[]; goal?: string; reason?: string; title: string;
  days?: number; needsRewrite?: boolean;
  proposal?: Pick<Proposal,"id" | "status">;
};
type Review = {
  source: LearnSource | "draft"; question: string | null; ratings: Rating[]; replies: string[] | null;
};

// A case sent to specialists leaves the ordinary queue, including while flagged or excluded.
// The selected assessment replaces the original. A second round cannot double-count the case.
async function evidence(t: Tenant) {
  const { rows } = await query<Review>(`
    (SELECT 'review' AS source,approved.question,approved.ratings,approved.replies FROM (
     SELECT DISTINCT ON (c.source,c.source_id) c.id,c.question,v.ratings,c.replies
     FROM review_cases c JOIN review_votes v ON v.tenant_id=$1 AND v.round_id=c.round_id
       AND v.case_id=c.id AND v.reviewer_id=c.selected
     WHERE c.tenant_id=$1 AND c.decision='approved' AND v.verdict='rated'
       AND ($2 OR c.source='comparisons')
     ORDER BY c.source,c.source_id,c.id DESC) approved
     ORDER BY approved.id DESC LIMIT 500)
    UNION ALL
    (SELECT CASE WHEN f.message_id IS NULL THEN 'comparison' ELSE 'bot' END,f.question,f.ratings,
       ARRAY(SELECT candidate->>'text' FROM jsonb_array_elements(f.candidates) candidate)
     FROM reply_feedback f
     WHERE f.tenant_id=$1 AND f.ratings IS NOT NULL AND ($2 OR f.message_id IS NULL)
       AND NOT EXISTS (SELECT 1 FROM review_cases c WHERE c.tenant_id=$1
         AND c.source=CASE WHEN f.message_id IS NULL THEN 'comparisons' ELSE 'bot' END
         AND c.source_id=coalesce(f.message_id,f.id))
     ORDER BY f.reviewed_at DESC,f.id DESC LIMIT 500)
    UNION ALL
    (SELECT 'draft',(SELECT string_agg(m.content, E'\n' ORDER BY m.id) FROM messages m
         WHERE m.tenant_id=$1 AND m.conversation_id=d.conversation_id AND m.id=ANY(d.reply_to_ids)),d.ratings,
       ARRAY(SELECT candidate->>'text' FROM jsonb_array_elements(d.candidates) candidate)
     FROM reply_drafts d WHERE d.tenant_id=$1 AND d.ratings IS NOT NULL AND $2
       AND NOT EXISTS (SELECT 1 FROM review_cases c WHERE c.tenant_id=$1 AND c.source='drafts' AND c.source_id=d.id)
     ORDER BY d.reviewed_at DESC,d.id DESC LIMIT 500)`, [t.id, t.settings.review_replies === true]);

  let needsRewrite = 0;
  const examples = rows.flatMap(({ source, question, ratings, replies }) => {
    const rewrite = ratings.find(r => r.rating === "corrected")?.correction;
    if (!rewrite && !ratings.some(r => r.rating === "bad")) return [];
    const preferred = replies?.[ratings.findIndex(r => r.rating === "good")];
    const q = reusable(question ?? ""), answer = reusable(rewrite ?? preferred ?? "");
    if (source === "bot" && !answer) needsRewrite++;
    return q || answer ? [{ source: source === "draft" ? "bot" as const : source, question: q, answer }] : [];
  });
  return {examples,needsRewrite};
}

const stop = new Set("what when where how can could would does are the our with you your for and about please qué que como cuando donde cual los las del para con una puedo".split(" "));
function terms(s: string) {
  const words = normalize(s).match(/[\p{L}\p{N}]+/gu) ?? [];
  const useful = words.filter(w => w.length > 2 && !stop.has(w));
  return new Set((useful.length ? useful : words).slice(0, 32));
}

// Compare against the first example, so a chain of weak overlaps cannot merge unrelated topics.
function cluster(rows: Evidence[], tenant: string) {
  const groups: Pattern[] = [];
  const index = new Map<string, Set<number>>(), keys: Set<string>[] = [];
  for (const row of rows) {
    const title = row.question || row.answer;
    const tokens = terms(title);
    if (!tokens.size) continue;
    const matches = new Map<number,number>();
    for (const word of tokens) {
      for (const i of index.get(word) ?? []) matches.set(i, (matches.get(i) ?? 0) + 1);
    }
    let best = -1, score = 0;
    for (const [i, overlap] of matches) {
      const ratio = 2 * overlap / (tokens.size + keys[i].size);
      if (ratio >= 0.66 && ratio > score) { score = ratio; best = i; }
    }
    if (best >= 0) {
      const group = groups[best];
      group.count++;
      if (!group.answer && row.answer) group.answer = row.answer;
      if (group.similar.length < 5) group.similar.push(row);
    } else {
      const i = groups.length;
      for (const word of tokens) {
        if (!index.has(word)) index.set(word, new Set());
        index.get(word)!.add(i);
      }
      keys.push(tokens);
      groups.push({ ...row, title, id: digest(tenant, "review", normalize(title)).slice(0,16), count: 1, similar: [] });
    }
  }
  return groups;
}

export async function learnPatterns(t: Tenant, period = 30): Promise<Pattern[]> {
  const days = [7,30,90].includes(period) ? period : 30;
  const [{examples,needsRewrite}, failures] = await Promise.all([evidence(t), outcomeFailures(t.id, days, 100)]);
  const groups = cluster(examples, t.id);
  if (needsRewrite) groups.push({
    id: "rewrite", source: "bot", count: needsRewrite, needsRewrite: true,
    title: "Bot replies that need a rewrite", question:"", answer:"", similar:[],
  });
  for (const { goal, reason, name, count } of failures) {
    if (!Object.hasOwn(OUTCOME_REASONS, reason)) continue;
    groups.push({
      source: "outcome", id: digest(t.id, "outcome", goal, reason).slice(0,16), goal, reason,
      title: `${name} · ${OUTCOME_REASONS[reason]}`, count, days,
      question: "", answer: "", similar: [],
    });
  }
  if (groups.length) {
    const {rows} = await query<{pattern_id: string; id: string; status: Proposal["status"]}>(`
      SELECT link.pattern_id,p.id,p.status FROM learn_pattern_proposals link
      JOIN learn_proposals p ON p.tenant_id=link.tenant_id AND p.id=link.proposal_id
      WHERE link.tenant_id=$1 AND link.pattern_id=ANY($2::text[])`, [t.id,groups.map(g=>g.id)]);
    const byPattern = new Map(rows.map(({pattern_id,...p}) => [pattern_id,p]));
    for (const g of groups) g.proposal = byPattern.get(g.id);
  }
  return groups.sort((a,b) => b.count - a.count || a.id.localeCompare(b.id));
}

export function findPattern(groups: Pattern[], id: string) {
  const group = groups.find(g => g.id === id);
  if (group?.needsRewrite) throw new ExampleError("Add a general correction in Feedback before creating a proposal.");
  if (!group) throw new ExampleError("This pattern is no longer available. Choose a recent pattern.");
  return group;
}
