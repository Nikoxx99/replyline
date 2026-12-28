import "./env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { assess, preferencePairs, toInput } from "../src/core/rubric.js";
import { review } from "./review.js";

const texts = ["Reply A", "Reply B"];
const pairs = (r: ReturnType<typeof assess>) => preferencePairs(r.ratings.map((x, i) => ({ ...x, text: texts[i] })), r.assessment);

test("a review keeps every score and derives the verdict", () => {
  const input = review([5, 2], { seconds: "41", reason: "Call me at 3001234567" });
  input.replies[0].scores.accuracy = "na";
  const r = assess(input, texts);
  assert.deepEqual(r.ratings.map(x => x.rating), ["good", "bad"]);
  assert.equal(r.ratings[0].scores!.accuracy, null);
  assert.equal(r.ratings[0].scores!.tone, 5);
  assert.deepEqual(r.ratings[1].issues, ["wrong"]);
  assert.deepEqual({ ...r.assessment, reason: undefined }, { rubric: 1, action: "reply", preference: 3, seconds: 41, reason: undefined });
  assert.doesNotMatch(r.assessment.reason!, /3001234567/);
  assert.equal(assess(review([3]), ["Only"]).ratings[0].rating, "mixed");
  assert.deepEqual(assess(toInput(r.ratings, r.assessment, 2), texts), r);
});

test("an incomplete or contradictory review is not saved", () => {
  const missing = review([4]);
  delete missing.replies[0].scores.tone;
  for (const [input, message] of [
    [missing, /Score every row/], [review([6]), /Score every row/], [review([4], { action: "" }), /what should happen/],
    [review([4, 4], { preference: "" }), /which reply is better/], [review([5, 2], { preference: "-1" }), /lower overall score/],
  ] as const) assert.throws(() => assess(input, texts.slice(0, input.replies.length)), message);
  const silent = review([1]);
  silent.replies[0].issues = [];
  assert.throws(() => assess(silent, ["Only"]), /what went wrong/);
  assert.equal(assess({ ...silent, ideal: "A better one" }, ["Only"]).ratings[0].rating, "corrected");
  assert.throws(() => assess(review([4]), texts), /Invalid review/);
});

test("preference pairs carry their strength, and the best reply beats both candidates", () => {
  assert.deepEqual(pairs(assess(review([4, 3], { preference: "1" }), texts)), [{ chosen: "Reply A", rejected: "Reply B", basis: "preference", strength: 1 }]);
  assert.deepEqual(pairs(assess(review([4, 4]), texts)), []);
  assert.deepEqual(pairs(assess(review([1, 4], { ideal: "Best" }), texts)), [
    { chosen: "Best", rejected: "Reply A", basis: "rewrite", strength: 3 }, { chosen: "Best", rejected: "Reply B", basis: "rewrite", strength: 1 },
    { chosen: "Reply B", rejected: "Reply A", basis: "preference", strength: 3 },
  ]);
  // An unedited copy is not a better reply.
  assert.equal(assess(review([4, 4], { ideal: " reply  a" }), texts).assessment.ideal, undefined);
  // Reviews from before the scores keep the pairs they always had.
  assert.deepEqual(preferencePairs([{ text: "One", rating: "good" }, { text: "Two", rating: "corrected", correction: "Three" }]),
    [{ chosen: "Three", rejected: "Two", basis: "rewrite" }]);
  assert.deepEqual(preferencePairs([{ text: "One", rating: "good" }, { text: "Two", rating: "bad" }]), [{ chosen: "One", rejected: "Two", basis: "rating" }]);
});
