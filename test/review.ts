// Reviews for tests, as the panel's form supplies them.
import { DIMENSIONS, type ReviewInput } from "../src/core/rubric.js";

/** One overall score per reply; every dimension gets the same score. The better reply wins by the gap. */
export function review(scores: number[], extra: Partial<ReviewInput> = {}): ReviewInput {
  return {
    replies: scores.map(score => ({
      score: String(score), scores: Object.fromEntries(DIMENSIONS.map(([d]) => [d, String(score)])), issues: score < 3 ? ["wrong"] : [],
    })),
    action: "reply",
    ...(scores.length === 2 ? { preference: String(Math.max(-3, Math.min(3, scores[0] - scores[1]))) } : {}),
    ...extra,
  };
}

/** The same review as form fields. */
export function fieldsOf(input: ReviewInput): Record<string, string> {
  const fields: Record<string, string> = { size: String(input.replies.length), action: input.action ?? "" };
  input.replies.forEach((r, i) => {
    if (r.score) fields[`score${i}`] = r.score;
    for (const [d, v] of Object.entries(r.scores)) fields[`${d}${i}`] = v;
    if (r.issues[0]) fields[`issue${i}`] = r.issues[0];
  });
  for (const [key, value] of [["preference", input.preference], ["ideal", input.ideal], ["reason", input.reason], ["seconds", input.seconds]] as const)
    if (value) fields[key] = value;
  return fields;
}
