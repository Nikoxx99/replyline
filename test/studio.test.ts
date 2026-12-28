import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get } from "node:http";
import { ConfigFile } from "../src/core/config-io.js";
import { checkFlow } from "../src/core/flows.js";
import { validate } from "../src/core/tools.js";
import { runStudio } from "../src/cli/studio.js";
import { compileDraft, extractDraft, loadStudio, simulate } from "../src/studio/draft.js";
import { startStudio } from "../src/studio/server.js";
import { publicAddress, readSources } from "../src/studio/sources.js";
import { parseSuite } from "../src/check/suite.js";
import { runSuite } from "../src/check/run.js";

const sample = "examples/studio/bikes.md", api = "examples/studio/openapi.json";
const workspace = () => mkdtempSync(join(tmpdir(), "replyline-studio-"));

test("follow-up questions remain in the answer under explicit headings", async () => {
  const answer = "Recepción puede ayudarte a contactar al equipo de la especialidad que buscas. ¿Con qué especialidad necesitas hablar?";
  const draft = extractDraft([{ title: "Recepción", ref: "desk.md", content:
    "## Solicitar cita\n\n¿Qué horario prefieres?\n\n## Especialistas\n\n" + answer }]);
  const studio = compileDraft(draft, []);
  assert.deepEqual(studio.config.knowledge?.map(k => k.content), ["¿Qué horario prefieres?", answer]);
  assert.equal((await simulate(studio, "2")).reply, answer);
  assert.equal(studio.scenarios[1].turns[1].expect.contains, answer);
  const faq = (content: string) => extractDraft([{title: "Shop", ref: "faq.txt", content}]).answers;
  assert.deepEqual(faq("Where?\nMain Street\nWhen?\nNoon").map(a => a.title), ["Where?", "When?"]);
  assert.equal(faq("Q: When?\nA: Which day works for you?")[0].text, "Which day works for you?");
});

test("repeated headings and the handoff question keep distinct menu options and evals", () => {
  const draft = extractDraft(["A","B"].map(ref => ({ title: ref, ref, content:
    "## Pricing\nBikes cost $18.\n## Can I speak to a human?\nYes." })));
  const studio = compileDraft(draft, []);
  assert.equal(new Set(studio.config.evals.map(e => e.question)).size, 5);
  assert.equal(new Set(studio.draft.answers.map(a => a.title)).size, 4);
  assert.deepEqual(compileDraft(studio.draft, []).config, studio.config);
});

test("Studio compiles a real menu, knowledge and test cases without a DB or model", async () => {
  const studio = await loadStudio(sample, api);
  const config = ConfigFile.parse(studio.config);
  assert.equal(config.tenant.slug, "harbor-cycles-studio");
  assert.equal(config.knowledge?.length, 5);
  assert.equal(config.evals.length, 6);
  assert.equal(studio.scenarios.at(-1)!.turns[1].expect.handoff, true);
  assert.ok(studio.scenarios.slice(0, -1).every(s => s.turns.every(t => t.expect.handoff === false)));
  assert.ok(studio.scenarios.every(s => s.turns.every(t => t.expect.tools.length === 0)));
  assert.deepEqual(checkFlow(config.flows[0].definition, { tools: [] }).errors, []);
  assert.equal(config.tools[0].active, false);
  assert.equal(config.tools[0].name, "get_rental");
  validate(config.tools[0]);
  const answer = await simulate(studio, "1");
  assert.match(answer.reply, /\$18/);
  assert.equal(answer.source, "bikes.md#1");
  assert.equal(answer.cost_usd, 0);
  assert.deepEqual(answer.trace, ["menu", "answer_1", "menu"]);
  assert.match((await simulate(studio, "Can I get a helmet?")).reply, /lock/);
  assert.equal((await simulate(studio, "Can I speak to a human?")).kind, "handoff");
  assert.equal((await simulate(studio, "Where is Saturn?")).kind, "handoff");
  assert.equal((await simulate(studio, "0")).kind, "menu");
});

test("folders, HTML, FAQs and local OpenAPI references produce editable, secret-free proposals", async t => {
  const root = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs", "help.html"), "<h1>Café</h1><main><h2>Tea</h2><script>bad()</script><p>Green tea</p></main>");
  writeFileSync(join(root, "faq.txt"), "Q: Where?\nA: Main Street\n\nQ: When?\nA: Noon");
  writeFileSync(join(root, ".secret.md"), "hidden");
  const file = join(root, "api.yaml");
  writeFileSync(file, `openapi: 3.1.0
servers:
  - url: https://user:password@localhost?secret
paths:
  /order/{id}:
    parameters:
      - { in: header, name: Authorization, example: secret }
      - { in: path, name: id, schema: { type: integer } }
    get: { operationId: GetOrder }
    post:
      operationId: GetOrder
      requestBody:
        content:
          application/json:
            schema: { $ref: '#/components/schemas/Order' }
    delete: { operationId: deleteOrder }
components:
  schemas:
    Order:
      required: [express]
      properties:
        express: { type: boolean }
`);
  const studio = await loadStudio(root, file);
  assert.deepEqual(studio.draft.answers.map(a => a.text), ["Green tea", "Main Street", "Noon"]);
  assert.equal(studio.draft.answers[0].ref, "docs/help.html#1");
  assert.equal(studio.config.tools.length, 2);
  assert.deepEqual(studio.config.tools.map(tool => tool.name), ["get_order", "get_order_2"]);
  assert.deepEqual(studio.config.tools[1].parameters.map(p => p.type), ["number", "boolean"]);
  assert.doesNotMatch(JSON.stringify(studio.config), /password|secret|Authorization|bad\(\)|hidden|localhost/);
  assert.equal(studio.config.tools[1].url, "https://api.example.invalid/order/{id}");
  writeFileSync(file, "openapi: 3.1.0\npaths: &loop [*loop]");
  await assert.rejects(loadStudio(root, file), /OpenAPI/);
});

test("untrusted source text stays literal, empty or duplicate drafts fail early", async () => {
  assert.throws(() => extractDraft([]), /No readable/);
  const draft = extractDraft([{ title: "Shop", content: "## Opening\n{{input}} <script>bad()</script>", ref: "info.txt" }]);
  const turn = await simulate(compileDraft(draft, []), "1");
  assert.match(turn.reply, /input/);
  assert.doesNotMatch(turn.reply, /\{\{/);
  assert.throws(() => compileDraft({ ...draft, answers: [] }, []), /answers/);
  assert.throws(() => compileDraft({ ...draft, answers: draft.answers.concat(draft.answers) }, []), /unique/);
});

test("short service lists become distinct answers with an editable handoff", async () => {
  const draft = extractDraft([{ title: "Services", content: "- Repairs: Bring your bike.\n- Rentals: Bring an ID.", ref: "services.txt" }]);
  assert.deepEqual(draft.answers.map(a => a.title), ["Repairs", "Rentals"]);
  const studio = compileDraft({ ...draft, human: "Hablar con alguien", handoff: "Te paso con el equipo." }, []);
  assert.match((await simulate(studio, "menu")).reply, /Hablar con alguien/);
  assert.equal((await simulate(studio, "Hablar con alguien")).reply, "Te paso con el equipo.");
});

test("Studio rejects local addresses, credentials, non-HTTP inputs and non-default ports", async () => {
  for (const address of ["::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1", "64:ff9b::7f00:1", "2002:7f00:1::", "192.168.1.2", "169.254.169.254", "100.64.0.1", "0.0.0.0", "172.31.1.2", "10.1.2.3"]) {
    assert.equal(publicAddress(address), false, address);
  }
  assert.ok(publicAddress("1.1.1.1") && publicAddress("2606:4700:4700::1111"));
  for (const url of ["http://localhost", "http://127.1", "http://[::ffff:7f00:1]", "https://user:pass@example.org", "https://example.org:8443"]) {
    await assert.rejects(readSources(url), /public HTTP/);
  }
  await assert.rejects(readSources("file:///etc/hosts"), /local file/);
  await assert.rejects(readSources("\\\\example.org\\share"), /local file/);
});

test("headless files do not overwrite data and Check runs the exported suite against loopback", async t => {
  const root = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "replyline.json"), suite = join(root, "replyline.check.json");
  await runStudio([sample, "--openapi", api, "--headless", "--out", config, "--tests", suite]);
  const fresh = join(root, "new.json");
  await assert.rejects(runStudio([sample, "-o", config, "--tests", fresh]), /already exists/);
  assert.equal(existsSync(fresh), false);
  await assert.rejects(runStudio([sample, "-o", fresh, "--tests", suite]), /already exists/);
  assert.equal(existsSync(fresh), false);
  await assert.rejects(runStudio([sample, "--port", "65536"]), /port/);
  const { server, url } = await startStudio(await loadStudio(sample, api));
  t.after(() => server.close());
  assert.equal((server.address() as any).address, "127.0.0.1");
  const origin = new URL(url).origin;
  const check = await parseSuite(readFileSync(suite, "utf8"), suite);
  const report = await runSuite(check, { url: new URL("chat", url), timeout: 3000 });
  assert.equal(report.total, 6);
  assert.equal(report.failed, 0);
  assert.deepEqual(await (await fetch(url + "replyline.check.json")).json(), check);
  assert.deepEqual(await (await fetch(url + "replyline.json")).json(), JSON.parse(readFileSync(config, "utf8")));
  assert.equal((await fetch(origin)).status, 404);
  const response = await fetch(url);
  assert.match(response.headers.get("content-security-policy")!, /default-src 'none'/);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    get(url, { headers: { Host: "evil.example" } }, res => { res.resume(); resolve(res.statusCode); }).on("error", reject);
  });
  assert.equal(status, 403);
  const post = (route: string, value: unknown, headers = {}) => fetch(url + route, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(value),
  });
  assert.equal((await post("chat", { message: "hello" }, { origin: "null" })).status, 403);
  assert.equal((await post("chat", { message: "" })).status, 400);
  assert.equal((await post("save", {})).status, 403);
  assert.equal((await post("save", {}, { origin: "https://evil.example" })).status, 403);
  const state = await (await fetch(url + "state")).json() as any;
  state.draft.answers[0].text = "New price <script>alert(1)</script>";
  assert.equal((await post("save", state, { origin })).status, 200);
  assert.equal((await post("save", state, { origin })).status, 409);
  assert.doesNotMatch(await (await fetch(url)).text(), /alert\(1\)/);
  assert.equal(((await (await post("chat", { message: "1" })).json()) as any).reply, state.draft.answers[0].text);
  assert.match(await (await fetch(url + "replyline.check.json")).text(), /New price/);
});
