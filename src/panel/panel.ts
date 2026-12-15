// Panel web por empresa: revisar FAQs aprendidas, ver métricas y correr las pruebas.
// Acceso: replyline empresa panel <slug> imprime un enlace privado; al abrirlo queda una cookie de sesión.
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { html, raw } from "hono/html";
import { createHash } from "node:crypto";
import { getTenant, checkPanelToken, type Tenant } from "../core/tenants.js";
import { listFaqs, approveFaq, rejectFaq } from "../core/learning.js";
import { getMetrics, CATEGORY_LABELS, pct } from "../core/metrics.js";
import { addDocument } from "../core/knowledge.js";
import { listCases, listRuns, runEvals } from "../core/evals.js";
import { page, icon, fmtDate } from "./layout.js";

type Env = { Variables: { tenant: Tenant; csrf: string } };

const COOKIE = "rl_panel";
const csrfFor = (token: string) => createHash("sha256").update(`${token}:csrf`).digest("hex").slice(0, 32);

const FLASH: Record<string, { text: string; bad?: boolean }> = {
  aprobadas: { text: "Listo: las FAQs aprobadas ya están en el conocimiento." },
  rechazadas: { text: "FAQs rechazadas." },
  nada: { text: "No seleccionaste ninguna FAQ.", bad: true },
  agregado: { text: "Respuesta agregada al conocimiento. El agente ya la usa." },
  vacio: { text: "Escribe la respuesta antes de guardarla.", bad: true },
  corrida: { text: "Pruebas terminadas." },
  sinpruebas: { text: "Esta empresa no tiene pruebas. Agrégalas con: replyline eval agregar \"<pregunta>\"", bad: true },
  error: { text: "No se pudo completar la acción. Revisa el registro del servidor.", bad: true },
};

const isHttps = (c: Context) => c.req.header("x-forwarded-proto") === "https" || new URL(c.req.url).protocol === "https:";

export function createPanel() {
  const panel = new Hono<Env>();

  // Entrada con el enlace privado: guarda la sesión y quita el token de la URL.
  panel.get("/:slug", async (c) => {
    const slug = c.req.param("slug");
    const tenant = await getTenant(slug).catch(() => null);
    const token = c.req.query("token");
    if (!tenant || !checkPanelToken(tenant, token)) {
      return c.html(html`<!doctype html><meta charset="utf-8"><title>Enlace no válido</title>
<p style="font-family:system-ui;padding:32px">Este enlace no es válido o ya se reemplazó. Pide uno nuevo con <code>replyline empresa panel ${slug}</code>.</p>`, 401);
    }
    setCookie(c, COOKIE, token!, {
      path: `/panel/${encodeURIComponent(slug)}`, httpOnly: true, sameSite: "Strict", secure: isHttps(c), maxAge: 60 * 60 * 24 * 30,
    });
    return c.redirect(`/panel/${encodeURIComponent(slug)}/faqs`);
  });

  panel.use("/:slug/*", async (c, next) => {
    const tenant = await getTenant(c.req.param("slug")!).catch(() => null);
    const token = getCookie(c, COOKIE);
    if (!tenant || !checkPanelToken(tenant, token)) {
      return c.html(html`<!doctype html><meta charset="utf-8"><title>Sesión vencida</title>
<p style="font-family:system-ui;padding:32px">Tu sesión no es válida. Abre otra vez el enlace del panel o pide uno nuevo con <code>replyline empresa panel</code>.</p>`, 401);
    }
    c.set("tenant", tenant);
    c.set("csrf", csrfFor(token!));
    if (c.req.method === "POST") {
      const origin = c.req.header("origin");
      if (origin && new URL(origin).host !== c.req.header("host")) return c.text("Origen no permitido", 403);
      const body = await c.req.parseBody({ all: true });
      if (body.csrf !== c.get("csrf")) return c.text("Formulario vencido: recarga la página.", 403);
    }
    await next();
  });

  const base = (t: Tenant) => `/panel/${encodeURIComponent(t.slug)}`;
  const csrfField = (c: Context<Env>) => html`<input type="hidden" name="csrf" value="${c.get("csrf")}">`;
  const flash = (c: Context<Env>) => FLASH[c.req.query("ok") ?? ""];

  // ---------- FAQs ----------
  panel.get("/:slug/faqs", async (c) => {
    const t = c.get("tenant");
    const estado = ["pending", "approved", "rejected"].includes(c.req.query("estado") ?? "") ? c.req.query("estado")! : "pending";
    const faqs = await listFaqs(t.id, estado);
    const pending = estado === "pending";
    const filter = html`<form method="get"><select name="estado" aria-label="Estado" onchange="this.form.submit()">
      ${[["pending", "Por revisar"], ["approved", "Aprobadas"], ["rejected", "Rechazadas"]].map(([v, l]) =>
        html`<option value="${v}" ${v === estado ? raw("selected") : ""}>${l}</option>`)}
      </select><noscript><button class="btn">Ver</button></noscript></form>`;

    const rows = faqs.map((f) => html`<tr>
      ${pending ? html`<td class="sel"><label class="selbox"><input type="checkbox" name="sel" value="${f.id}" aria-label="Seleccionar"><span class="m-only">Seleccionar</span></label></td>` : ""}
      <td data-label="Pregunta">${pending ? html`<input type="text" name="q_${f.id}" value="${f.question}" aria-label="Pregunta">` : f.question}</td>
      <td data-label="Respuesta">${pending ? html`<textarea name="a_${f.id}" rows="2" aria-label="Respuesta">${f.answer}</textarea>` : f.answer}</td>
      <td data-label="Origen" class="faint">Conversación ${f.conversation_id ?? "—"}<br>${fmtDate(f.created_at)}</td>
      <td class="end">${pending
        ? html`<button class="btn" name="action" value="approve:${f.id}">${icon("check")}Aprobar</button>
               <button class="btn danger" name="action" value="reject:${f.id}" aria-label="Rechazar">${icon("x")}</button>`
        : html`<span class="badge ${f.status === "approved" ? "ok" : "bad"}">${icon(f.status === "approved" ? "check" : "x", 12)}${f.status === "approved" ? "Aprobada" : "Rechazada"}</span>`}</td>
    </tr>`);

    const body = html`
      <div class="bar"><h1>FAQs aprendidas</h1><span class="faint">${faqs.length}</span><div class="grow"></div>${filter}</div>
      ${faqs.length === 0
        ? html`<div class="empty">${pending ? "No hay FAQs por revisar. Aparecen cuando se resuelve una conversación en Chatwoot." : "Nada por aquí todavía."}</div>`
        : html`<form method="post" action="${base(t)}/faqs">${csrfField(c)}
          <table class="cards"><thead><tr>${pending ? html`<th class="sel"><input type="checkbox" aria-label="Seleccionar todas" onclick="for(const b of this.form.querySelectorAll('[name=sel]'))b.checked=this.checked"></th>` : ""}
          <th class="col-q">Pregunta</th><th class="col-a">Respuesta</th><th>Origen</th><th class="end">${pending ? "Acción" : "Estado"}</th></tr></thead>
          <tbody>${rows}</tbody></table>
          ${pending ? html`<div class="sticky"><div class="row">
            <span class="muted grow">Revisa y corrige antes de aprobar: lo aprobado entra al conocimiento.</span>
            <button class="btn primary" name="action" value="approve-selected">${icon("check")}Aprobar seleccionadas</button>
            <button class="btn danger" name="action" value="reject-selected">${icon("x")}Rechazar seleccionadas</button></div></div>` : ""}
        </form>`}`;
    return c.html(page({ title: "FAQs", tenantName: t.name, slug: t.slug, tab: "faqs", body, flash: flash(c) }));
  });

  panel.post("/:slug/faqs", async (c) => {
    const t = c.get("tenant");
    const form = await c.req.parseBody({ all: true });
    const action = String(form.action ?? "");
    const [verb, one] = action.split(":");
    const selected = one ? [one] : ([] as string[]).concat((form.sel as string[] | string | undefined) ?? []);
    if (!selected.length) return c.redirect(`${base(t)}/faqs?ok=nada`);
    try {
      for (const id of selected) {
        if (verb.startsWith("approve")) {
          await approveFaq(t.id, id, { question: String(form[`q_${id}`] ?? "").trim() || undefined, answer: String(form[`a_${id}`] ?? "").trim() || undefined, reviewer: "panel" });
        } else {
          await rejectFaq(t.id, id, "panel");
        }
      }
    } catch (e) {
      console.error(`[${t.slug}] panel`, e);
      return c.redirect(`${base(t)}/faqs?ok=error`);
    }
    return c.redirect(`${base(t)}/faqs?ok=${verb.startsWith("approve") ? "aprobadas" : "rechazadas"}`);
  });

  // ---------- Métricas ----------
  panel.get("/:slug/metricas", async (c) => {
    const t = c.get("tenant");
    const days = [7, 30, 90].includes(Number(c.req.query("dias"))) ? Number(c.req.query("dias")) : 30;
    const m = await getMetrics(t.id, days);
    const maxReason = Math.max(1, ...m.handoffReasons.map((r) => r.count));
    const period = html`<form method="get"><select name="dias" aria-label="Periodo" onchange="this.form.submit()">
      ${[7, 30, 90].map((d) => html`<option value="${d}" ${d === days ? raw("selected") : ""}>Últimos ${d} días</option>`)}
      </select><noscript><button class="btn">Ver</button></noscript></form>`;

    const body = html`
      <div class="bar"><h1>Métricas</h1><div class="grow"></div>${period}</div>
      <div class="kpis">
        <div class="kpi"><span class="muted">Conversaciones</span><b>${m.conversations.toLocaleString("es-CO")}</b></div>
        <div class="kpi"><span class="muted">Resueltas sin humano</span><b>${pct(m.resolutionRate)}</b><span class="faint">${m.withoutHuman} de ${m.conversations}</span></div>
        <div class="kpi"><span class="muted">Respuestas del bot</span><b>${m.answers.toLocaleString("es-CO")}</b></div>
        <div class="kpi"><span class="muted">Pasadas a humano</span><b>${m.handoffs.toLocaleString("es-CO")}</b></div>
      </div>
      <div class="cols">
        <div class="section"><h2>Motivos de traspaso</h2>
          ${m.handoffReasons.length === 0 ? html`<p class="muted">Sin traspasos en el periodo.</p>` : m.handoffReasons.map((r) => html`
            <div class="meter"><span>${CATEGORY_LABELS[r.category] ?? r.category}</span>
            <div class="track"><div class="fill" style="width:${Math.round((r.count / maxReason) * 100)}%"></div></div>
            <span class="num" style="text-align:right">${r.count}</span></div>`)}
        </div>
        <div class="section"><h2>Documentos más usados</h2>
          ${m.topDocuments.length === 0 ? html`<p class="muted">Todavía no hay respuestas con fuentes.</p>` : html`
          <table><thead><tr><th>Documento</th><th class="num">Usos</th></tr></thead>
          <tbody>${m.topDocuments.map((d) => html`<tr><td>${d.title}</td><td class="num">${d.count}</td></tr>`)}</tbody></table>`}
        </div>
      </div>
      <div class="section"><h2>Preguntas sin respuesta</h2>
        <p class="muted" style="margin-top:0">Lo que preguntaron y el conocimiento no cubría. Respóndelas aquí y el agente las usa desde ya.</p>
        ${m.unanswered.length === 0 ? html`<div class="empty">Ninguna en el periodo.</div>` : html`
        <table class="cards"><thead><tr><th>Pregunta</th><th class="num">Veces</th><th>Última</th><th class="end">Acción</th></tr></thead><tbody>
        ${m.unanswered.map((u) => html`<tr><td data-label="Pregunta">${u.question}</td><td class="num" data-label="Veces">${u.count}</td>
          <td data-label="Última" class="faint">${fmtDate(u.last)}</td>
          <td class="end"><details><summary>${icon("plus")} Responder</summary>
            <form method="post" action="${base(t)}/conocimiento" class="stack" style="min-width:280px;text-align:left">${csrfField(c)}
              <input type="hidden" name="pregunta" value="${u.question}">
              <textarea name="respuesta" rows="3" placeholder="La respuesta que debe dar el agente" required></textarea>
              <button class="btn primary">${icon("check")}Guardar</button></form></details></td></tr>`)}
        </tbody></table>`}
      </div>
      ${m.tools.length || m.media.length ? html`<div class="cols">
        <div class="section"><h2>Herramientas usadas</h2>${m.tools.length === 0 ? html`<p class="muted">Ninguna.</p>` : html`
          <table><thead><tr><th>Herramienta</th><th class="num">Llamadas</th></tr></thead><tbody>
          ${m.tools.map((x) => html`<tr><td>${x.name}</td><td class="num">${x.count}</td></tr>`)}</tbody></table>`}</div>
        <div class="section"><h2>Imágenes y notas de voz</h2>${m.media.length === 0 ? html`<p class="muted">Ninguna.</p>` : html`
          <table><thead><tr><th>Tipo</th><th class="num">Leídas</th><th class="num">Con error</th></tr></thead><tbody>
          ${m.media.map((x) => html`<tr><td>${{ audio: "Notas de voz", image: "Imágenes", other: "Otros adjuntos" }[x.kind] ?? x.kind}</td><td class="num">${x.ok}</td><td class="num">${x.failed}</td></tr>`)}</tbody></table>`}</div>
      </div>` : ""}`;
    return c.html(page({ title: "Métricas", tenantName: t.name, slug: t.slug, tab: "metricas", body, flash: flash(c) }));
  });

  panel.post("/:slug/conocimiento", async (c) => {
    const t = c.get("tenant");
    const form = await c.req.parseBody();
    const question = String(form.pregunta ?? "").trim();
    const answer = String(form.respuesta ?? "").trim();
    if (!question || !answer) return c.redirect(`${base(t)}/metricas?ok=vacio`);
    await addDocument(t.id, {
      title: question, content: `Pregunta: ${question}\nRespuesta: ${answer}`, source: "manual", sourceRef: "panel", tags: ["sin-respuesta"],
    });
    return c.redirect(`${base(t)}/metricas?ok=agregado`);
  });

  // ---------- Pruebas ----------
  panel.get("/:slug/pruebas", async (c) => {
    const t = c.get("tenant");
    const [cases, runs] = await Promise.all([listCases(t.id), listRuns(t.id, 1)]);
    const run = runs[0];
    const body = html`
      <div class="bar"><h1>Pruebas</h1>
        ${run ? html`<span class="badge ${run.passed === run.total ? "ok" : "bad"}">${run.passed} de ${run.total} pasan</span>
          <span class="faint">${fmtDate(run.created_at)} · ${run.model}</span>` : ""}
        <div class="grow"></div>
        <form method="post" action="${base(t)}/pruebas">${csrfField(c)}
          <button class="btn primary" ${cases.length ? "" : raw("disabled")}>${icon("play")}Correr ${cases.length} pruebas</button></form>
      </div>
      ${!run ? html`<div class="empty">${cases.length
        ? "Todavía no se han corrido. Córrelas para ver cómo responde el agente."
        : html`No hay pruebas. Agrégalas desde la terminal con <code>replyline eval agregar "¿Hacen envíos?" --debe-incluir envío</code>.`}</div>`
      : html`<table class="cards"><thead><tr><th>Estado</th><th>Pregunta</th><th>Respuesta del agente</th><th>Qué falló</th></tr></thead><tbody>
        ${run.results.map((r) => html`<tr>
          <td data-label="Estado"><span class="badge ${r.passed ? "ok" : "bad"}">${icon(r.passed ? "check" : "x", 12)}${r.passed ? "Pasa" : "Falla"}</span></td>
          <td data-label="Pregunta">${r.question}</td>
          <td data-label="Respuesta"><div class="reply">${r.kind === "handoff" ? html`<span class="badge warn">Pasa a humano</span> ${r.reason ?? ""}` : r.reply}</div>
            ${r.sources.length ? html`<div class="faint">Fuentes: ${r.sources.join(" · ")}</div>` : ""}</td>
          <td data-label="Qué falló">${r.failures.length ? r.failures.join("; ") : html`<span class="faint">—</span>`}</td></tr>`)}
      </tbody></table>`}`;
    return c.html(page({ title: "Pruebas", tenantName: t.name, slug: t.slug, tab: "pruebas", body, flash: flash(c) }));
  });

  panel.post("/:slug/pruebas", async (c) => {
    const t = c.get("tenant");
    try {
      await runEvals(t);
    } catch (e: any) {
      if (/No hay pruebas/.test(e?.message)) return c.redirect(`${base(t)}/pruebas?ok=sinpruebas`);
      console.error(`[${t.slug}] panel`, e);
      return c.redirect(`${base(t)}/pruebas?ok=error`);
    }
    return c.redirect(`${base(t)}/pruebas?ok=corrida`);
  });

  return panel;
}

