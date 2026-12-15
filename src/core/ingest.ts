// Ingest: turns PDF, Word, HTML and web pages into text documents for the knowledge base.
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { parse, type HTMLElement, NodeType, type Node } from "node-html-parser";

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
  return text.replace(/\r\n?/g, "\n").replace(/[ \t ]+\n/g, "\n").replace(/[ \t ]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

const SKIP = new Set(["script", "style", "noscript", "template", "svg", "iframe", "nav", "footer", "header", "form", "button", "aside"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "blockquote", "pre", "figure", "figcaption", "dl", "dt", "dd", "address", "table", "thead", "tbody", "ul", "ol"]);

/** HTML → text with minimal structure (headings, lists, tables), which is what helps search. */
export function htmlToText(html: string): Loaded {
  const root = parse(html, { comment: false, blockTextElements: { script: false, style: false, noscript: false, pre: true } });
  const title = (root.querySelector("h1")?.text || root.querySelector("title")?.text || "").replace(/\s+/g, " ").trim();
  const body = root.querySelector("main") ?? root.querySelector("article") ?? root.querySelector("body") ?? root;

  const out: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === NodeType.TEXT_NODE) {
      out.push(node.text.replace(/\s+/g, " "));
      return;
    }
    if (node.nodeType !== NodeType.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const tag = el.tagName?.toLowerCase() ?? "";
    if (SKIP.has(tag) || el.getAttribute("aria-hidden") === "true" || el.getAttribute("hidden") !== undefined) return;
    const h = tag.match(/^h([1-6])$/);
    if (h) {
      out.push(`\n\n${"#".repeat(Number(h[1]))} ${el.text.replace(/\s+/g, " ").trim()}\n\n`);
      return;
    }
    if (tag === "br") return void out.push("\n");
    if (tag === "li") out.push("\n- ");
    if (tag === "tr") out.push("\n");
    if (BLOCK.has(tag)) out.push("\n\n");
    for (const child of el.childNodes) walk(child);
    if (tag === "td" || tag === "th") out.push(" | ");
    if (BLOCK.has(tag)) out.push("\n\n");
  };
  walk(body);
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
  for (const a of parse(text).querySelectorAll("a[href]")) {
    try {
      const u = new URL(a.getAttribute("href")!, base);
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
