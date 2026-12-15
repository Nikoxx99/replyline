// Pruebas sin base de datos: piezas puras del agente, la ingesta, las herramientas y las evaluaciones.
import "./env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chunkText } from "../src/core/knowledge.js";
import { parseHandoff } from "../src/core/agent.js";
import { grade, parseCasesFile } from "../src/core/evals.js";
import { htmlToText, loadFile, parseMarkdown } from "../src/core/ingest.js";
import { parseParam, parseHeader, maskHeaders } from "../src/core/tools.js";
import { redact } from "../src/core/learning.js";

test("parte textos largos en fragmentos con solape", () => {
  const text = Array.from({ length: 30 }, (_, i) => `Párrafo ${i} ${"palabra ".repeat(20)}`).join("\n\n");
  const chunks = chunkText(text, 500, 100);
  assert.ok(chunks.length > 5);
  assert.ok(chunks.every((c) => c.length <= 750));
});

test("lee la marca de traspaso con categoría", () => {
  assert.deepEqual(parseHandoff("TRANSFERIR: [reclamo] cobro doble"), { category: "reclamo", reason: "cobro doble" });
  assert.deepEqual(parseHandoff("TRANSFERIR: [Sin información] no sé"), { category: "sin_informacion", reason: "no sé" });
  assert.deepEqual(parseHandoff("TRANSFERIR: el cliente quiere una persona"), { category: "otro", reason: "el cliente quiere una persona" });
  assert.equal(parseHandoff("Claro, el envío cuesta 8.000. TRANSFERIR: no aplica"), null);
});

test("califica respuestas de las pruebas", () => {
  const base = { expect: "answer" as const, must_include: ["8.000", "24 horas"], must_not_include: ["gratis"], expected_source: "Envíos y entregas" };
  const ok = grade(base, { kind: "answer", text: "Llega en 24 HORAS y cuesta 8.000", sources: [{ document_id: "abc", title: "Envíos y entregas" }] });
  assert.deepEqual(ok, []);
  const bad = grade(base, { kind: "answer", text: "Es gratis", sources: [] });
  assert.equal(bad.length, 4);
  assert.deepEqual(grade({ ...base, expect: "handoff", must_include: [], expected_source: null }, { kind: "answer", text: "x", sources: [] }),
    ["debía pasar a un humano y respondió"]);
});

test("lee pruebas desde JSON en español", () => {
  const cases = parseCasesFile(JSON.stringify([{ pregunta: "¿Hay envíos?", debe_incluir: ["envío"] }, { pregunta: "Quiero un reembolso", espera: "humano" }]));
  assert.equal(cases[0].expect, "answer");
  assert.equal(cases[1].expect, "handoff");
});

test("convierte HTML en texto con estructura", () => {
  const r = htmlToText(`<html><head><title>Tienda</title></head><body><nav>Menú</nav><main><h1>Envíos</h1>
    <p>Llegan en <b>24 horas</b>.</p><ul><li>Bogotá</li><li>Cali</li></ul><script>alert(1)</script></main><footer>pie</footer></body></html>`);
  assert.equal(r.title, "Envíos");
  assert.match(r.content, /# Envíos/);
  assert.match(r.content, /- Bogotá\n- Cali/);
  assert.doesNotMatch(r.content, /Menú|pie|alert/);
});

test("lee Word y PDF", async () => {
  const docx = await loadFile("test/fixtures/garantias.docx");
  assert.equal(docx.title, "Garantías");
  assert.match(docx.content, /garantía de 6 meses/);
  const pdf = await loadFile("test/fixtures/cambios.pdf");
  assert.match(pdf.content, /15 dias siguientes/);
  assert.deepEqual(parseMarkdown("# Hola\n\nmundo", "x"), { title: "Hola", content: "mundo" });
});

test("define parámetros y encabezados de herramientas", () => {
  assert.deepEqual(parseParam("numero:string:Número del pedido"), { name: "numero", type: "string", description: "Número del pedido", required: true });
  assert.equal(parseParam("ciudad?").required, false);
  assert.throws(() => parseParam("x:fecha"));
  assert.deepEqual(parseHeader("Authorization: Bearer abc:123"), ["Authorization", "Bearer abc:123"]);
  assert.deepEqual(maskHeaders({ Authorization: "Bearer secreto" }), { Authorization: "Bea…" });
});

test("quita correos y teléfonos de lo aprendido", () => {
  assert.equal(redact("Escribe a ana@correo.com o al +57 312 555 1234"), "Escribe a [correo] o al [número]");
});
