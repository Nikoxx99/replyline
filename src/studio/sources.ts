import { lookup } from "node:dns";
import { lstatSync, readdirSync } from "node:fs";
import { get as httpGet, type IncomingMessage, type RequestOptions } from "node:http";
import { get as httpsGet } from "node:https";
import { BlockList, isIP } from "node:net";
import { basename, extname, join, relative } from "node:path";
import { htmlToText, loadFile, parseMarkdown, pdfToText, SUPPORTED_EXTENSIONS, type Loaded } from "../core/ingest.js";

export type Source = Loaded & { ref: string };
const MAX_BYTES = 8 * 1024 * 1024;
const reserved = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3], ["168.63.129.16", 32],
] as const) reserved.addSubnet(ip, bits);
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
for (const [ip, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  reserved.addSubnet(ip, bits, "ipv6");
}

export function publicAddress(ip: string): boolean {
  return isIP(ip) === 4 ? !reserved.check(ip)
    : isIP(ip) === 6 && global6.check(ip, "ipv6") && !reserved.check(ip, "ipv6");
}

export function publicUrl(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$|\.$/g, "");
  return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.port &&
    (isIP(host) ? publicAddress(host) : host.includes(".") && !/\.(localhost|local|internal|home|lan)$/i.test(host));
}

// Pin the socket to an address from the checked DNS response. A preflight check followed
// by fetch() would do a second lookup, and automatically following redirects loses the guard.
function request(url: URL, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const get = url.protocol === "https:" ? httpsGet : httpGet;
    const options: RequestOptions & { autoSelectFamily: false } = {
      signal, agent: false, autoSelectFamily: false,
      headers: { "User-Agent": "Replyline Studio", Accept: "text/html,text/plain,text/markdown,application/pdf" },
      lookup(host, _, callback) {
        lookup(host, { all: true, order: "ipv4first" }, (err, ips) => {
          if (err || !ips.length || ips.some(ip => !publicAddress(ip.address))) {
            return callback(err ?? new Error("Studio only reads public IP addresses."), "", 4);
          }
          callback(null, ips[0].address, ips[0].family);
        });
      },
    };
    get(url, options, resolve).on("error", reject);
  });
}

async function readPage(url: URL): Promise<Source> {
  const signal = AbortSignal.timeout(15_000);
  for (let hop = 0; hop <= 4; hop++) {
    if (!publicUrl(url)) throw new Error("Use a public HTTP(S) page on its default port without credentials.");
    const res = await request(url, signal);
    try {
      const status = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        url = new URL(res.headers.location, url);
        continue;
      }
      if (status < 200 || status >= 300) throw new Error(`The page returned HTTP ${status}.`);
      const type = res.headers["content-type"]?.split(";")[0].trim().toLowerCase();
      if (!["text/html", "application/xhtml+xml", "text/markdown", "text/plain", "application/pdf"].includes(type ?? "")) {
        throw new Error("Use an HTML page, Markdown, plain text or a PDF.");
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res) {
        size += chunk.length;
        if (size > MAX_BYTES) throw new Error("Choose a page smaller than 8 MiB.");
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const fallback = basename(url.pathname) || url.hostname;
      const doc = type === "application/pdf" ? { title: fallback, content: await pdfToText(new Uint8Array(bytes)) }
        : type?.includes("html") ? htmlToText(bytes.toString("utf8")) : parseMarkdown(bytes.toString("utf8"), fallback);
      return { ...doc, title: doc.title || fallback, ref: url.origin + url.pathname };
    } finally {
      res.destroy();
    }
  }
  throw new Error("Too many redirects. Use the final URL.");
}

export function localInput(path: string) {
  if (/^[\\/]{2}|^[a-z][a-z0-9+.-]+:/i.test(path)) throw new Error("Choose a local file or folder.");
  const info = lstatSync(path);
  if (!info.isDirectory() && !info.isFile()) throw new Error("Use a regular file or folder, without symlinks.");
  if (info.isFile() && info.size > MAX_BYTES) throw new Error("Choose a file smaller than 8 MiB.");
  return info;
}

export async function readSources(input: string): Promise<Source[]> {
  if (/^https?:\/\//i.test(input)) return [await readPage(new URL(input))];
  const sources: Source[] = [];
  let size = 0;
  async function visit(path: string, depth: number) {
    const info = localInput(path);
    if (info.isDirectory()) {
      if (depth > 12) throw new Error("Choose a folder with fewer subfolders.");
      for (const item of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (item.name.startsWith(".") || item.name === "node_modules") continue;
        if (item.isDirectory() || item.isFile() && SUPPORTED_EXTENSIONS.includes(extname(item.name).toLowerCase())) {
          await visit(join(path, item.name), depth + 1);
        }
      }
    } else {
      size += info.size;
      if (sources.length >= 100 || size > 32 * 1024 * 1024) throw new Error("Choose at most 100 documents totaling up to 32 MiB.");
      sources.push({ ...await loadFile(path), ref: depth ? relative(input, path).replaceAll("\\", "/") : basename(path) });
    }
  }
  await visit(input, 0);
  return sources;
}
