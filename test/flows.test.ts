// Menu flows without a database: matching, extraction, templates, validation and the engine itself.
import "./env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkFlow, extract, flowJsonSchema, isCompleteReply, matchOption, render, stepFlow, type Flow, type FlowDeps, type Session } from "../src/core/flows.js";
import { parseHandoff } from "../src/core/agent.js";
import { visibleText } from "../src/core/llm.js";

const example = JSON.parse(readFileSync("examples/flows/support.json", "utf8"));
const ctx = { conversation: { id: 1 }, contact: { name: "Ana" } };
const deps = (over: Partial<FlowDeps> = {}): FlowDeps => ({
  buttons: false,
  runTool: async (_, args) => JSON.stringify({ status: "in transit", tracking: `TRK-${args.number}` }),
  ...over,
});

test("matches menu replies by number, label, cut button title, keyword and emoji", () => {
  const options = [{ label: "Track my order", match: ["tracking"] }, { label: "Ask a question" }, { label: "Talk to a person", match: ["human"] }];
  assert.equal(matchOption("2", options), 1);
  assert.equal(matchOption(" 3. ", options), 2);
  assert.equal(matchOption("2️⃣", options), 1);
  assert.equal(matchOption("opción 1", options), 0);
  assert.equal(matchOption("TRACK MY ORDER", options), 0);
  assert.equal(matchOption("I want a human please", options), 2);
  assert.equal(matchOption("where is my tracking?", options), 0);
  assert.equal(matchOption("9", options), null);
  assert.equal(matchOption("hello there", options), null);
  // Two options match: ambiguous, so none.
  assert.equal(matchOption("tracking or a human", options), null);
});

test("a sentence that denies an option, or doubts, does not pick it", () => {
  const mood = [{ label: "Very good" }, { label: "Bien" }, { label: "Sad" }];
  assert.equal(matchOption("no me siento bien", mood), null);
  assert.equal(matchOption("me siento bien", mood), 1);
  assert.equal(matchOption("I'm not very good", mood), null);
  assert.equal(matchOption("I don't feel very good", mood), null);
  const visit = [{ label: "Confirmo", match: ["si", "yes"] }, { label: "No podré asistir", match: ["no", "cancelar"] }];
  for (const [said, pick] of [
    ["si", 0], ["Sí, claro", 0], ["si por favor", 0], ["yes please", 0], ["no", 1], ["No, gracias", 1], ["no por ahora", 1], ["No podré asistir", 1], ["cancelar la cita", 1],
    ["no hay problema, ahí estaré", null], ["no sé, ¿a qué hora es?", null], ["no sé", null], ["si puedo ir más tarde?", null], ["not sure", null],
  ] as const) assert.equal(matchOption(said, visit), pick, said);
  const signs = [{ label: "No, ninguno", match: ["no", "ninguno"] }, { label: "Sí, alguno", match: ["si"] }];
  assert.equal(matchOption("no tengo ninguno de esos", signs), 0);
  assert.equal(matchOption("no lo sé", signs), null);
  assert.equal(matchOption("ningún síntoma", [{ label: "Report", match: ["sintoma"] }]), null);
  const consent = [{ label: "Autorizo" }, { label: "No autorizo" }];
  assert.equal(matchOption("todavía no autorizo", consent), 1);
});

test("tells a whole answer from the start of a burst", () => {
  const { flow } = checkFlow({ id: "whole", start: "m", keywords: ["menu"], triggers: ["chest pain"], nodes: {
    m: { type: "menu", text: "Pick", options: [{ label: "Orders", next: "n" }] }, n: { type: "ask", text: "How many?", var: "n", validate: "number", next: "t" },
    t: { type: "ask", text: "Why?", var: "t", next: "m" } } });
  const at = (node: string, mode: "flow" | "agent" = "flow") => ({ flow_id: "whole", node, mode });
  assert.ok(isCompleteReply([flow!], null, "Menu") && isCompleteReply([flow!], at("t", "agent"), "I have chest pain"));
  assert.ok(isCompleteReply([flow!], at("m"), "1") && isCompleteReply([flow!], at("n"), "12"));
  assert.ok(!isCompleteReply([flow!], at("m"), "hello") && !isCompleteReply([flow!], at("n"), "12 or so") && !isCompleteReply([flow!], at("t"), "because"));
  assert.ok(!isCompleteReply([flow!], at("m", "agent"), "1") && !isCompleteReply([flow!], null, "1"));
});

test("a model's inner channels never reach the customer", () => {
  assert.equal(visibleText("<|channel>thoughtthought\n<channel|>¡Registrado! 5 < 6"), "¡Registrado! 5 < 6");
  assert.equal(visibleText("<|channel>thought\nlet me see<channel|>Hi<|channel>thought<channel|>"), "Hi");
  assert.equal(visibleText("<think>hmm</think>\nHello"), "Hello");
  assert.equal(visibleText("Hello <|tool_call>call:x{}<tool_call|>"), "Hello");
  assert.equal(visibleText("<|channel>thought\nI never close"), "");
  assert.equal(visibleText("thought\n\nHello"), "Hello");
  assert.equal(visibleText("thought about it: yes"), "thought about it: yes");
});

test("extracts typed values from free text", () => {
  assert.equal(extract("my order is 4521", "number"), "4521");
  assert.equal(extract("write me at ana@example.com thanks", "email"), "ana@example.com");
  assert.equal(extract("+57 (312) 509-0684", "phone"), "+573125090684");
  assert.equal(extract("call me", "phone"), null);
  assert.equal(extract("ORD-778 please", { pattern: "ORD-(\\d+)" }), "778");
  assert.equal(extract("   ", "text"), null);
});

test("renders templates with nested values and leaves unknown ones empty", () => {
  assert.equal(render("Hi {{contact.name}}, order {{vars.o.status}}{{vars.nope}}!", { contact: { name: "Ana" }, vars: { o: { status: "sent" } } }), "Hi Ana, order sent!");
});

test("validates flows: links, unreachable nodes, tools and button limits", () => {
  const ok = checkFlow(example, { tools: ["lookup_order"] });
  assert.deepEqual(ok.errors, []);
  assert.ok(ok.flow);
  const noTool = checkFlow(example, { tools: [] });
  assert.match(noTool.errors.join("\n"), /lookup_order/);
  const broken = checkFlow({
    id: "x", start: "a",
    nodes: { a: { type: "menu", text: "Pick", options: [{ label: "A very long option label for buttons", next: "zzz" }] }, orphan: { type: "end" } },
  });
  assert.match(broken.errors.join("\n"), /"zzz", which does not exist/);
  const warn = checkFlow({ id: "x", start: "a", nodes: { a: { type: "menu", text: "Pick", options: [{ label: "A very long option label for buttons", next: "b" }] }, b: { type: "end" }, orphan: { type: "end" } } });
  assert.match(warn.warnings.join("\n"), /longer than 20/);
  assert.match(warn.warnings.join("\n"), /orphan: never reached/);
  assert.match(checkFlow({ id: "Bad Id", start: "a", nodes: {} }).errors.join("\n"), /^id:/m);
});

test("the published JSON Schema matches the flow definition", () => {
  const schema = flowJsonSchema() as any;
  assert.equal(schema.type, "object");
  assert.ok(schema.required.includes("nodes"));
  assert.deepEqual(JSON.parse(readFileSync("flow.schema.json", "utf8")), JSON.parse(JSON.stringify(schema)),
    "flow.schema.json is stale: run `replyline flow schema -o flow.schema.json`");
});

test("walks a flow: menu, question with validation, tool, message and menu again", async () => {
  const flow = checkFlow(example).flow as Flow;
  let s: Session | null = null;
  const say = async (text: string, d = deps()) => {
    const step = await stepFlow(flow, s, text, ctx, d);
    s = step.session;
    return step;
  };
  const hi = await say("hola");
  assert.equal(hi.next.kind, "wait");
  assert.match(hi.outputs[0].text, /^Hi Ana!/);
  assert.match(hi.outputs[0].text, /1\. Track my order\n2\. Ask a question/);

  const pick = await say("1");
  assert.equal(pick.outputs[0].text, "What is your order number?");
  const wrong = await say("I don't remember");
  assert.equal(wrong.outputs[0].text, "I need the order number, for example 4521.");
  const order = await say("it's 4521");
  assert.deepEqual(order.trace, ["ask_order", "lookup", "show_order", "more"]);
  assert.equal(order.outputs[0].text, "Order 4521: in transit. Tracking: TRK-4521.");
  assert.deepEqual(order.effects, [{ type: "attributes", values: { order_number: "4521" } }]);
  assert.equal(order.next.kind, "wait");

  const bye = await say("No, thanks");
  assert.equal(bye.next.kind, "end");
  assert.equal(bye.session, null);
});

test("buttons where the channel shows them, with the numbered list kept in the text", async () => {
  const flow = checkFlow(example).flow as Flow;
  const step = await stepFlow(flow, null, "hi", ctx, deps({ buttons: true }));
  assert.deepEqual(step.outputs[0].items?.map((i) => i.title), ["Track my order", "Ask a question", "Buy or get a quote", "Talk to a person"]);
  assert.match(step.outputs[0].text, /4\. Talk to a person/);
});

test("free text beside a menu goes to the AI agent and the menu stays", async () => {
  const flow = checkFlow(example).flow as Flow;
  const first = await stepFlow(flow, null, "hi", ctx, deps());
  const side = await stepFlow(flow, first.session, "do you ship to Canada?", ctx, deps());
  assert.deepEqual(side.next, { kind: "agent", question: "do you ship to Canada?" });
  assert.equal(side.session?.node, "welcome");
  assert.equal(side.session?.mode, "flow");
});

test("retries, then hands off with what the flow captured", async () => {
  const flow: Flow = checkFlow({
    id: "strict", start: "m",
    nodes: { m: { type: "menu", text: "Pick one", options: [{ label: "Yes", next: "e" }, { label: "No", next: "e" }], max_retries: 1 }, e: { type: "end" } },
  }).flow!;
  const a = await stepFlow(flow, null, "hi", ctx, deps());
  const b = await stepFlow(flow, a.session, "maybe", ctx, deps());
  assert.equal(b.next.kind, "wait");
  const c = await stepFlow(flow, b.session, "dunno", ctx, deps());
  assert.equal(c.next.kind, "handoff");
  assert.equal(c.session, null);
});

test("classify fallback lets the AI pick the option", async () => {
  const flow: Flow = checkFlow({
    id: "c", start: "m",
    nodes: { m: { type: "menu", text: "Pick", fallback: "classify", options: [{ label: "Billing", next: "b" }, { label: "Shipping", next: "s" }] },
      b: { type: "end", text: "billing" }, s: { type: "end", text: "shipping" } },
  }).flow!;
  const a = await stepFlow(flow, null, "hi", ctx, deps());
  const b = await stepFlow(flow, a.session, "when does my package arrive", ctx, deps({ classify: async () => 1 }));
  assert.equal(b.outputs[0].text, "shipping");
});

test("a flow that loops without waiting for the customer is stopped", async () => {
  const flow: Flow = checkFlow({ id: "loop", start: "a", nodes: { a: { type: "message", text: "x", next: "b" }, b: { type: "message", text: "y", next: "a" } } }).flow!;
  await assert.rejects(stepFlow(flow, null, "hi", ctx, deps()), /loop/);
});

test("a session on a node removed by an edit starts the flow over", async () => {
  const flow = checkFlow(example).flow as Flow;
  const step = await stepFlow(flow, { flow_id: "support", node: "gone", mode: "flow", vars: {}, retries: 0 }, "2", ctx, deps());
  assert.deepEqual(step.trace, ["welcome"]);
});

test("the handoff mark counts on its own line even after other text", () => {
  assert.deepEqual(parseHandoff("Let me check.\nHANDOFF: [payment] refund"), { category: "payment", reason: "refund" });
  assert.equal(parseHandoff("Sure, shipping costs $8. HANDOFF: not needed"), null);
});

test("menus and agent nodes can limit the tools of the AI agent", async () => {
  const input = {
    id: "limited", start: "m",
    nodes: {
      m: { type: "menu", text: "Hi", fallback: "agent", tools: ["check_stock"], options: [{ label: "Ask", next: "ai" }, { label: "Bye", next: "bye" }] },
      ai: { type: "agent", text: "Go ahead", tools: [] }, bye: { type: "end" },
    },
  };
  assert.match(checkFlow(input, { tools: ["lookup_order"] }).errors.join(), /check_stock/);
  const flow = checkFlow(input).flow!;
  const deps = { buttons: false, runTool: async () => "" }, ctx = { conversation: { id: 1 }, contact: {} };
  const first = await stepFlow(flow, null, "hi", ctx, deps);
  const side = await stepFlow(flow, first.session, "do you have mugs?", ctx, deps);
  assert.deepEqual([side.next.kind, side.session?.vars._tools], ["agent", ["check_stock"]]);
  const agent = await stepFlow(flow, side.session, "1", ctx, deps);
  assert.deepEqual([agent.session?.mode, agent.session?.vars._tools], ["agent", []]);
});
