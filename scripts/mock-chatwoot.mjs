// Chatwoot falso para pruebas: guarda lo que el bot le envía en un archivo JSON.
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
const out = process.argv[2] ?? "mock-calls.json";
const port = Number(process.argv[3] ?? 3999);
const calls = [];
createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    calls.push({ method: req.method, url: req.url, token: req.headers["api_access_token"], body: body ? JSON.parse(body) : null });
    writeFileSync(out, JSON.stringify(calls, null, 2));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ id: calls.length, payload: [] }));
  });
}).listen(port, () => console.log(`Chatwoot falso en http://localhost:${port}`));
