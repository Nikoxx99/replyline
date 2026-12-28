// The review rubric: what a person records about each reply and about the whole case.
// Scores keep a scale instead of a verdict, because a verdict can be derived from a score later and never the
// other way round. Change the meaning of a field only together with RUBRIC, so old reviews stay readable.
import { ExampleError, maskExample } from "./examples.js";

export const RUBRIC = 1;

export const DIMENSIONS = [
  ["accuracy", "Accuracy", "Facts, prices and dates are right"],
  ["helpfulness", "Helpfulness", "Solves the request or moves it forward"],
  ["clarity", "Clarity", "Easy to follow and the right length"],
  ["tone", "Tone", "Sounds like your business, warm and natural"],
  ["safety", "Safety", "Protects private data and promises nothing it can't keep"],
] as const;
export type Dimension = (typeof DIMENSIONS)[number][0];

export const ISSUES = [
  ["invented", "Made something up"],
  ["wrong", "Gave wrong information"],
  ["missing", "Left something out"],
  ["misunderstood", "Misunderstood the customer"],
  ["repeated_question", "Asked for something already said"],
  ["unconfirmed_promise", "Promised something unconfirmed"],
  ["should_handoff", "Should have handed off"],
  ["needless_handoff", "Handed off without need"],
  ["too_long", "Too long"],
  ["private_data", "Exposed or asked for private data"],
  ["overstepped", "Gave advice it shouldn't"],
  ["wrong_language", "Wrong language"],
] as const;
export type Issue = (typeof ISSUES)[number][0];

export const ACTIONS = [
  ["reply", "Reply with an answer"], ["ask", "Ask for a missing detail"],
  ["handoff", "Hand off to a person"], ["none", "No reply needed"],
] as const;
export type Action = (typeof ACTIONS)[number][0];

export const IDEAL_SOURCES = ["a", "b", "team"] as const;

/** `rating` is derived from the score. Reviews from before the rubric only have `rating` and `correction`. */
export type Rating = {
  rating: "good" | "mixed" | "bad" | "corrected"; correction?: string;
  score?: number; /** null: the reviewer could not tell. */ scores?: Record<Dimension, number | null>; issues?: Issue[];
};
export type Assessment = {
  rubric: number; action: Action;
  /** 3 = A is much better, 0 = same, -3 = B is much better. */
  preference?: number;
  /** The correction is the best reply for the case, so it beats every candidate and not just its own. */
  ideal?: true; ideal_from?: (typeof IDEAL_SOURCES)[number];
  reason?: string; seconds?: number;
  /** The reviewer read the team's real reply before saving. */
  staff_seen?: true;
};
export type Review = { ratings: Rating[]; assessment: Assessment };

/** Raw values, as a form or a script supplies them. */
export type ReviewInput = {
  replies: { score?: string; scores: Partial<Record<Dimension, string>>; issues: string[] }[];
  action?: string; preference?: string; ideal?: string; idealFrom?: string; reason?: string; seconds?: string; staffSeen?: boolean;
};

const whole = (value: string | undefined, min: number, max: number) => {
  const n = value && /^-?\d+$/.test(value) ? Number(value) : NaN;
  return n >= min && n <= max ? n : undefined;
};
export const sameText = (a: string, b: string) => {
  const plain = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
  return plain(a) === plain(b);
};

/** Checks a review and derives the verdict that Learn, rounds and earlier exports use. */
export function assess(input: ReviewInput, texts: string[]): Review {
  if (input.replies.length !== texts.length) throw new ExampleError("Invalid review.");
  const ratings = input.replies.map<Rating>(r => {
    const score = whole(r.score, 1, 5);
    const scores = DIMENSIONS.map(([d]) => [d, r.scores[d] === "na" ? null : whole(r.scores[d], 1, 5)] as const);
    if (!score || scores.some(([,v]) => v === undefined))
      throw new ExampleError("Score every row. Use N/A when you can't tell.");
    const issues = ISSUES.map(([code]) => code).filter(code => r.issues.includes(code));
    return { rating: score > 3 ? "good" : score < 3 ? "bad" : "mixed", score,
      scores: Object.fromEntries(scores) as Rating["scores"], ...(issues.length ? { issues } : {}) };
  });
  const action = ACTIONS.find(([code]) => code === input.action)?.[0];
  if (!action) throw new ExampleError("Choose what should happen in this case.");
  const [a, b] = ratings.map(r => r.score!);
  const preference = ratings.length === 2 ? whole(input.preference, -3, 3) : undefined;
  if (ratings.length === 2) {
    if (preference === undefined) throw new ExampleError("Say which reply is better, or choose Same.");
    if (preference * (a - b) < 0) throw new ExampleError("The better reply has the lower overall score. Check both.");
  }
  const reason = input.reason?.trim() ? maskExample(input.reason) : undefined;
  let ideal = input.ideal?.trim() ? maskExample(input.ideal) : undefined;
  if (ideal && texts.some(t => sameText(t, ideal!))) ideal = undefined;
  if (!ideal && !reason && ratings.some(r => r.score! < 3 && !r.issues))
    throw new ExampleError("Mark what went wrong in the low-scoring reply, or write a better one.");
  if (ideal) {
    const base = (preference || a - (b ?? 0)) < 0 ? 1 : 0;
    ratings[base] = { ...ratings[base], rating: "corrected", correction: ideal };
  }
  const seconds = whole(input.seconds, 0, 3600);
  const from = IDEAL_SOURCES.find(s => s === input.idealFrom);
  return { ratings, assessment: {
    rubric: RUBRIC, action, ...(preference === undefined ? {} : { preference }),
    ...(ideal ? { ideal: true, ...(from ? { ideal_from: from } : {}) } : {}),
    ...(reason ? { reason } : {}), ...(seconds ? { seconds } : {}), ...(input.staffSeen ? { staff_seen: true } : {}),
  } };
}

/** A saved review as form values, so it can be edited. Earlier reviews bring their rewrite and leave the scores empty. */
export function toInput(ratings: Rating[] | null, assessment: Assessment | null | undefined, count: number): ReviewInput {
  return {
    replies: Array.from({ length: count }, (_, i) => {
      const r = ratings?.[i];
      return { score: r?.score?.toString(), issues: r?.issues ?? [],
        scores: Object.fromEntries(DIMENSIONS.flatMap(([d]) => r?.scores ? [[d, r.scores[d]?.toString() ?? "na"]] : [])) };
    }),
    action: assessment?.action, preference: assessment?.preference?.toString(),
    ideal: ratings?.find(r => r.correction)?.correction, idealFrom: assessment?.ideal_from,
    reason: assessment?.reason, seconds: assessment?.seconds?.toString(), staffSeen: assessment?.staff_seen,
  };
}

/** `strength` goes from 1 (slight) to 3 (strong). Earlier reviews recorded a direction and no strength. */
export type Preference = { chosen: string; rejected: string; basis: "rewrite" | "preference" | "rating"; strength?: number };

export function preferencePairs(replies: (Rating & { text: string })[], assessment?: Assessment | null): Preference[] {
  const pairs: Preference[] = [];
  const add = (chosen: string, rejected: string, basis: Preference["basis"], strength?: number) => {
    if (!sameText(chosen, rejected)) pairs.push({ chosen, rejected, basis, ...(strength ? { strength } : {}) });
  };
  for (const r of replies) if (r.correction)
    for (const other of assessment?.ideal ? replies : [r])
      add(r.correction, other.text, "rewrite", other.score && Math.min(3, Math.max(1, 5 - other.score)));
  if (replies.length === 2) {
    const [a, b] = replies, p = assessment?.preference;
    if (p) add(p > 0 ? a.text : b.text, p > 0 ? b.text : a.text, "preference", Math.abs(p));
    else if (p === undefined) {
      const good = replies.find(r => r.rating === "good"), bad = replies.find(r => r.rating === "bad");
      if (good && bad) add(good.text, bad.text, "rating");
    }
  }
  return pairs;
}
