import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { compileDraft, simulate, type Studio } from "./draft.js";
import { page, styles } from "./page.js";
import { script } from "./client.js";

const limit = 8 * 1024 * 1024;
async function body(req: IncomingMessage) {
  if (Number(req.headers["content-length"]) > limit) throw new RangeError();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) throw new RangeError();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function startStudio(initial: Studio, port = 0) {
  let studio = initial, version = 1;
  const path = "/" + randomBytes(24).toString("hex") + "/";
  let host = "";
  const state = () => ({ version, draft: studio.draft, tools: studio.config.tools, scenarios: studio.scenarios });
  const server = createServer({ requestTimeout: 15_000 }, async (req, res) => {
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    function send(data: unknown, status = 200, type = "application/json") {
      res.writeHead(status, { "content-type": type + "; charset=utf-8" });
      res.end(type === "application/json" ? JSON.stringify(data) : data);
    }
    const origin = req.headers.origin;
    if (!host || req.headers.host !== host || (origin !== undefined && origin !== "http://" + host)
      || ["cross-site", "same-site"].includes(req.headers["sec-fetch-site"] ?? "")) return send({ error: "Forbidden" }, 403);
    if (!req.url?.startsWith(path)) return send({ error: "Use the private link printed by Studio." }, 404);
    const route = req.url.slice(path.length);
    if (req.method === "GET") {
      if (route === "") return send(page, 200, "text/html");
      if (route === "studio.js") return send(script, 200, "text/javascript");
      if (route === "studio.css") return send(styles, 200, "text/css");
      if (route === "state") return send(state());
      if (route === "replyline.json" || route === "replyline.check.json") {
        res.setHeader("Content-Disposition", `attachment; filename="${route}"`);
        return send(route === "replyline.json" ? studio.config : { scenarios: studio.scenarios });
      }
    }
    if (req.method !== "POST" || !["chat", "save"].includes(route)) return send({ error: "Not found" }, 404);
    if (route === "save" && !origin) return send({ error: "Forbidden" }, 403);
    if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") return send({ error: "Send JSON." }, 415);
    try {
      const data = await body(req);
      if (route === "chat") {
        const message = typeof data?.message === "string" ? data.message.trim() : "";
        if (!message || message.length > 4000) return send({ error: "Enter a message with 1 to 4,000 characters." }, 400);
        const result = await simulate(studio, message);
        return send({ ...result, handoff: result.kind === "handoff", tools: [] });
      }
      if (data?.version !== version) return send({ error: "Another tab changed the draft. Reload this tab before editing." }, 409);
      studio = compileDraft(data.draft, studio.config.tools);
      version++;
      send(state());
    } catch (e) {
      if (e instanceof RangeError) return send({ error: "The request is too large." }, 413);
      send({ error: e instanceof SyntaxError ? "Send valid JSON." : (e as Error).message }, 400);
    }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Unable to start Studio.");
  host = "127.0.0.1:" + addr.port;
  return { server, url: "http://" + host + path };
}
