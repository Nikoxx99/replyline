// Prueba de punta a punta con Postgres real, modelos falsos y un servidor falso que hace de
// Chatwoot, de API de la empresa y de sitio web. Requiere DATABASE_URL con pgvector.
import "./env.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { closeDb, migrate, query } from "../src/core/db.js";
import { createTenant, getTenant, updateSettings, rotatePanelToken, type Tenant } from "../src/core/tenants.js";
import { addDocument, listDocuments, search, upsertDocument, updateDocument } from "../src/core/knowledge.js";
import { loadFile, crawl } from "../src/core/ingest.js";
import { answer } from "../src/core/agent.js";
import { addTool, runTool, getTool } from "../src/core/tools.js";
import { listFaqs } from "../src/core/learning.js";
import { getMetrics } from "../src/core/metrics.js";
import { addCase, runEvals } from "../src/core/evals.js";
import { handleEvent, createApp } from "../src/channels/webhook.js";

// ---------- servidor falso ----------
type Call = { method: string; url: string; auth?: string; body: any };
const calls: Call[] = [];
const read = (req: IncomingMessage) => new Promise<string>((ok) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => ok(b));
});
const server = createServer(async (req, res) => {
  const body = await read(req);
  const url = req.url ?? "/";
  const send = (status: number, type: string, data: string | Buffer) => {
    res.writeHead(status, { "Content-Type": type });
    res.end(data);
  };
  if (url.startsWith("/api/v1/")) {
    calls.push({ method: req.method!, url, auth: req.headers["api_access_token"] as string, body: body ? JSON.parse(body) : null });
    return send(200, "application/json", JSON.stringify({ id: calls.length, payload: [] }));
  }
  if (url === "/media/voz.ogg") return send(200, "audio/ogg", "¿Hacen envíos a otras ciudades?");
  if (url === "/media/foto.jpg") return send(200, "image/jpeg", "comprobante de transferencia por 50.000");
  const pedido = url.match(/^\/api\/pedidos\/(\d+)/);
  if (pedido) {
    calls.push({ method: req.method!, url, auth: req.headers.authorization, body: null });
    if (req.headers.authorization !== "Bearer t0k") return send(401, "application/json", '{"error":"no autorizado"}');
    if (pedido[1] === "999") return send(404, "application/json", '{"error":"no existe"}');
    return send(200, "application/json", JSON.stringify({ numero: pedido[1], estado: "en camino", guia: "GUIA-777" }));
  }
  if (url === "/web/envios") {
    return send(200, "text/html; charset=utf-8", `<html><head><title>Tienda</title></head><body><nav><a href="/web/horarios">Horarios</a></nav>
      <main><h1>Envíos internacionales</h1><p>Enviamos a Ecuador y Perú en 8 días hábiles por 45.000 pesos.</p>
      <a href="/web/cambios.pdf">Política de cambios</a> <a href="https://otro-sitio.com/x">Fuera</a></main></body></html>`);
  }
  if (url === "/web/horarios") return send(200, "text/html", "<h1>Horario de bodega</h1><p>La bodega despacha de lunes a viernes hasta las 3:00 p. m.</p>");
  if (url === "/web/cambios.pdf") return send(200, "application/pdf", readFileSync("test/fixtures/cambios.pdf"));
  send(404, "text/plain", "no");
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const mock = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

let tenant: Tenant;
const slug = `prueba-${Date.now()}`;
const refresh = async () => (tenant = await getTenant(slug));
const msg = (id: number, conv: number, content: string, extra: object = {}) => ({
  event: "message_created", id, message_type: "incoming", content, conversation: { id: conv, status: "pending" }, ...extra,
});
const sentTo = (conv: number) => calls.filter((c) => c.url.includes(`/conversations/${conv}/messages`) && c.body?.private === false);

after(async () => {
  if (tenant) await query("DELETE FROM tenants WHERE id=$1", [tenant.id]);
  await closeDb();
  server.close();
});

test("migra y crea la empresa", async () => {
  await migrate();
  tenant = await createTenant({ slug, name: "Tienda Ejemplo", chatwootUrl: mock, accountId: 1, botToken: "tok123", systemPrompt: "Tutea al cliente." });
  assert.equal(tenant.slug, slug);
});

test("carga conocimiento de Markdown, Word, PDF y web sin duplicar", async () => {
  for (const f of ["examples/conocimiento/envios.md", "examples/conocimiento/horarios.md", "test/fixtures/garantias.docx"]) {
    const p = await loadFile(f);
    await upsertDocument(tenant.id, { ...p, source: "file", sourceRef: f });
  }
  // Volver a importar el mismo archivo no lo duplica.
  const again = await upsertDocument(tenant.id, { ...(await loadFile("examples/conocimiento/envios.md")), source: "file", sourceRef: "examples/conocimiento/envios.md" });
  assert.equal(again.status, "unchanged");
  await addDocument(tenant.id, { title: "Medios de pago", content: "Aceptamos pagos con tarjeta, transferencia y Nequi.", tags: ["pagos"] });

  const pages = await crawl(`${mock}/web/envios`, 5);
  const urls = pages.map((p) => p.url).sort();
  assert.deepEqual(urls, [`${mock}/web/cambios.pdf`, `${mock}/web/envios`, `${mock}/web/horarios`]);
  for (const p of pages) await upsertDocument(tenant.id, { title: p.title, content: p.content, source: "web", sourceRef: p.url });

  const docs = await listDocuments(tenant.id);
  assert.equal(docs.length, 7);
  assert.ok(docs.some((d) => d.title === "Envíos internacionales" && d.source === "web"));
  const hits = await search(tenant.id, "garantía defectos de fábrica");
  assert.equal(hits[0].title, "Garantías");
  const pdfHits = await search(tenant.id, "cambios dentro de 15 dias");
  assert.equal(pdfHits[0].title, "cambios.pdf");
});

test("responde con el conocimiento y pasa a humano cuando debe", async () => {
  const r = await answer(tenant, [], "¿Cuánto cuesta el envío en la ciudad?");
  assert.equal(r.kind, "answer");
  assert.match(r.text, /8\.000/);
  const h = await answer(tenant, [], "Quiero poner una queja sobre un cobro");
  assert.equal(h.kind, "handoff");
  assert.equal(h.kind === "handoff" && h.category, "reclamo");
});

test("usa herramientas para consultar la API de la empresa", async () => {
  await addTool(tenant.id, {
    name: "consultar_pedido", description: "Estado y guía de un pedido por su número",
    url: `${mock}/api/pedidos/{numero}`, headers: { Authorization: "Bearer t0k" },
    parameters: [{ name: "numero", type: "string", description: "Número del pedido", required: true }],
  });
  const r = await answer(tenant, [], "¿Dónde va mi pedido 4521?");
  assert.equal(r.kind, "answer");
  assert.match(r.text, /GUIA-777/);
  assert.deepEqual(r.tools.map((t) => [t.name, t.input]), [["consultar_pedido", { numero: "4521" }]]);
  assert.equal(calls.find((c) => c.url === "/api/pedidos/4521")?.auth, "Bearer t0k");

  const tool = await getTool(tenant.id, "consultar_pedido");
  assert.match(await runTool(tool, { numero: "999" }), /^No se encontró \(404\)/);
  assert.match(await runTool(tool, {}), /falta el parámetro numero/);
  await assert.rejects(addTool(tenant.id, { name: "Mal Nombre", description: "x", url: `${mock}/x` }));
  await assert.rejects(addTool(tenant.id, { name: "otra", description: "x", url: `${mock}/x/{id}` }), /\{id\}/);
});

test("webhook: responde, ignora repetidos y pasa a humano", async () => {
  const a = await handleEvent(tenant, msg(101, 7, "¿Hacen envíos a otras ciudades?"));
  assert.equal(a.action, "answered");
  assert.equal((await handleEvent(tenant, msg(101, 7, "¿Hacen envíos a otras ciudades?"))).action, "ignored");
  assert.equal(sentTo(7).length, 1);
  assert.equal(calls.at(-1)?.auth, "tok123");

  const h = await handleEvent(tenant, msg(102, 7, "Quiero devolver un producto dañado"));
  assert.equal(h.action, "handoff");
  assert.ok(calls.some((c) => c.url.endsWith("/conversations/7/toggle_status") && c.body.status === "open"));
  assert.ok(calls.some((c) => c.body?.private === true && /reclamo/.test(c.body.content)));

  // Ya la atiende un humano: se guarda pero no responde.
  const later = await handleEvent(tenant, { ...msg(103, 7, "¿Me ayudan?"), conversation: { id: 7, status: "open" } });
  assert.equal(later.action, "stored");
  // Una pregunta que el conocimiento no cubre: pasa a humano como "sin información".
  const unknown = await handleEvent(tenant, msg(105, 11, "¿Hay parqueadero para bicicletas?"));
  assert.equal((unknown as any).category, "sin_informacion");
  await handleEvent(tenant, {
    event: "message_created", id: 104, message_type: "outgoing", content: "Las devoluciones se aceptan hasta 30 días después de la compra, con la factura.",
    sender: { type: "user" }, conversation: { id: 7, status: "open" },
  });
});

test("agrupa ráfagas de mensajes en una sola respuesta", async () => {
  await updateSettings(slug, { burst_seconds: 1 });
  await refresh();
  const first = handleEvent(tenant, msg(201, 8, "Hola"));
  await new Promise((ok) => setTimeout(ok, 300));
  const second = handleEvent(tenant, msg(202, 8, "¿cuánto cuesta el envío en la ciudad?"));
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.action, "grouped");
  assert.equal(r2.action, "answered");
  assert.equal((r2 as any).messages, 2);
  assert.equal(sentTo(8).length, 1);
  const { rows } = await query("SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=8 AND NOT handled", [tenant.id]);
  assert.equal(rows[0].n, 0);
  await updateSettings(slug, { burst_seconds: null });
  await refresh();
});

test("entiende notas de voz e imágenes", async () => {
  const v = await handleEvent(tenant, msg(301, 9, "", { attachments: [{ file_type: "audio", data_url: `${mock}/media/voz.ogg` }] }));
  assert.equal(v.action, "answered");
  const i = await handleEvent(tenant, msg(302, 9, "ya pagué", { attachments: [{ file_type: "image", data_url: `${mock}/media/foto.jpg` }] }));
  assert.notEqual(i.action, "ignored");
  const { rows } = await query<{ content: string }>("SELECT content FROM messages WHERE tenant_id=$1 AND conversation_id=9 AND role='customer' ORDER BY id", [tenant.id]);
  assert.equal(rows[0].content, "[Nota de voz] ¿Hacen envíos a otras ciudades?");
  assert.match(rows[1].content, /^\[Imagen\] .*comprobante de transferencia por 50\.000\nya pagué$/);
  // Si el audio no se puede leer, le pide al cliente que escriba en vez de inventar.
  const broken = await handleEvent(tenant, msg(303, 10, "", { attachments: [{ file_type: "audio", data_url: `${mock}/media/no-existe.ogg` }] }));
  assert.equal(broken.action, "answered");
  assert.match(sentTo(10)[0].body.content, /escribes/);
});

test("aprende de la conversación resuelta", async () => {
  const r = await handleEvent(tenant, { event: "conversation_status_changed", status: "resolved", conversation: { id: 7, status: "resolved" } });
  assert.equal(r.action, "learned");
  const faqs = await listFaqs(tenant.id);
  assert.ok(faqs.some((f) => /devoluciones se aceptan/.test(f.answer)));
});

test("panel web: acceso, aprobar FAQs, responder preguntas sin respuesta y correr pruebas", async () => {
  const app = createApp();
  const token = await rotatePanelToken(slug);
  await refresh();
  assert.equal((await app.request(`/panel/${slug}?token=malo`)).status, 401);
  assert.equal((await app.request(`/panel/${slug}/faqs`)).status, 401);

  const login = await app.request(`/panel/${slug}?token=${token}`);
  assert.equal(login.status, 302);
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  assert.match(login.headers.get("set-cookie")!, /HttpOnly/i);

  const page = await app.request(`/panel/${slug}/faqs`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const htmlText = await page.text();
  const csrf = htmlText.match(/name="csrf" value="([^"]+)"/)![1];
  const faq = (await listFaqs(tenant.id))[0];
  assert.ok(htmlText.includes(faq.id));

  const post = (path: string, data: Record<string, string>) => app.request(path, {
    method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(data).toString(),
  });
  assert.equal((await post(`/panel/${slug}/faqs`, { action: `approve:${faq.id}` })).status, 403);
  const approved = await post(`/panel/${slug}/faqs`, {
    csrf, action: `approve:${faq.id}`, [`q_${faq.id}`]: "¿Aceptan devoluciones?", [`a_${faq.id}`]: "Sí, hasta 30 días después de la compra con la factura.",
  });
  assert.equal(approved.status, 302);
  const [done] = await listFaqs(tenant.id, "approved");
  assert.equal(done.question, "¿Aceptan devoluciones?");
  assert.equal((await search(tenant.id, "aceptan devoluciones"))[0].title, "¿Aceptan devoluciones?");

  const metrics = await app.request(`/panel/${slug}/metricas?dias=7`, { headers: { cookie } });
  assert.equal(metrics.status, 200);
  assert.match(await metrics.text(), /Preguntas sin respuesta/);
  const added = await post(`/panel/${slug}/conocimiento`, { csrf, pregunta: "¿Venden al por mayor?", respuesta: "Sí, desde 12 unidades." });
  assert.equal(added.headers.get("location"), `/panel/${slug}/metricas?ok=agregado`);

  await addCase(tenant.id, { question: "¿Cuánto cuesta el envío en la ciudad?", mustInclude: ["8.000"], expectedSource: "Envíos y entregas" });
  const ran = await post(`/panel/${slug}/pruebas`, { csrf });
  assert.equal(ran.headers.get("location"), `/panel/${slug}/pruebas?ok=corrida`);
  const evals = await app.request(`/panel/${slug}/pruebas`, { headers: { cookie } });
  assert.match(await evals.text(), /1 de 1 pasan/);

  // Un token nuevo invalida la sesión anterior.
  await rotatePanelToken(slug);
  assert.equal((await app.request(`/panel/${slug}/faqs`, { headers: { cookie } })).status, 401);
});

test("evaluaciones: detecta lo que falla", async () => {
  await addCase(tenant.id, { question: "Quiero poner un reclamo", expect: "handoff" });
  await addCase(tenant.id, { question: "¿Cuánto cuesta el envío en la ciudad?", mustInclude: ["domicilio"] });
  const run = await runEvals(tenant);
  assert.equal(run.total, 3);
  assert.equal(run.passed, 2);
  assert.match(run.results.find((r) => !r.passed)!.failures[0], /no menciona "domicilio"/);
});

test("métricas: resolución sin humano, motivos y preguntas sin respuesta", async () => {
  const m = await getMetrics(tenant.id, 30);
  // Conversaciones 7 y 11 pasaron a humano; 8, 9 y 10 las atendió solo el bot.
  assert.equal(m.conversations, 5);
  assert.equal(m.withoutHuman, 3);
  assert.equal(m.resolutionRate, 0.6);
  assert.equal(m.resolved, 1);
  assert.ok(m.handoffReasons.some((r) => r.category === "reclamo"));
  assert.deepEqual(m.unanswered.map((u) => u.question), ["¿Hay parqueadero para bicicletas?"]);
  assert.ok(m.topDocuments.length > 0);
  assert.deepEqual(m.media.map((x) => [x.kind, x.ok, x.failed]), [["audio", 1, 1], ["image", 1, 0]]);
});

test("editar un documento regenera su búsqueda", async () => {
  const d = (await listDocuments(tenant.id)).find((x) => x.title === "Medios de pago")!;
  await updateDocument(tenant.id, d.id, { content: "Aceptamos tarjeta, transferencia, Nequi y Daviplata." });
  assert.equal((await search(tenant.id, "Daviplata"))[0].title, "Medios de pago");
});
