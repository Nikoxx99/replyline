// Tests without a database: pure pieces of the agent, ingest, tools, evals and encryption.
import "./env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chunkText } from "../src/core/knowledge.js";
import { parseHandoff } from "../src/core/agent.js";
import { grade, parseCasesFile } from "../src/core/evals.js";
import { htmlToText, loadFile, parseMarkdown } from "../src/core/ingest.js";
import { parseParam, parseHeader, maskHeaders } from "../src/core/tools.js";
import { audioSeconds } from "../src/core/llm.js";
import { redact } from "../src/core/learning.js";
import {
  decryptSecret, encryptSecret, formatPublicKey, generateKey, isEncrypted, parsePrivateKey, parsePublicKey,
} from "../src/core/secrets.js";

test("the CLI reports the version of the package", () => {
  assert.match(readFileSync("src/cli/index.ts", "utf8"), new RegExp(`VERSION = "${JSON.parse(readFileSync("package.json", "utf8")).version}"`));
});

test("measures an audio file when the provider does not say how long it is", () => {
  // One Ogg page: "OggS", version, flags, the position in samples, and the rest of its 27-byte header.
  const page = (samples: number, body: Buffer) => { const h = Buffer.alloc(27); h.write("OggS"); h.writeBigInt64LE(BigInt(samples), 6); return Buffer.concat([h, body]); };
  const head = Buffer.alloc(19); head.write("OpusHead"); head.writeUInt16LE(312, 10);
  assert.equal(audioSeconds(Buffer.concat([page(0, head), page(48_000 * 7 + 312, Buffer.alloc(500))])), 7);
  const wav = Buffer.alloc(44 + 32_000 * 3); wav.write("RIFF"); wav.writeUInt32LE(32_000, 28);
  assert.equal(audioSeconds(wav), 3);
  assert.equal(audioSeconds(Buffer.alloc(80_000)), 10);
  assert.ok(audioSeconds(Buffer.from("OggS")) < 1, "a cut file does not fail");
});

test("splits long texts into overlapping chunks", () => {
  const text = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} ${"word ".repeat(20)}`).join("\n\n");
  const chunks = chunkText(text, 500, 100);
  assert.ok(chunks.length > 5);
  assert.ok(chunks.every((c) => c.length <= 750));
});

test("reads the handoff mark with its category and customer message", () => {
  assert.deepEqual(parseHandoff("HANDOFF: [complaint] double charge"), { category: "complaint", reason: "double charge" });
  assert.deepEqual(parseHandoff("HANDOFF: [No info] I don't know"), { category: "no_info", reason: "I don't know" });
  assert.deepEqual(parseHandoff("**HANDOFF: asked_for_human**  \nSomeone will write to you."), { category: "asked_for_human", reason: "no reason given", message: "Someone will write to you." });
  assert.deepEqual(parseHandoff("HANDOFF: the customer wants a person"), { category: "other", reason: "the customer wants a person" });
  assert.deepEqual(parseHandoff("HANDOFF: [payment] refund request\nTe paso con una persona del equipo."),
    { category: "payment", reason: "refund request", message: "Te paso con una persona del equipo." });
  assert.deepEqual(parseHandoff("HANDOFF: no_info <not in the context>\nUn asesor te ayuda."),
    { category: "no_info", reason: "not in the context", message: "Un asesor te ayuda." });
  assert.deepEqual(parseHandoff("HANDOFF: complaint"), { category: "complaint", reason: "no reason given" });
  assert.equal(parseHandoff("Sure, shipping costs $8. HANDOFF: not needed"), null);
});

test("grades eval answers", () => {
  const base = { expect: "answer" as const, must_include: ["$8", "24 hours"], must_not_include: ["free"], expected_source: "Shipping and delivery" };
  const ok = grade(base, { kind: "answer", text: "It arrives in 24 HOURS and costs $8", sources: [{ document_id: "abc", title: "Shipping and delivery" }] });
  assert.deepEqual(ok, []);
  const bad = grade(base, { kind: "answer", text: "It's free", sources: [] });
  assert.equal(bad.length, 4);
  assert.deepEqual(grade({ ...base, expect: "handoff", must_include: [], expected_source: null }, { kind: "answer", text: "x", sources: [] }),
    ["should have handed off but answered"]);
});

test("reads evals from JSON", () => {
  const cases = parseCasesFile(JSON.stringify([{ question: "Do you ship?", must_include: ["ship"], source: "Shipping" }, { question: "I want a refund", expect: "handoff" }]));
  assert.equal(cases[0].expect, "answer");
  assert.equal(cases[0].expectedSource, "Shipping");
  assert.equal(cases[1].expect, "handoff");
  assert.throws(() => parseCasesFile(JSON.stringify([{ question: "x", expect: "human" }])), /answer or handoff/);
});

test("turns HTML into structured text", () => {
  const r = htmlToText(`<html><head><title>Store</title></head><body><nav>Menu</nav><main><h1>Shipping</h1>
    <p>Orders arrive in <b>24 hours</b>.</p><ul><li>Boston</li><li>Denver</li></ul><script>alert(1)</script></main><footer>foot</footer></body></html>`);
  assert.equal(r.title, "Shipping");
  assert.match(r.content, /# Shipping/);
  assert.match(r.content, /- Boston\n- Denver/);
  assert.doesNotMatch(r.content, /Menu|foot|alert/);
});

test("reads Word and PDF", async () => {
  const docx = await loadFile("test/fixtures/warranty.docx");
  assert.equal(docx.title, "Warranty");
  assert.match(docx.content, /6-month warranty/);
  const pdf = await loadFile("test/fixtures/returns.pdf");
  assert.match(pdf.content, /within 15 days/);
  assert.deepEqual(parseMarkdown("# Hello\r\n\r\nworld", "x"), { title: "Hello", content: "world" });
});

test("defines tool parameters and headers", () => {
  assert.deepEqual(parseParam("number:string:Order number"), { name: "number", type: "string", description: "Order number", required: true });
  assert.equal(parseParam("city?").required, false);
  assert.throws(() => parseParam("x:date"));
  assert.deepEqual(parseHeader("Authorization: Bearer abc:123"), ["Authorization", "Bearer abc:123"]);
  assert.deepEqual(maskHeaders({ Authorization: "Bearer secret" }), { Authorization: "Bea…" });
});

test("removes emails and phone numbers from what it learns", () => {
  assert.equal(redact("Write to ana@mail.com or call +1 312 555 1234"), "Write to [email] or call [number]");
});

test("post-quantum encryption round-trips and is bound to its key and field", () => {
  const secret = "Bearer t0k-ñ-✓";
  const value = encryptSecret(secret, "agent_tools.headers");
  assert.ok(isEncrypted(value));
  assert.ok(!value.includes("t0k"));
  assert.notEqual(encryptSecret(secret, "agent_tools.headers"), value, "every value gets a fresh encapsulation");
  assert.equal(decryptSecret(value, "agent_tools.headers"), secret);
  // A value moved to another column does not decrypt.
  assert.throws(() => decryptSecret(value, "tenants.webhook_secret"), /Could not decrypt/);
  // Nor with another key.
  const other = parsePrivateKey(generateKey());
  assert.throws(() => decryptSecret(value, "agent_tools.headers", [other]), /not the key/);
  // Tampering is detected.
  const parts = value.split(":");
  parts[5] = parts[5].slice(0, -2) + (parts[5].endsWith("AA") ? "BB" : "AA");
  assert.throws(() => decryptSecret(parts.join(":"), "agent_tools.headers"));
  // Plain text saved before encryption existed comes back as is.
  assert.equal(decryptSecret("legacy-token", "tenants.chatwoot_bot_token"), "legacy-token");
});

test("encrypts with the public key alone", () => {
  const key = generateKey();
  const priv = parsePrivateKey(key);
  const pub = parsePublicKey(formatPublicKey(priv.public));
  const value = encryptSecret("hello", "tenants.webhook_secret", pub);
  assert.equal(decryptSecret(value, "tenants.webhook_secret", [priv]), "hello");
  assert.throws(() => parsePrivateKey("rlsk1_short"), /key/i);
});
