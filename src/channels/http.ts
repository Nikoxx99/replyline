// Minimal zero-dependency HTTP server, router, cookie helpers, and XSS-safe HTML templates built on node:http.
import { createServer, type IncomingMessage, type Server } from "node:http";

/** Default request body cap (1 MiB) applied to every route unless a caller passes a larger limit. */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export type HttpRes = { status: number; headers: Record<string, string>; body: string };

export interface HttpReq {
  method: string;
  url: string;
  path: string;
  query: URLSearchParams;
  header(name: string): string | undefined;
  cookie(name: string): string | undefined;
  /** Reads the UTF-8 request body up to maxBytes (defaults to DEFAULT_MAX_BODY_BYTES, 1 MiB). */
  text(maxBytes?: number): Promise<string>;
}

/** Thrown when Content-Length or streamed bytes exceed the route's body limit (mapped to HTTP 413). */
export class BodyTooLargeError extends Error {}

export const jsonRes = (data: unknown, status = 200): HttpRes =>
  ({ status, headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(data) });
export const textRes = (body: string, status = 200): HttpRes =>
  ({ status, headers: { "content-type": "text/plain; charset=utf-8" }, body });
export const htmlRes = (body: string | HtmlSafe, status = 200, headers: Record<string, string> = {}): HttpRes =>
  ({ status, headers: { "content-type": "text/html; charset=utf-8", ...headers }, body: String(body) });
export const redirect = (location: string, headers: Record<string, string> = {}): HttpRes =>
  ({ status: 302, headers: { location, ...headers }, body: "" });

export function cookieHeader(name: string, value: string, opts: { path: string; httpOnly?: boolean; sameSite?: string; secure?: boolean; maxAge?: number }) {
  return [
    `${name}=${encodeURIComponent(value)}`, `Path=${opts.path}`,
    opts.maxAge !== undefined ? `Max-Age=${opts.maxAge}` : "",
    opts.httpOnly ? "HttpOnly" : "", opts.sameSite ? `SameSite=${opts.sameSite}` : "", opts.secure ? "Secure" : "",
  ].filter(Boolean).join("; ");
}

const readCookie = (header: string | undefined, name: string): string | undefined => {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return part.slice(i + 1).trim(); }
    }
  }
  return undefined;
};

// ---------------- XSS-safe HTML tagged template ----------------

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);

/** Wrapper marking a string as trusted HTML so `html` templates do not double-escape it. */
export class HtmlSafe {
  constructor(private readonly s: string) {}
  toString() { return this.s; }
}
/** Marks a trusted static HTML fragment (such as inline SVG icons or CSS) as safe. */
export const raw = (s: string) => new HtmlSafe(s);

function renderPart(v: unknown): string {
  if (v === null || v === undefined || v === false) return "";
  if (v instanceof HtmlSafe) return v.toString();
  if (Array.isArray(v)) return v.map(renderPart).join("");
  return esc(String(v));
}

/** Tagged template that HTML-escapes every interpolated value unless wrapped in `raw(...)` or `html`. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): HtmlSafe {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += renderPart(values[i]) + strings[i + 1];
  return new HtmlSafe(out);
}

// ---------------- Node HTTP adapter + in-memory test driver ----------------

/** Streams the request body up to maxBytes, pausing immediately on overflow so the 413 response flushes without TCP reset. */
function readStream(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (c: Buffer | string) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      size += buf.byteLength;
      if (size > maxBytes) {
        req.off("data", onData);
        req.pause();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(buf);
    };
    req.on("data", onData);
    req.once("end", () => resolve(chunks.length === 1 ? chunks[0].toString("utf8") : Buffer.concat(chunks).toString("utf8")));
    req.once("error", reject);
  });
}

/** Wraps a request dispatcher with both a live Node HTTP server (`listen`) and an in-memory test driver (`request`). */
export function createHttpApp(dispatch: (req: HttpReq) => Promise<HttpRes>) {
  return {
    listen(port: number): Server {
      return createServer(async (req, res) => {
        const host = req.headers.host ?? "localhost";
        const fullUrl = `http://${host}${req.url ?? "/"}`;
        const qIdx = (req.url ?? "/").indexOf("?");
        const path = qIdx === -1 ? (req.url ?? "/") : req.url!.slice(0, qIdx);
        const query = new URLSearchParams(qIdx === -1 ? "" : req.url!.slice(qIdx + 1));
        const headers = req.headers;
        const getHeader = (n: string) => { const v = headers[n.toLowerCase()]; return Array.isArray(v) ? v.join(", ") : v; };
        let cachedBody: Promise<string> | undefined;
        const hreq: HttpReq = {
          method: (req.method ?? "GET").toUpperCase(),
          url: fullUrl, path, query,
          header: getHeader,
          cookie: (n) => readCookie(typeof headers.cookie === "string" ? headers.cookie : undefined, n),
          text: async (maxBytes = DEFAULT_MAX_BODY_BYTES) => {
            if (Number(getHeader("content-length") ?? 0) > maxBytes) throw new BodyTooLargeError();
            const body = await (cachedBody ??= readStream(req, maxBytes));
            if (Buffer.byteLength(body) > maxBytes) throw new BodyTooLargeError();
            return body;
          },
        };
        try {
          const out = await dispatch(hreq);
          res.writeHead(out.status, out.headers);
          res.end(out.body);
        } catch (e) {
          if (e instanceof BodyTooLargeError) { res.writeHead(413, { "content-type": "application/json" }); res.end('{"error":"payload too large"}'); return; }
          console.error("[http]", e);
          if (!res.headersSent) { res.writeHead(500, { "content-type": "application/json" }); res.end('{"error":"server error"}'); }
        }
      }).listen(port);
    },

    /** In-memory Request/Response driver (used by tests without opening a TCP socket). */
    async request(input: string, init: RequestInit = {}): Promise<Response> {
      const full = new URL(input, "http://localhost");
      const h = new Headers(init.headers);
      const rawBody = typeof init.body === "string" ? init.body : init.body ? await new Response(init.body).text() : "";
      const hreq: HttpReq = {
        method: (init.method ?? "GET").toUpperCase(),
        url: full.toString(), path: full.pathname, query: full.searchParams,
        header: (n) => h.get(n) ?? undefined,
        cookie: (n) => readCookie(h.get("cookie") ?? undefined, n),
        text: async (maxBytes = DEFAULT_MAX_BODY_BYTES) => {
          if (Number(h.get("content-length") ?? 0) > maxBytes || Buffer.byteLength(rawBody) > maxBytes) throw new BodyTooLargeError();
          return rawBody;
        },
      };
      try {
        const out = await dispatch(hreq);
        return new Response(out.body, { status: out.status, headers: out.headers });
      } catch (e) {
        if (e instanceof BodyTooLargeError) return new Response('{"error":"payload too large"}', { status: 413, headers: { "content-type": "application/json" } });
        throw e;
      }
    },
  };
}
