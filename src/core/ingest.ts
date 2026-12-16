// Ingest: turns Markdown, text, PDF, Word (.docx), HTML and web pages into text documents.
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { inflateRawSync } from "node:zlib";

export type Loaded = { title: string; content: string };
export type WebPage = Loaded & { url: string; links: string[] };

export const SUPPORTED_EXTENSIONS = [".md", ".markdown", ".txt", ".pdf", ".docx", ".html", ".htm"];

/** Text file format: a first line "# Title" is the title; the rest is the content. */
export function parseMarkdown(text: string, fallbackTitle: string): Loaded {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const m = clean.match(/^#[ \t]+(.+)\n+([\s\S]*)$/);
  return m ? { title: m[1].trim(), content: m[2].trim() } : { title: fallbackTitle, content: clean.trim() };
}

/** Tidies whitespace: no extra blank lines and no trailing spaces. */
const tidy = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[ \t\u00a0]+\n/g, "\n").replace(/[ \t\u00a0]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();

const SKIP = new Set(["script", "style", "noscript", "template", "svg", "iframe", "nav", "footer", "header", "form", "button", "aside"]);
const RAW_TEXT = new Set(["script", "style", "noscript", "template"]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "blockquote", "pre", "figure", "figcaption", "dl", "dt", "dd", "address", "table", "thead", "tbody", "ul", "ol"]);
const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", euro: "€",
  pound: "£", yen: "¥", bull: "•", middot: "·", laquo: "«", raquo: "»", times: "×", divide: "÷",
};

const decodeEntities = (s: string) => !s.includes("&") ? s : s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (m, hx, dec, nm) => {
  if (hx || dec) {
    const cp = parseInt(hx || dec, hx ? 16 : 10);
    return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  }
  return ENTITIES[nm.toLowerCase()] ?? m;
});

function attrValue(raw: string, name: string): string | undefined {
  const m = raw.match(new RegExp(`(?:^|\\s)${name}(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+)))?(?=\\s|$)`, "i"));
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? "") : undefined;
}

/** Extracts inner HTML of the first balanced `<tag>...</tag>` (case-insensitive). */
function extractTag(html: string, tag: string): string | null {
  const re = new RegExp(`<(/?)${tag}(?=[\\s/>])([^>]*)>`, "gi");
  let depth = 0, start = -1, m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const closing = m[1] === "/", self = m[2].trimEnd().endsWith("/");
    if (!closing && !self) {
      if (depth++ === 0) start = m.index + m[0].length;
    } else if (closing && depth > 0 && --depth === 0) return html.slice(start, m.index);
  }
  return start !== -1 ? html.slice(start) : null;
}

const stripTags = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

/** HTML → structured plain text (headings, lists, tables). */
export function htmlToText(html: string): Loaded {
  const h1 = extractTag(html, "h1"), tt = extractTag(html, "title");
  const title = (h1 ? stripTags(h1) : "") || (tt ? stripTags(tt) : "");
  const body = extractTag(html, "main") ?? extractTag(html, "article") ?? extractTag(html, "body") ?? html;

  const out: string[] = [];
  const skipStack: string[] = [];
  let hLevel = 0, hBuf = "", i = 0;
  const len = body.length;

  while (i < len) {
    const lt = body.indexOf("<", i);
    const textEnd = lt === -1 ? len : lt;
    if (textEnd > i && skipStack.length === 0) {
      const clean = decodeEntities(body.slice(i, textEnd)).replace(/\s+/g, " ");
      if (hLevel) hBuf += clean; else out.push(clean);
    }
    if (lt === -1) break;
    if (body.startsWith("<!--", lt)) { const e = body.indexOf("-->", lt + 4); i = e === -1 ? len : e + 3; continue; }
    if (body.startsWith("<![CDATA[", lt)) {
      const e = body.indexOf("]]>", lt + 9);
      if (skipStack.length === 0) out.push(body.slice(lt + 9, e === -1 ? len : e));
      i = e === -1 ? len : e + 3; continue;
    }
    if (body[lt + 1] === "!" || body[lt + 1] === "?") { const gt = body.indexOf(">", lt + 2); i = gt === -1 ? len : gt + 1; continue; }

    let j = lt + 1, q = "";
    while (j < len) { const c = body[j]; if (q) { if (c === q) q = ""; } else if (c === '"' || c === "'") q = c; else if (c === ">") break; j++; }
    if (j >= len) { if (!skipStack.length) out.push(body.slice(lt)); break; }
    const inside = body.slice(lt + 1, j).trim();
    i = j + 1;
    if (!inside) continue;

    if (inside[0] === "/") {
      const tag = inside.slice(1).trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (skipStack.length) { if (tag === skipStack.at(-1)) skipStack.pop(); continue; }
      if (hLevel) {
        if (tag === `h${hLevel}`) { out.push(`\n\n${"#".repeat(hLevel)} ${hBuf.replace(/\s+/g, " ").trim()}\n\n`); hLevel = 0; hBuf = ""; }
        continue;
      }
      if (tag === "td" || tag === "th") out.push(" | ");
      if (BLOCK.has(tag)) out.push("\n\n");
      continue;
    }

    const selfClosing = inside.endsWith("/");
    const head = selfClosing ? inside.slice(0, -1).trim() : inside;
    const sp = head.search(/[\s/]/);
    const tag = (sp === -1 ? head : head.slice(0, sp)).toLowerCase();
    if (!/^[a-z][a-z0-9:-]*$/.test(tag)) { if (!skipStack.length) out.push(body.slice(lt, i)); continue; }
    const rawAttrs = sp === -1 ? "" : head.slice(sp + 1);
    const isVoid = selfClosing || VOID.has(tag);

    if (!selfClosing && RAW_TEXT.has(tag)) {
      const closeRe = new RegExp(`</${tag}\\s*>`, "ig");
      closeRe.lastIndex = i;
      const m = closeRe.exec(body);
      i = m ? m.index + m[0].length : len;
      continue;
    }
    if (skipStack.length) { if (!isVoid && tag === skipStack.at(-1)) skipStack.push(tag); continue; }
    if (SKIP.has(tag) || (rawAttrs.includes("hidden") && (attrValue(rawAttrs, "aria-hidden") === "true" || attrValue(rawAttrs, "hidden") !== undefined))) {
      if (!isVoid) skipStack.push(tag);
      continue;
    }
    if (!isVoid && /^h[1-6]$/.test(tag)) { hLevel = Number(tag[1]); hBuf = ""; continue; }
    if (hLevel) continue;
    if (tag === "br" || tag === "tr") out.push("\n");
    else if (tag === "li") out.push("\n- ");
    else if (BLOCK.has(tag)) out.push("\n\n");
  }

  return { title, content: tidy(out.join("").split("\n").map((l) => l.replace(/\s*\|\s*$/, "").trim()).join("\n")) };
}

export async function pdfToText(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const { text } = await extractText(await getDocumentProxy(bytes), { mergePages: false });
  return tidy(text.join("\n\n"));
}

/** Reads a named entry from a ZIP archive (STORE or DEFLATE) using Node's built-in zlib. */
function unzipEntry(bytes: Uint8Array, target: string): Buffer | null {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let p = buf.length - 22; p >= Math.max(0, buf.length - 65_557); p--) {
    if (buf.readUInt32LE(p) === 0x06054b50) { eocd = p; break; }
  }
  if (eocd === -1) return null;
  let off = buf.readUInt32LE(eocd + 16);
  const count = buf.readUInt16LE(eocd + 10);
  for (let i = 0; i < count && off + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    if (name !== target) continue;
    const dataOff = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
    const slice = buf.subarray(dataOff, dataOff + compSize);
    if (method === 0) return slice;
    if (method === 8) return inflateRawSync(slice);
    throw new Error(`Unsupported ZIP compression method ${method} in DOCX.`);
  }
  return null;
}

/** Extracts headings, paragraphs, lists and tables directly from a .docx ZIP's word/document.xml. */
export async function docxToText(bytes: Uint8Array): Promise<Loaded> {
  const docBuf = unzipEntry(bytes, "word/document.xml");
  if (!docBuf) throw new Error("Invalid DOCX: missing word/document.xml.");
  const headingStyles = new Map<string, number>();
  const stylesBuf = unzipEntry(bytes, "word/styles.xml");
  if (stylesBuf) {
    for (const m of stylesBuf.toString("utf8").matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>[\s\S]*?<w:name\b[^>]*w:val="([^"]+)"/g)) {
      const h = m[2].match(/^heading\s*([1-6])$/i);
      if (h) headingStyles.set(m[1], Number(h[1]));
      else if (/^title$/i.test(m[2])) headingStyles.set(m[1], 1);
    }
  }
  const xml = docBuf.toString("utf8");
  const blocks: string[] = [];
  const pText = (pXml: string) => {
    let s = "";
    for (const m of pXml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/>/g)) {
      s += m[2] === "tab" ? " " : m[2] ? "\n" : decodeEntities(m[1]);
    }
    return s.trim();
  };
  for (const m of xml.matchAll(/<w:tbl\b[^>]*>([\s\S]*?)<\/w:tbl>|<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    if (m[1] !== undefined) {
      const rows = [...m[1].matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)].map((r) =>
        [...r[1].matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)].map((c) =>
          [...c[1].matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)].map((p) => pText(p[1])).filter(Boolean).join(" "),
        ).join(" | "),
      ).filter(Boolean);
      if (rows.length) blocks.push(rows.join("\n"));
    } else {
      const pXml = m[2];
      const text = pText(pXml);
      if (!text) continue;
      const style = pXml.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/)?.[1] ?? "";
      const lvl = headingStyles.get(style) ?? (style.match(/^Heading([1-6])$/i) ? Number(style.slice(7)) : /^Title$/i.test(style) ? 1 : 0);
      if (lvl) blocks.push(`${"#".repeat(lvl)} ${text}`);
      else if (/<w:numPr\b/.test(pXml)) blocks.push(`- ${text}`);
      else blocks.push(text);
    }
  }
  return { title: "", content: tidy(blocks.join("\n\n")) };
}

/** Reads a supported file and returns its title and content. */
export async function loadFile(path: string): Promise<Loaded> {
  const ext = extname(path).toLowerCase();
  const fallback = basename(path, extname(path));
  const bytes = readFileSync(path);
  switch (ext) {
    case ".md": case ".markdown": case ".txt": return parseMarkdown(bytes.toString("utf8"), fallback);
    case ".pdf": return { title: fallback, content: await pdfToText(new Uint8Array(bytes)) };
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
    default: throw new Error(`Unsupported format: ${ext || "(no extension)"}. Use ${SUPPORTED_EXTENSIONS.join(", ")}.`);
  }
}

/** Downloads a page (HTML, PDF or text) and extracts its content and its same-site links. */
export async function fetchPage(url: string): Promise<WebPage> {
  const res = await fetch(url, {
    headers: { "User-Agent": "Replyline/0.4 (+https://github.com/Nikoxx99/replyline)", Accept: "text/html,application/pdf,text/plain;q=0.9,*/*;q=0.5" },
    signal: AbortSignal.timeout(20_000), redirect: "follow",
  });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  const finalUrl = res.url || url;
  const type = res.headers.get("content-type") ?? "";
  const fallback = new URL(finalUrl).pathname.split("/").filter(Boolean).pop() ?? new URL(finalUrl).hostname;
  if (type.includes("pdf")) return { url: finalUrl, title: fallback, content: await pdfToText(new Uint8Array(await res.arrayBuffer())), links: [] };
  const text = await res.text();
  if (!type.includes("html")) return { url: finalUrl, ...parseMarkdown(text, fallback), links: [] };

  const page = htmlToText(text);
  const base = new URL(finalUrl);
  const links = new Set<string>();
  for (const m of text.matchAll(/<a\b([^>]+)>/gi)) {
    const href = attrValue(m[1], "href");
    if (!href) continue;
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
  const queue = [start], seen = new Set<string>(), pages: WebPage[] = [];
  while (queue.length && pages.length < max) {
    const url = queue.shift()!;
    if (seen.has(url)) continue;
    seen.add(url);
    try {
      const p = await fetchPage(url);
      seen.add(p.url);
      if (p.content.length >= 40) { pages.push(p); onPage?.(p); }
      for (const l of p.links) if (!seen.has(l)) queue.push(l);
    } catch (e: any) { onPage?.({ url, error: String(e?.message ?? e) }); }
  }
  return pages;
}
