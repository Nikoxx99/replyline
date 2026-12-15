#!/usr/bin/env node
// CLI de Replyline: gestiona empresas, conocimiento, herramientas, pruebas y lo que el agente aprende.
import { Command } from "commander";
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync, mkdtempSync } from "node:fs";
import { join, basename, extname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { serve } from "@hono/node-server";
import { closeDb, migrate } from "../core/db.js";
import { config } from "../core/config.js";
import {
  resolveTenant, createTenant, updateTenant, updateSettings, listTenants, getTenant, rotatePanelToken,
} from "../core/tenants.js";
import {
  addDocument, updateDocument, deleteDocument, listDocuments, getDocument, search, upsertDocument,
} from "../core/knowledge.js";
import { listFaqs, approveFaq, rejectFaq, learnFromConversation } from "../core/learning.js";
import { saveMessage } from "../core/conversations.js";
import { answer } from "../core/agent.js";
import { loadFile, parseMarkdown, crawl, fetchPage, SUPPORTED_EXTENSIONS } from "../core/ingest.js";
import {
  addTool, listTools, getTool, deleteTool, setToolActive, runTool, parseParam, parseHeader, maskHeaders, type ToolInput,
} from "../core/tools.js";
import { addCase, listCases, deleteCase, runEvals, listRuns, parseCasesFile, caseToFile } from "../core/evals.js";
import { getMetrics, CATEGORY_LABELS, pct } from "../core/metrics.js";
import { createApp } from "../channels/webhook.js";
import { ChatwootClient } from "../channels/chatwoot.js";

const program = new Command();
program
  .name("replyline")
  .description("Agente de atención al cliente sobre Chatwoot, con conocimiento propio por empresa.")
  .version("0.2.0")
  .option("-e, --empresa <slug>", "empresa sobre la que se trabaja (o REPLYLINE_TENANT)");

const tenant = () => resolveTenant(program.opts().empresa);
const short = (id: string) => id.slice(0, 8);
const list = (s?: string) => (s ? s.split(",").map((t) => t.trim()).filter(Boolean) : undefined);
const collect = (v: string, prev: string[] = []) => [...prev, v];
const print = (json: boolean, data: unknown, human: () => void) => (json ? console.log(JSON.stringify(data, null, 2)) : human());
const baseUrl = (o: { baseUrl?: string }) => (o.baseUrl ?? config.publicUrl ?? `http://localhost:${config.port}`).replace(/\/$/, "");

function run(fn: (...args: any[]) => Promise<void>) {
  return async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (e: any) {
      console.error(`Error: ${e.message ?? e}`);
      process.exitCode = 1;
    } finally {
      await closeDb().catch(() => {});
    }
  };
}

async function confirm(question: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(`${question} [s/N] `);
  rl.close();
  return /^s(i|í)?$/i.test(a.trim());
}

/** Abre el texto en $EDITOR y devuelve lo que quede guardado. */
function editInEditor(initial: string): string {
  const dir = mkdtempSync(join(tmpdir(), "replyline-"));
  const file = join(dir, "documento.md");
  writeFileSync(file, initial);
  const editor = process.env.VISUAL ?? process.env.EDITOR ?? (process.platform === "win32" ? "notepad" : "nano");
  const r = spawnSync(editor, [file], { stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) throw new Error(`El editor ${editor} terminó con error.`);
  return readFileSync(file, "utf8");
}

const slugify = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
const STATUS = { created: "nuevo", updated: "actualizado", unchanged: "sin cambios" } as const;

// ---------------- db ----------------
const db = program.command("db").description("base de datos");
db.command("migrar").alias("migrate").description("crea o actualiza las tablas").action(run(async () => {
  const applied = await migrate();
  console.log(applied.length ? `Migraciones aplicadas: ${applied.join(", ")}` : "La base de datos ya está al día.");
}));

// ---------------- empresas ----------------
const emp = program.command("empresa").alias("tenant").description("empresas (cada una con su conocimiento aparte)");
emp.command("crear <slug>").alias("create")
  .requiredOption("-n, --nombre <nombre>", "nombre visible de la empresa")
  .option("--chatwoot-url <url>", "URL de tu Chatwoot, p. ej. https://chat.tuempresa.com")
  .option("--cuenta <id>", "id de la cuenta en Chatwoot", Number)
  .option("--token-bot <token>", "token del Agent Bot en Chatwoot")
  .option("--instrucciones <archivo>", "archivo con la personalidad e instrucciones del agente")
  .action(run(async (slug, o) => {
    const t = await createTenant({
      slug, name: o.nombre, chatwootUrl: o.chatwootUrl, accountId: o.cuenta, botToken: o.tokenBot,
      systemPrompt: o.instrucciones ? readFileSync(o.instrucciones, "utf8") : undefined,
    });
    console.log(`Empresa "${t.name}" creada (${t.slug}).`);
    console.log(`Webhook: ${baseUrl({})}/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`);
  }));
emp.command("editar <slug>").alias("edit")
  .option("-n, --nombre <nombre>")
  .option("--chatwoot-url <url>")
  .option("--cuenta <id>", "id de la cuenta en Chatwoot", Number)
  .option("--token-bot <token>")
  .option("--instrucciones <archivo>")
  .option("--espera-rafaga <segundos>", "segundos que espera a que el cliente termine de escribir (0 = responde a cada mensaje)", Number)
  .option("--mensaje-traspaso <texto>", "lo que le dice al cliente cuando pasa la conversación a una persona")
  .action(run(async (slug, o) => {
    let t = await updateTenant(slug, {
      name: o.nombre, chatwoot_url: o.chatwootUrl, chatwoot_account_id: o.cuenta, chatwoot_bot_token: o.tokenBot,
      system_prompt: o.instrucciones ? readFileSync(o.instrucciones, "utf8") : undefined,
    });
    if (o.esperaRafaga !== undefined || o.mensajeTraspaso !== undefined) {
      if (o.esperaRafaga !== undefined && !(o.esperaRafaga >= 0 && o.esperaRafaga <= 60)) throw new Error("La espera va de 0 a 60 segundos.");
      t = await updateSettings(slug, { burst_seconds: o.esperaRafaga, handoff_message: o.mensajeTraspaso });
    }
    console.log(`Empresa "${t.name}" actualizada.`);
  }));
emp.command("listar").alias("ls").option("--json").action(run(async (o) => {
  const rows = await listTenants();
  print(o.json, rows.map(({ chatwoot_bot_token, webhook_secret, panel_token_hash, ...r }) => r), () => {
    if (!rows.length) return console.log("No hay empresas. Crea una con: replyline empresa crear <slug> -n <nombre>");
    for (const t of rows) console.log(`${t.slug.padEnd(20)} ${t.name}  ${t.chatwoot_url ?? "(sin Chatwoot)"}`);
  });
}));
emp.command("webhook <slug>").description("muestra la URL que se pega en el Agent Bot de Chatwoot")
  .option("--base-url <url>", "URL pública de este servidor (o PUBLIC_URL)")
  .action(run(async (slug, o) => {
    const t = await getTenant(slug);
    console.log(`${baseUrl(o)}/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`);
  }));
emp.command("panel <slug>").description("crea un enlace privado al panel web (el anterior deja de servir)")
  .option("--base-url <url>", "URL pública de este servidor (o PUBLIC_URL)")
  .action(run(async (slug, o) => {
    const token = await rotatePanelToken(slug);
    console.log(`${baseUrl(o)}/panel/${slug}?token=${token}`);
  }));

// ---------------- conocimiento ----------------
const kb = program.command("conocimiento").alias("kb").description("lo que el agente sabe de la empresa");
kb.command("agregar [archivo]").alias("add")
  .description(`agrega un documento desde un archivo (${SUPPORTED_EXTENSIONS.join(" ")}), una URL o --texto`)
  .option("-t, --titulo <titulo>")
  .option("--texto <texto>", "contenido directo, en vez de un archivo")
  .option("--etiquetas <lista>", "separadas por coma, p. ej. precios,envios")
  .action(run(async (archivo: string | undefined, o) => {
    const t = await tenant();
    if (!archivo && !o.texto) throw new Error("Pasa un archivo, una URL o --texto.");
    if (archivo && /^https?:\/\//i.test(archivo)) {
      const p = await fetchPage(archivo);
      const r = await upsertDocument(t.id, { title: o.titulo ?? p.title, content: p.content, tags: list(o.etiquetas), source: "web", sourceRef: p.url });
      return console.log(`${STATUS[r.status]} ${short(r.id)}  ${o.titulo ?? p.title}`);
    }
    const parsed = archivo ? await loadFile(archivo) : parseMarkdown(o.texto, o.titulo ?? o.texto.slice(0, 60));
    if (!parsed.content) throw new Error("No se encontró texto en el archivo (¿es un PDF escaneado?).");
    const r = await addDocument(t.id, {
      title: o.titulo ?? parsed.title, content: parsed.content, tags: list(o.etiquetas),
      source: archivo ? "file" : "manual", sourceRef: archivo,
    });
    console.log(`Agregado ${short(r.id)} (${r.chunks} fragmentos).`);
  }));
kb.command("importar <carpeta>").alias("import")
  .description(`agrega o actualiza los ${SUPPORTED_EXTENSIONS.join(" ")} de una carpeta (volver a importar no duplica)`)
  .option("--etiquetas <lista>")
  .action(run(async (carpeta, o) => {
    const t = await tenant();
    const files = readdirSync(carpeta).filter((f) => SUPPORTED_EXTENSIONS.includes(extname(f).toLowerCase()) && statSync(join(carpeta, f)).isFile());
    let failed = 0;
    for (const f of files) {
      try {
        const p = await loadFile(join(carpeta, f));
        if (!p.content) throw new Error("sin texto");
        // Los archivos exportados empiezan por el id del documento: así se actualiza el mismo.
        const idPrefix = f.match(/^([0-9a-f]{8})-/)?.[1];
        const r = await upsertDocument(t.id, { ...p, tags: list(o.etiquetas), source: "file", sourceRef: join(carpeta, f), idPrefix });
        console.log(`${short(r.id)}  ${STATUS[r.status].padEnd(12)} ${p.title}`);
      } catch (e: any) {
        failed++;
        console.error(`No se pudo leer ${f}: ${e.message ?? e}`);
      }
    }
    console.log(`${files.length - failed} documentos procesados${failed ? `, ${failed} con error` : ""}.`);
  }));
kb.command("web <url>").description("agrega una página web; con --paginas recorre el sitio desde ahí")
  .option("--paginas <n>", "cuántas páginas del mismo sitio traer como máximo", Number, 1)
  .option("--etiquetas <lista>")
  .action(run(async (url, o) => {
    const t = await tenant();
    let saved = 0;
    const pages = await crawl(url, Math.max(1, Math.min(o.paginas, 500)), (p) => {
      if ("error" in p) console.error(`No se pudo leer ${p.url}: ${p.error}`);
    });
    for (const p of pages) {
      const r = await upsertDocument(t.id, { title: p.title, content: p.content, tags: list(o.etiquetas) ?? ["web"], source: "web", sourceRef: p.url });
      saved++;
      console.log(`${short(r.id)}  ${STATUS[r.status].padEnd(12)} ${p.title}  ${p.url}`);
    }
    console.log(`${saved} páginas en el conocimiento.`);
  }));
kb.command("refrescar").alias("refresh").description("vuelve a descargar las páginas web y actualiza las que cambiaron")
  .action(run(async () => {
    const t = await tenant();
    const docs = await listDocuments(t.id, { source: "web" });
    if (!docs.length) return console.log("No hay páginas web en el conocimiento.");
    const count = { created: 0, updated: 0, unchanged: 0, failed: 0 };
    for (const d of docs) {
      try {
        const p = await fetchPage(d.source_ref!);
        const r = await upsertDocument(t.id, { title: d.title, content: p.content, source: "web", sourceRef: d.source_ref! });
        count[r.status]++;
        if (r.status !== "unchanged") console.log(`${short(d.id)}  actualizada  ${d.source_ref}`);
      } catch (e: any) {
        count.failed++;
        console.error(`${short(d.id)}  error  ${d.source_ref}: ${e.message ?? e}`);
      }
    }
    console.log(`${count.updated} actualizadas, ${count.unchanged} sin cambios, ${count.failed} con error.`);
  }));
kb.command("listar").alias("ls")
  .option("--etiqueta <etiqueta>").option("--origen <origen>", "manual | file | web | faq").option("--json")
  .action(run(async (o) => {
    const t = await tenant();
    const rows = await listDocuments(t.id, { tag: o.etiqueta, source: o.origen });
    print(o.json, rows, () => {
      if (!rows.length) return console.log("Sin documentos todavía.");
      for (const d of rows) {
        const state = d.active ? "" : " [inactivo]";
        console.log(`${short(d.id)}  v${d.version}  ${d.source.padEnd(6)} ${d.title}${state}  {${d.tags.join(",")}}`);
      }
    });
  }));
kb.command("ver <id>").alias("show").option("--json").action(run(async (id, o) => {
  const t = await tenant();
  const d = await getDocument(t.id, id);
  print(o.json, d, () => console.log(`# ${d.title}\n\n${d.content}\n\n— ${d.id} · v${d.version} · ${d.source} · {${d.tags.join(",")}}`));
}));
kb.command("editar <id>").alias("edit").description("cambia un documento; sin opciones lo abre en tu $EDITOR")
  .option("-t, --titulo <titulo>").option("--texto <texto>").option("--archivo <archivo>").option("--etiquetas <lista>")
  .action(run(async (id, o) => {
    const t = await tenant();
    const d = await getDocument(t.id, id);
    let patch: { title?: string; content?: string; tags?: string[] } = {
      title: o.titulo, content: o.texto ?? (o.archivo ? (await loadFile(o.archivo)).content : undefined), tags: list(o.etiquetas),
    };
    if (!o.titulo && !o.texto && !o.archivo && !o.etiquetas) {
      const edited = parseMarkdown(editInEditor(`# ${d.title}\n\n${d.content}\n`), d.title);
      if (edited.title === d.title && edited.content === d.content) return console.log("Sin cambios.");
      patch = { title: edited.title, content: edited.content };
    }
    const u = await updateDocument(t.id, d.id, patch);
    console.log(`Documento ${short(u.id)} actualizado a v${u.version}.`);
  }));
kb.command("borrar <id>").alias("rm").option("-y, --si", "no preguntar").action(run(async (id, o) => {
  const t = await tenant();
  const d = await getDocument(t.id, id);
  if (!o.si && !(await confirm(`¿Borrar "${d.title}"?`))) return console.log("Cancelado.");
  await deleteDocument(t.id, d.id);
  console.log(`Borrado ${short(d.id)}.`);
}));
for (const [name, active] of [["activar", true], ["desactivar", false]] as const) {
  kb.command(`${name} <id>`).description(active ? "vuelve a usar un documento" : "deja de usarlo sin borrarlo")
    .action(run(async (id) => {
      const t = await tenant();
      const d = await updateDocument(t.id, id, { active });
      console.log(`${short(d.id)} ${active ? "activo" : "inactivo"}.`);
    }));
}
kb.command("buscar <consulta...>").alias("search").description("prueba qué encontraría el agente")
  .option("-k <n>", "cantidad de resultados", Number, 5).option("--json")
  .action(run(async (words: string[], o) => {
    const t = await tenant();
    const hits = await search(t.id, words.join(" "), o.k);
    print(o.json, hits, () => {
      if (!hits.length) return console.log("Nada encontrado.");
      hits.forEach((h, i) => console.log(`\n[${i + 1}] ${h.title}  (${short(h.document_id)}, puntaje ${h.score.toFixed(4)})\n${h.content.slice(0, 300)}`));
    });
  }));
kb.command("exportar <carpeta>").alias("export").description("guarda cada documento como .md (para respaldo o git)")
  .action(run(async (carpeta) => {
    const t = await tenant();
    mkdirSync(carpeta, { recursive: true });
    const rows = await listDocuments(t.id);
    for (const d of rows) writeFileSync(join(carpeta, `${short(d.id)}-${slugify(d.title)}.md`), `# ${d.title}\n\n${d.content}\n`);
    console.log(`${rows.length} documentos exportados a ${carpeta}.`);
  }));

// ---------------- herramientas ----------------
const tl = program.command("herramienta").alias("tool").description("consultas a la API de la empresa que el agente puede hacer (pedidos, inventario...)");
tl.command("agregar <nombre>").alias("add").description("crea o reemplaza una herramienta")
  .requiredOption("-d, --descripcion <texto>", "para qué sirve y cuándo usarla: el agente decide con esto")
  .requiredOption("--url <url>", "URL de la API; admite {parametro}, p. ej. https://api.tienda.com/pedidos/{numero}")
  .option("--metodo <metodo>", "GET o POST", "GET")
  .option("--param <spec>", 'parámetro "nombre:tipo:descripción" (tipo string|number|boolean; "nombre?" si es opcional). Repetible', collect)
  .option("--encabezado <spec>", 'encabezado "Nombre: valor", p. ej. "Authorization: Bearer xyz". Repetible', collect)
  .action(run(async (nombre, o) => {
    const t = await tenant();
    const method = String(o.metodo).toUpperCase();
    if (method !== "GET" && method !== "POST") throw new Error("El método debe ser GET o POST.");
    const tool = await addTool(t.id, {
      name: nombre, description: o.descripcion, method, url: o.url,
      parameters: (o.param ?? []).map(parseParam), headers: Object.fromEntries((o.encabezado ?? []).map(parseHeader)),
    });
    console.log(`Herramienta ${tool.name} lista. Pruébala con: replyline herramienta probar ${tool.name}`);
  }));
tl.command("importar <archivo>").alias("import").description("crea o reemplaza herramientas desde un JSON (ver examples/herramientas.json)")
  .action(run(async (archivo) => {
    const t = await tenant();
    const data = JSON.parse(readFileSync(archivo, "utf8"));
    const items: any[] = Array.isArray(data) ? data : [data];
    for (const it of items) {
      const input: ToolInput = {
        name: it.nombre ?? it.name, description: it.descripcion ?? it.description, method: (it.metodo ?? it.method ?? "GET").toUpperCase(),
        url: it.url, headers: it.encabezados ?? it.headers ?? {},
        parameters: (it.parametros ?? it.parameters ?? []).map((p: any) => typeof p === "string" ? parseParam(p) : {
          name: p.nombre ?? p.name, type: p.tipo ?? p.type ?? "string", description: p.descripcion ?? p.description ?? p.nombre ?? p.name,
          required: p.requerido ?? p.required ?? true,
        }),
      };
      const r = await addTool(t.id, input);
      console.log(`${r.name}  ${r.method} ${r.url}`);
    }
    console.log(`${items.length} herramientas importadas.`);
  }));
tl.command("listar").alias("ls").option("--json").action(run(async (o) => {
  const t = await tenant();
  const rows = (await listTools(t.id)).map((x) => ({ ...x, headers: maskHeaders(x.headers) }));
  print(o.json, rows, () => {
    if (!rows.length) return console.log("Sin herramientas. Agrega una con: replyline herramienta agregar <nombre> -d ... --url ...");
    for (const x of rows) {
      console.log(`${x.name.padEnd(24)} ${x.method.padEnd(4)} ${x.url}${x.active ? "" : "  [inactiva]"}\n${" ".repeat(25)}${x.description}`);
    }
  });
}));
tl.command("ver <nombre>").option("--json").action(run(async (nombre, o) => {
  const t = await tenant();
  const x = await getTool(t.id, nombre);
  const safe = { ...x, headers: maskHeaders(x.headers) };
  print(o.json, safe, () => {
    console.log(`${x.name}  ${x.method} ${x.url}${x.active ? "" : "  [inactiva]"}\n${x.description}`);
    for (const p of x.parameters) console.log(`  - ${p.name} (${p.type}${p.required ? "" : ", opcional"}): ${p.description}`);
    for (const [k, v] of Object.entries(safe.headers)) console.log(`  ${k}: ${v}`);
  });
}));
tl.command("probar <nombre>").alias("test").description("llama a la API con parámetros de prueba y muestra lo que vería el agente")
  .option("--param <k=v>", "valor de un parámetro. Repetible", collect)
  .action(run(async (nombre, o) => {
    const t = await tenant();
    const x = await getTool(t.id, nombre);
    const args: Record<string, unknown> = {};
    for (const kv of o.param ?? []) {
      const i = kv.indexOf("=");
      if (i < 1) throw new Error(`Usa --param nombre=valor (recibí "${kv}").`);
      const k = kv.slice(0, i);
      const type = x.parameters.find((p) => p.name === k)?.type;
      const v = kv.slice(i + 1);
      args[k] = type === "number" ? Number(v) : type === "boolean" ? v === "true" : v;
    }
    console.log(await runTool(x, args));
  }));
for (const [name, active] of [["activar", true], ["desactivar", false]] as const) {
  tl.command(`${name} <nombre>`).action(run(async (nombre) => {
    const t = await tenant();
    await setToolActive(t.id, nombre, active);
    console.log(`${nombre} ${active ? "activa" : "inactiva"}.`);
  }));
}
tl.command("borrar <nombre>").alias("rm").option("-y, --si", "no preguntar").action(run(async (nombre, o) => {
  const t = await tenant();
  await getTool(t.id, nombre);
  if (!o.si && !(await confirm(`¿Borrar la herramienta ${nombre}?`))) return console.log("Cancelado.");
  await deleteTool(t.id, nombre);
  console.log(`Borrada ${nombre}.`);
}));

// ---------------- aprendizaje ----------------
const faq = program.command("faq").description("preguntas frecuentes aprendidas de los chats, para revisar");
faq.command("pendientes").alias("pending").option("--estado <estado>", "pending | approved | rejected | all", "pending").option("--json")
  .action(run(async (o) => {
    const t = await tenant();
    const rows = await listFaqs(t.id, o.estado);
    print(o.json, rows, () => {
      if (!rows.length) return console.log("No hay FAQs en ese estado.");
      for (const f of rows) console.log(`\n${short(f.id)}  [${f.status}]  conversación ${f.conversation_id ?? "-"}\nP: ${f.question}\nR: ${f.answer}`);
    });
  }));
faq.command("aprobar <id>").alias("approve").description("la agrega al conocimiento; puedes corregirla antes")
  .option("--pregunta <texto>").option("--respuesta <texto>")
  .action(run(async (id, o) => {
    const t = await tenant();
    const r = await approveFaq(t.id, id, { question: o.pregunta, answer: o.respuesta });
    console.log(`FAQ ${short(r.faqId)} aprobada y agregada como documento ${short(r.documentId)}.`);
  }));
faq.command("rechazar <id>").alias("reject").action(run(async (id) => {
  const t = await tenant();
  const f = await rejectFaq(t.id, id);
  console.log(`FAQ ${short(f.id)} rechazada.`);
}));
faq.command("aprender <conversacion>").alias("learn").description("propone FAQs de una conversación ya guardada")
  .option("--desde-chatwoot", "trae los mensajes desde la API de Chatwoot antes de analizar")
  .action(run(async (conv, o) => {
    const t = await tenant();
    const id = Number(conv);
    if (o.desdeChatwoot) {
      const msgs = await new ChatwootClient(t).listMessages(id);
      for (const m of msgs) {
        if (m.private || !m.content || ![0, 1].includes(m.message_type)) continue;
        const role = m.message_type === 0 ? "customer" : m.sender?.type === "agent_bot" ? "bot" : "human";
        await saveMessage(t.id, { conversationId: id, chatwootMessageId: m.id, role, content: m.content, handled: true });
      }
    }
    const faqs = await learnFromConversation(t.id, id);
    console.log(faqs.length ? `${faqs.length} FAQs propuestas. Revísalas con: replyline faq pendientes` : "No salió ninguna FAQ reutilizable.");
  }));

// ---------------- evaluaciones ----------------
const ev = program.command("eval").alias("pruebas").description("preguntas de prueba para medir al agente antes de cambiar algo");
ev.command("agregar <pregunta>").alias("add")
  .option("--espera <tipo>", "respuesta | humano", "respuesta")
  .option("--debe-incluir <lista>", "palabras que deben aparecer en la respuesta, separadas por coma")
  .option("--evitar <lista>", "palabras que no deben aparecer, separadas por coma")
  .option("--fuente <documento>", "título o id del documento que debería encontrar")
  .action(run(async (pregunta, o) => {
    const t = await tenant();
    const expect = ["humano", "handoff"].includes(o.espera) ? "handoff" : o.espera === "respuesta" || o.espera === "answer" ? "answer" : null;
    if (!expect) throw new Error('--espera debe ser "respuesta" o "humano".');
    const c = await addCase(t.id, {
      question: pregunta, expect, mustInclude: list(o.debeIncluir), mustNotInclude: list(o.evitar), expectedSource: o.fuente,
    });
    console.log(`Prueba ${short(c.id)} agregada.`);
  }));
ev.command("importar <archivo>").alias("import").description("agrega pruebas desde un JSON (ver examples/pruebas.json)")
  .action(run(async (archivo) => {
    const t = await tenant();
    const cases = parseCasesFile(readFileSync(archivo, "utf8"));
    for (const c of cases) await addCase(t.id, c);
    console.log(`${cases.length} pruebas agregadas.`);
  }));
ev.command("exportar <archivo>").alias("export").action(run(async (archivo) => {
  const t = await tenant();
  const cases = await listCases(t.id);
  writeFileSync(archivo, JSON.stringify(cases.map(caseToFile), null, 2) + "\n");
  console.log(`${cases.length} pruebas exportadas a ${archivo}.`);
}));
ev.command("listar").alias("ls").option("--json").action(run(async (o) => {
  const t = await tenant();
  const rows = await listCases(t.id);
  print(o.json, rows, () => {
    if (!rows.length) return console.log('Sin pruebas. Agrega una con: replyline eval agregar "<pregunta>" --debe-incluir ...');
    for (const c of rows) {
      const want = c.expect === "handoff" ? "→ humano" : `→ respuesta${c.must_include.length ? ` con ${c.must_include.join(", ")}` : ""}`;
      console.log(`${short(c.id)}  ${c.question}  ${want}${c.expected_source ? `  (fuente: ${c.expected_source})` : ""}`);
    }
  });
}));
ev.command("borrar <id>").alias("rm").action(run(async (id) => {
  const t = await tenant();
  const c = await deleteCase(t.id, id);
  console.log(`Prueba ${short(c.id)} borrada.`);
}));
ev.command("correr").alias("run").description("pregunta todo al agente y califica las respuestas")
  .option("--minimo <proporcion>", "falla (código de salida 1) si pasan menos de esta proporción, p. ej. 0.9", Number)
  .option("--json")
  .action(run(async (o) => {
    const t = await tenant();
    const r = await runEvals(t, o.json ? undefined : (x) => {
      console.log(`${x.passed ? "✓" : "✗"} ${x.question}${x.passed ? "" : `\n    ${x.failures.join("; ")}\n    respuesta: ${(x.reason ?? x.reply).slice(0, 200)}`}`);
    });
    print(o.json, r, () => console.log(`\n${r.passed} de ${r.total} pasan (${pct(r.passed / r.total)}) con ${r.model}.`));
    if (o.minimo !== undefined && r.passed / r.total < o.minimo) {
      console.error(`Por debajo del mínimo de ${pct(o.minimo)}.`);
      process.exitCode = 1;
    }
  }));
ev.command("historial").alias("history").option("-n <n>", "cuántas corridas", Number, 10).option("--json").action(run(async (o) => {
  const t = await tenant();
  const runs = await listRuns(t.id, o.n);
  print(o.json, runs, () => {
    if (!runs.length) return console.log("Todavía no se han corrido pruebas.");
    for (const r of runs) console.log(`${new Date(r.created_at).toISOString().slice(0, 16).replace("T", " ")}  ${String(r.passed).padStart(3)}/${r.total}  ${pct(r.passed / r.total).padStart(4)}  ${r.model}`);
  });
}));

// ---------------- métricas ----------------
program.command("metricas").alias("metrics").description("resolución sin humano, motivos de traspaso y preguntas sin respuesta")
  .option("--dias <n>", "periodo en días", Number, 30).option("--json")
  .action(run(async (o) => {
    const t = await tenant();
    const m = await getMetrics(t.id, o.dias);
    print(o.json, m, () => {
      console.log(`Últimos ${m.days} días\n`);
      console.log(`Conversaciones atendidas   ${m.conversations}`);
      console.log(`Resueltas sin humano       ${pct(m.resolutionRate)} (${m.withoutHuman})`);
      console.log(`Respuestas del bot         ${m.answers}`);
      console.log(`Pasadas a humano           ${m.handoffs}`);
      if (m.handoffReasons.length) {
        console.log("\nMotivos de traspaso");
        for (const r of m.handoffReasons) console.log(`  ${String(r.count).padStart(4)}  ${CATEGORY_LABELS[r.category] ?? r.category}`);
      }
      if (m.unanswered.length) {
        console.log("\nPreguntas sin respuesta (agrégalas al conocimiento)");
        for (const u of m.unanswered) console.log(`  ${String(u.count).padStart(4)}  ${u.question}`);
      }
      if (m.topDocuments.length) {
        console.log("\nDocumentos más usados");
        for (const d of m.topDocuments) console.log(`  ${String(d.count).padStart(4)}  ${d.title}`);
      }
      if (m.tools.length) {
        console.log("\nHerramientas");
        for (const x of m.tools) console.log(`  ${String(x.count).padStart(4)}  ${x.name}`);
      }
      if (m.media.length) {
        console.log("\nImágenes y notas de voz");
        for (const x of m.media) console.log(`  ${x.kind.padEnd(6)} ${x.ok} leídas, ${x.failed} con error`);
      }
    });
  }));

// ---------------- probar y servir ----------------
program.command("preguntar <texto...>").alias("ask").description("pregúntale al agente desde la terminal")
  .option("--json")
  .action(run(async (words: string[], o) => {
    const t = await tenant();
    const r = await answer(t, [], words.join(" "));
    print(o.json, r, () => {
      console.log(r.kind === "handoff" ? `→ Pasaría a un humano (${r.category}: ${r.reason})\n${r.text}` : r.text);
      if (r.tools.length) console.log(`\nHerramientas: ${r.tools.map((x) => `${x.name}(${JSON.stringify(x.input)})`).join("; ")}`);
      if (r.sources.length) console.log(`\nFuentes: ${r.sources.map((s) => `${s.title} (${short(s.document_id)})`).join("; ")}`);
    });
  }));
program.command("servir").alias("serve").description("arranca el receptor de webhooks de Chatwoot y el panel web")
  .option("-p, --puerto <puerto>", "puerto", Number, config.port)
  .action(async (o) => {
    const app = createApp();
    serve({ fetch: app.fetch, port: o.puerto });
    console.log(`Replyline escuchando en http://localhost:${o.puerto}`);
  });

program.parseAsync();
