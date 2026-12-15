#!/usr/bin/env node
// CLI de Replyline: gestiona empresas, conocimiento y lo que el agente aprende.
import { Command } from "commander";
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync, mkdtempSync } from "node:fs";
import { join, basename, extname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { serve } from "@hono/node-server";
import { pool, migrate } from "../core/db.js";
import { config } from "../core/config.js";
import { resolveTenant, createTenant, updateTenant, listTenants, getTenant } from "../core/tenants.js";
import {
  addDocument, updateDocument, deleteDocument, listDocuments, getDocument, search,
} from "../core/knowledge.js";
import { listFaqs, approveFaq, rejectFaq, learnFromConversation } from "../core/learning.js";
import { saveMessage } from "../core/conversations.js";
import { answer } from "../core/agent.js";
import { createApp } from "../channels/webhook.js";
import { ChatwootClient } from "../channels/chatwoot.js";

const program = new Command();
program
  .name("replyline")
  .description("Agente de atención al cliente sobre Chatwoot, con conocimiento propio por empresa.")
  .version("0.1.0")
  .option("-e, --empresa <slug>", "empresa sobre la que se trabaja (o REPLYLINE_TENANT)");

const tenant = () => resolveTenant(program.opts().empresa);
const short = (id: string) => id.slice(0, 8);
const tags = (s?: string) => (s ? s.split(",").map((t) => t.trim()).filter(Boolean) : undefined);
const print = (json: boolean, data: unknown, human: () => void) => (json ? console.log(JSON.stringify(data, null, 2)) : human());

function run(fn: (...args: any[]) => Promise<void>) {
  return async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (e: any) {
      console.error(`Error: ${e.message ?? e}`);
      process.exitCode = 1;
    } finally {
      await pool.end().catch(() => {});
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
  const editor = process.env.VISUAL ?? process.env.EDITOR ?? "nano";
  const r = spawnSync(editor, [file], { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`El editor ${editor} terminó con error.`);
  return readFileSync(file, "utf8");
}

/** Formato de archivo: la primera línea "# Título" es el título; el resto, el contenido. */
function parseMarkdown(text: string, fallbackTitle: string) {
  const m = text.match(/^#\s+(.+)\n+([\s\S]*)$/);
  return m ? { title: m[1].trim(), content: m[2].trim() } : { title: fallbackTitle, content: text.trim() };
}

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
    console.log(`Webhook: <tu-servidor>/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`);
  }));
emp.command("editar <slug>").alias("edit")
  .option("-n, --nombre <nombre>")
  .option("--chatwoot-url <url>")
  .option("--cuenta <id>", "id de la cuenta en Chatwoot", Number)
  .option("--token-bot <token>")
  .option("--instrucciones <archivo>")
  .action(run(async (slug, o) => {
    const t = await updateTenant(slug, {
      name: o.nombre, chatwoot_url: o.chatwootUrl, chatwoot_account_id: o.cuenta, chatwoot_bot_token: o.tokenBot,
      system_prompt: o.instrucciones ? readFileSync(o.instrucciones, "utf8") : undefined,
    });
    console.log(`Empresa "${t.name}" actualizada.`);
  }));
emp.command("listar").alias("ls").option("--json").action(run(async (o) => {
  const rows = await listTenants();
  print(o.json, rows.map(({ chatwoot_bot_token, webhook_secret, ...r }) => r), () => {
    if (!rows.length) return console.log("No hay empresas. Crea una con: replyline empresa crear <slug> -n <nombre>");
    for (const t of rows) console.log(`${t.slug.padEnd(20)} ${t.name}  ${t.chatwoot_url ?? "(sin Chatwoot)"}`);
  });
}));
emp.command("webhook <slug>").description("muestra la URL que se pega en el Agent Bot de Chatwoot")
  .option("--base-url <url>", "URL pública de este servidor", `http://localhost:${config.port}`)
  .action(run(async (slug, o) => {
    const t = await getTenant(slug);
    console.log(`${o.baseUrl.replace(/\/$/, "")}/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`);
  }));

// ---------------- conocimiento ----------------
const kb = program.command("conocimiento").alias("kb").description("lo que el agente sabe de la empresa");
kb.command("agregar [archivo]").alias("add").description("agrega un documento desde un archivo o desde --texto")
  .option("-t, --titulo <titulo>")
  .option("--texto <texto>", "contenido directo, en vez de un archivo")
  .option("--etiquetas <lista>", "separadas por coma, p. ej. precios,envios")
  .action(run(async (archivo, o) => {
    const t = await tenant();
    if (!archivo && !o.texto) throw new Error("Pasa un archivo o --texto.");
    const raw = archivo ? readFileSync(archivo, "utf8") : o.texto;
    const parsed = parseMarkdown(raw, o.titulo ?? (archivo ? basename(archivo, extname(archivo)) : raw.slice(0, 60)));
    const r = await addDocument(t.id, {
      title: o.titulo ?? parsed.title, content: parsed.content, tags: tags(o.etiquetas),
      source: archivo ? "file" : "manual", sourceRef: archivo,
    });
    console.log(`Agregado ${short(r.id)} (${r.chunks} fragmentos).`);
  }));
kb.command("importar <carpeta>").alias("import").description("agrega todos los .md y .txt de una carpeta")
  .option("--etiquetas <lista>")
  .action(run(async (carpeta, o) => {
    const t = await tenant();
    const files = readdirSync(carpeta).filter((f) => /\.(md|txt)$/i.test(f) && statSync(join(carpeta, f)).isFile());
    for (const f of files) {
      const p = parseMarkdown(readFileSync(join(carpeta, f), "utf8"), basename(f, extname(f)));
      const r = await addDocument(t.id, { ...p, tags: tags(o.etiquetas), source: "file", sourceRef: join(carpeta, f) });
      console.log(`${short(r.id)}  ${p.title}  (${r.chunks} fragmentos)`);
    }
    console.log(`${files.length} documentos importados.`);
  }));
kb.command("listar").alias("ls")
  .option("--etiqueta <etiqueta>").option("--origen <origen>", "manual | file | faq").option("--json")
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
      title: o.titulo, content: o.texto ?? (o.archivo ? readFileSync(o.archivo, "utf8") : undefined), tags: tags(o.etiquetas),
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
    for (const d of rows) {
      const name = `${short(d.id)}-${d.title.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").slice(0, 50)}.md`;
      writeFileSync(join(carpeta, name), `# ${d.title}\n\n${d.content}\n`);
    }
    console.log(`${rows.length} documentos exportados a ${carpeta}.`);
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
        await saveMessage(t.id, { conversationId: id, chatwootMessageId: m.id, role, content: m.content });
      }
    }
    const faqs = await learnFromConversation(t.id, id);
    console.log(faqs.length ? `${faqs.length} FAQs propuestas. Revísalas con: replyline faq pendientes` : "No salió ninguna FAQ reutilizable.");
  }));

// ---------------- probar y servir ----------------
program.command("preguntar <texto...>").alias("ask").description("pregúntale al agente desde la terminal")
  .option("--json")
  .action(run(async (words: string[], o) => {
    const t = await tenant();
    const r = await answer(t, [], words.join(" "));
    print(o.json, r, () => {
      console.log(r.kind === "handoff" ? `→ Pasaría a un humano (${r.reason})\n${r.text}` : r.text);
      if (r.sources.length) console.log(`\nFuentes: ${r.sources.map((s) => `${s.title} (${short(s.document_id)})`).join("; ")}`);
    });
  }));
program.command("servir").alias("serve").description("arranca el receptor de webhooks de Chatwoot")
  .option("-p, --puerto <puerto>", "puerto", Number, config.port)
  .action(async (o) => {
    const app = createApp();
    serve({ fetch: app.fetch, port: o.puerto });
    console.log(`Replyline escuchando en http://localhost:${o.puerto}`);
  });

program.parseAsync();
