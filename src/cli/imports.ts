import { readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { withTenant } from "../core/budget.js";
import { config } from "../core/config.js";
import { crawl, loadFile, SUPPORTED_EXTENSIONS } from "../core/ingest.js";
import { upsertDocument } from "../core/knowledge.js";
import type { Tenant } from "../core/tenants.js";
import { addTool, parseParam, type ToolInput } from "../core/tools.js";
import { cliError } from "./database.js";

export function toolInput(it: any): ToolInput {
  if (!it || typeof it.name !== "string") throw new Error("Each tool needs a name.");
  const method = String(it.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "POST") throw new Error("Use GET or POST for the tool method.");
  return {
    name: it.name, description: it.description, method, url: it.url, headers: it.headers ?? {}, context: it.context === true, claim: it.claim ?? null,
    parameters: (it.parameters ?? []).map((x: any) => typeof x === "string" ? parseParam(x) : {
      name: x.name, type: x.type ?? "string", description: x.description ?? x.name, required: x.required ?? true,
      ...(x.from ? { from: x.from } : {}),
    }),
  };
}

class ImportReport {
  readonly items: { name: string; status: string; id?: string }[] = [];
  readonly errors: { source: string; message: string }[] = [];

  fail(source: string, e: any, embedding = false) {
    const message = cliError(e);
    const keyError = embedding && (/api[_ -]?key|credentials|authentication/i.test(message) || [401, 403].includes(e?.statusCode));
    this.errors.push({ source, message: keyError
      ? `Embedding model authentication failed. Set ${config.embeddingProvider === "cloudflare" ? "CLOUDFLARE_API_TOKEN" : "OPENAI_API_KEY"} in .env or use EMBEDDING_PROVIDER=fake for the sample.`
      : message });
  }

  print(json: boolean) {
    const processed = this.items.length, failed = this.errors.length;
    if (failed) process.exitCode = 1;
    const summary = `${processed} processed, ${failed} failed.`;
    if (json) {
      const result = { processed, failed, items: this.items, errors: this.errors };
      if (failed) console.error(JSON.stringify({ error: { message: summary }, ...result }));
      else console.log(JSON.stringify(result));
      return;
    }
    for (const item of this.items) console.log(`${item.id ? item.id.slice(0, 8) + "  " : ""}${item.status}  ${item.name}`);
    for (const error of this.errors) console.error(`${error.source}: ${error.message}`);
    (failed ? console.error : console.log)(summary);
  }
}

export async function importTools(t: Tenant, data: unknown, json: boolean) {
  const report = new ImportReport();
  for (const [i, item] of (Array.isArray(data) ? data : [data]).entries()) {
    try {
      const tool = await addTool(t.id, toolInput(item));
      report.items.push({ name: tool.name, status: "imported" });
    } catch (e) { report.fail(item?.name ?? `tool #${i + 1}`, e); }
  }
  report.print(json);
}

export async function importKnowledge(t: Tenant, source: string, tags: string[] | undefined, json: boolean, maxPages?: number) {
  const report = new ImportReport();
  const save = async (input: Parameters<typeof upsertDocument>[1]) => {
    try {
      const { id, status } = await withTenant(t, () => upsertDocument(t.id, input));
      report.items.push({ id, name: input.title, status });
    } catch (e) { report.fail(input.sourceRef, e, true); }
  };
  if (maxPages !== undefined) {
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 500) throw new Error("Pass --pages between 1 and 500.");
    const pages = await crawl(source, maxPages, (page) => {
      if ("error" in page) report.fail(page.url, page.error);
    });
    if (!pages.length && !report.errors.length) report.fail(source, "No page had at least 40 characters of text.");
    for (const pg of pages) {
      await save({ title: pg.title, content: pg.content, tags: tags ?? ["web"], source: "web", sourceRef: pg.url });
    }
  } else {
    for (const file of readdirSync(source, { withFileTypes: true })) {
      if (!file.isFile() || !SUPPORTED_EXTENSIONS.includes(extname(file.name).toLowerCase())) continue;
      try {
        const sourceRef = join(source, file.name), doc = await loadFile(sourceRef);
        if (!doc.content) throw new Error("No text found.");
        // Exported files start with an 8-character document id.
        await save({ ...doc, tags, source: "file", sourceRef, idPrefix: file.name.match(/^([0-9a-f]{8})-/)?.[1] });
      } catch (e) { report.fail(file.name, e); }
    }
  }
  report.print(json);
}
