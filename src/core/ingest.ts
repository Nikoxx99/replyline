// Ingest: turns PDF, Word, HTML and web pages into text documents for the knowledge base.
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";

export type Loaded = { title: string; content: string };

export const SUPPORTED_EXTENSIONS = [".md", ".markdown", ".txt", ".pdf", ".docx", ".html", ".htm"];

/** Text file format: a first line "# Title" is the title; the rest is the content. */
export function parseMarkdown(text: string, fallbackTitle: string): Loaded {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const m = clean.match(/^#[ \t]+(.+)\n+([\s\S]*)$/);
  return m ? { title: m[1].trim(), content: m[2].trim() } : { title: fallbackTitle, content: clean.trim() };
}

/** Tidies whitespace: no extra blank lines and no trailing spaces. */
function tidy(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t\u00a0]+\n/g, "\n").replace(/[ \t\u00a0]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

const SKIP = new Set(["script", "style", "noscript", "template", "svg", "iframe", "nav", "footer", "header", "form", "button", "aside"]);
const RAW_TEXT = new Set(["script", "style", "noscript", "template"]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "blockquote", "pre", "figure", "figcaption", "dl", "dt", "dd", "address", "table", "thead", "tbody", "ul", "ol"]);

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  ndash: "–", mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", yen: "¥", bull: "•", middot: "·",
  laquo: "«", raquo: "»", times: "×", divide: "÷",
};

function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (m, hex, dec, named) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (dec) {
      const cp = parseInt(dec, 10);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[named.toLowerCase()] ?? m;
  });
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

type HtmlToken =
  | { kind: "text"; text: string }
  | { kind: "open"; tag: string; rawAttrs: string; selfClosing: boolean; start: number; end: number }
  | { kind: "close"; tag: string; start: number; end: number };

function* tokenizeHtml(html: string): Generator<HtmlToken> {
  const len = html.length;
  let i = 0;
  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      if (i < len) yield { kind: "text", text: html.slice(i) };
      return;
    }
    if (lt > i) yield { kind: "text", text: html.slice(i, lt) };

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", lt)) {
      const end = html.indexOf("]]>", lt + 9);
      const stop = end === -1 ? len : end;
      yield { kind: "text", text: html.slice(lt + 9, stop) };
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const gt = html.indexOf(">", lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    // Find tag end respecting quoted attributes.
    let j = lt + 1;
    let quote = "";
    while (j < len) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      j++;
    }
    if (j >= len) {
      yield { kind: "text", text: html.slice(lt) };
      return;
    }

    const inside = html.slice(lt + 1, j).trim();
    const end = j + 1;
    i = end;

    if (!inside) continue;
    if (inside[0] === "/") {
      const tag = inside.slice(1).trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (tag) yield { kind: "close", tag, start: lt, end };
      continue;
    }

    const selfClosing = inside.endsWith("/");
    const body = selfClosing ? inside.slice(0, -1).trim() : inside;
    const sp = body.search(/[\s/]/);
    const tag = (sp === -1 ? body : body.slice(0, sp)).toLowerCase();
    if (!/^[a-z][a-z0-9:-]*$/.test(tag)) {
      yield { kind: "text", text: html.slice(lt, end) };
      continue;
    }
    const rawAttrs = sp === -1 ? "" : body.slice(sp + 1);
    yield { kind: "open", tag, rawAttrs, selfClosing: selfClosing || VOID.has(tag), start: lt, end };

    if (!selfClosing && RAW_TEXT.has(tag)) {
      const closeRe = new RegExp(`</${tag}\\s*>`, "ig");
      closeRe.lastIndex = i;
      const m = closeRe.exec(html);
      if (m) {
        yield { kind: "close", tag, start: m.index, end: m.index + m[0].length };
        i = m.index + m[0].length;
      } else {
        i = len;
      }
    }
  }
}

function extractSection(html: string, target: string): string | null {
  let depth = 0;
  let contentStart = -1;
  for (const tok of tokenizeHtml(html)) {
    if (tok.kind === "open" && tok.tag === target && !tok.selfClosing) {
      if (depth === 0) contentStart = tok.end;
      depth++;
    } else if (tok.kind === "close" && tok.tag === target && depth > 0) {
      depth--;
      if (depth === 0 && contentStart !== -1) return html.slice(contentStart, tok.start);
    }
  }
  return contentStart !== -1 ? html.slice(contentStart) : null;
}

function stripTagsText(fragment: string): string {
  const parts: string[] = [];
  for (const tok of tokenizeHtml(fragment)) {
    if (tok.kind === "text") parts.push(decodeEntities(tok.text));
  }
  return parts.join("").replace(/\s+/g, " ").trim();
}

function extractLinks(html: string): string[] {
  const hrefs: string[] = [];
  for (const tok of tokenizeHtml(html)) {
    if (tok.kind === "open" && tok.tag === "a" && tok.rawAttrs) {
      const attrs = parseAttrs(tok.rawAttrs);
      if (attrs.href) hrefs.push(attrs.href);
    }
  }
  return hrefs;
}

/** HTML → text with minimal structure (headings, lists, tables), which is what helps search. */
export function htmlToText(html: string): Loaded {
  const h1 = extractSection(html, "h1");
  const titleTag = extractSection(html, "title");
  const title = (h1 ? stripTagsText(h1) : "") || (titleTag ? stripTagsText(titleTag) : "");
  const body = extractSection(html, "main") ?? extractSection(html, "article") ?? extractSection(html, "body") ?? html;

  const out: string[] = [];
  const skipStack: string[] = [];
  let headingLevel = 0;
  let headingBuf: string[] = [];

  for (const tok of tokenizeHtml(body)) {
    if (skipStack.length > 0) {
      if (tok.kind === "open" && !tok.selfClosing && tok.tag === skipStack.at(-1)) {
        skipStack.push(tok.tag);
      } else if (tok.kind === "close" && tok.tag === skipStack.at(-1)) {
        skipStack.pop();
      }
      continue;
    }

    if (tok.kind === "text") {
      const clean = decodeEntities(tok.text).replace(/\s+/g, " ");
      if (headingLevel > 0) headingBuf.push(clean);
      else out.push(clean);
      continue;
    }

    if (tok.kind === "open") {
      const tag = tok.tag;
      let hidden = SKIP.has(tag);
      if (!hidden && tok.rawAttrs && (tok.rawAttrs.includes("hidden") || tok.rawAttrs.includes("aria-hidden"))) {
        const attrs = parseAttrs(tok.rawAttrs);
        hidden = attrs["aria-hidden"] === "true" || "hidden" in attrs;
      }
      if (hidden) {
        if (!tok.selfClosing) skipStack.push(tag);
        continue;
      }
      const h = tag.match(/^h([1-6])$/);
      if (h && !tok.selfClosing) {
        headingLevel = Number(h[1]);
        headingBuf = [];
        continue;
      }
      if (headingLevel > 0) continue;
      if (tag === "br") {
        out.push("\n");
      } else if (tag === "li") {
        out.push("\n- ");
      } else if (tag === "tr") {
        out.push("\n");
      } else if (BLOCK.has(tag)) {
        out.push("\n\n");
      }
      continue;
    }

    // Closing tag.
    const tag = tok.tag;
    if (headingLevel > 0) {
      if (tag === `h${headingLevel}`) {
        const text = headingBuf.join("").replace(/\s+/g, " ").trim();
        out.push(`\n\n${"#".repeat(headingLevel)} ${text}\n\n`);
        headingLevel = 0;
        headingBuf = [];
      }
      continue;
    }
    if (tag === "td" || tag === "th") out.push(" | ");
    if (BLOCK.has(tag)) out.push("\n\n");
  }

  const content = tidy(out.join("").split("\n").map((l) => l.replace(/\s*\|\s*$/, "").trim()).join("\n"));
  return { title, content };
}

export async function pdfToText(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: false });
  return tidy(text.join("\n\n"));
}

export async function docxToText(bytes: Uint8Array): Promise<Loaded> {
  const mammoth = (await import("mammoth")).default;
  // Going through HTML keeps headings, lists and tables better than plain text.
  const { value } = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) });
  return htmlToText(`<body>${value}</body>`);
}

/** Reads a supported file and returns its title and content. */
export async function loadFile(path: string): Promise<Loaded> {
  const ext = extname(path).toLowerCase();
  const fallback = basename(path, extname(path));
  const bytes = readFileSync(path);
  switch (ext) {
    case ".md": case ".markdown": case ".txt":
      return parseMarkdown(bytes.toString("utf8"), fallback);
    case ".pdf":
      return { title: fallback, content: await pdfToText(new Uint8Array(bytes)) };
    case ".docx": {
      const d = await docxToText(new Uint8Array(bytes));
      // In Word the first heading is usually the document title.
      const m = d.content.match(/^#\s+(.+)\n+([\s\S]*)$/);
      return m ? { title: m[1].trim(), content: m[2].trim() } : { title: fallback, content: d.content };
    }
    case ".html": case ".htm": {
      const d = htmlToText(bytes.toString("utf8"));
      return { title: d.title || fallback, content: d.content };
    }
    default:
      throw new Error(`Unsupported format: ${ext || "(no extension)"}. Use ${SUPPORTED_EXTENSIONS.join(", ")}.`);
  }
}

export type WebPage = Loaded & { url: string; links: string[] };

/** Downloads a page (HTML, PDF or text) and extracts its content and its same-site links. */
export async function fetchPage(url: string): Promise<WebPage> {
  const res = await fetch(url, {
    headers: { "User-Agent": "Replyline/0.3 (+https://github.com/Nikoxx99/replyline)", Accept: "text/html,application/pdf,text/plain;q=0.9,*/*;q=0.5" },
    signal: AbortSignal.timeout(20_000), redirect: "follow",
  });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  const finalUrl = res.url || url;
  const type = res.headers.get("content-type") ?? "";
  const fallback = new URL(finalUrl).pathname.split("/").filter(Boolean).pop() ?? new URL(finalUrl).hostname;
  if (type.includes("pdf")) {
    return { url: finalUrl, title: fallback, content: await pdfToText(new Uint8Array(await res.arrayBuffer())), links: [] };
  }
  const text = await res.text();
  if (!type.includes("html")) return { url: finalUrl, ...parseMarkdown(text, fallback), links: [] };

  const page = htmlToText(text);
  const base = new URL(finalUrl);
  const links = new Set<string>();
  for (const href of extractLinks(text)) {
    try {
      const u = new URL(href, base);
      u.hash = "";
      if (u.origin === base.origin && /^https?:$/.test(u.protocol) && !/\.(jpe?g|png|gif|webp|svg|zip|mp4|mp3|css|js)$/i.test(u.pathname)) links.add(u.toString());
    } catch { /* invalid link */ }
  }
  return { url: finalUrl, title: page.title || fallback, content: page.content, links: [...links] };
}

/** Crawls a site from a URL, staying on the same origin, up to `max` pages. */
export async function crawl(start: string, max = 1, onPage?: (p: WebPage | { url: string; error: string }) => void): Promise<WebPage[]> {
  const queue = [start];
  const seen = new Set<string>();
  const pages: WebPage[] = [];
  while (queue.length && pages.length < max) {
    const url = queue.shift()!;
    if (seen.has(url)) continue;
    seen.add(url);
    try {
      const p = await fetchPage(url);
      seen.add(p.url);
      if (p.content.length >= 40) {
        pages.push(p);
        onPage?.(p);
      }
      for (const l of p.links) if (!seen.has(l)) queue.push(l);
    } catch (e: any) {
      onPage?.({ url, error: String(e?.message ?? e) });
    }
  }
  return pages;
}
