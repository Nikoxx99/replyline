#!/usr/bin/env node
/**
 * Bundles Replyline (CLI + server) into lean, code-split ESM in dist/.
 * Heavy optional modules (AI SDK runtime, providers, PDF/DOCX parsers) stay in lazy chunks
 * loaded only on first use, so startup and idle RSS stay minimal and runtime
 * deployments need no node_modules.
 */
import { build } from "esbuild";
import { chmodSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const outdir = resolve(root, "dist");

rmSync(outdir, { recursive: true, force: true });

/**
 * Keeps the static entry bundle free of unused AI SDK weight:
 * 1. `src/core/tools.ts` only uses `tool` and `jsonSchema` from `ai`, which are direct
 *    re-exports of `@ai-sdk/provider-utils`. Redirecting that single import avoids pulling
 *    the entire `ai` barrel (and zod/gateway) into startup before any LLM call happens.
 * 2. `@ai-sdk/gateway` is only invoked by `ai` for string model IDs (Vercel AI Gateway),
 *    which Replyline never uses (providers are explicit OpenAI/Anthropic/fake model objects).
 */
const leanAiPlugin = {
  name: "lean-ai",
  setup(b) {
    b.onResolve({ filter: /^ai$/ }, (args) => {
      if (args.importer.replace(/\\/g, "/").endsWith("/src/core/tools.ts")) {
        return { path: "replyline-tool-helpers", namespace: "lean-ai" };
      }
      return null;
    });
    b.onLoad({ filter: /^replyline-tool-helpers$/, namespace: "lean-ai" }, () => ({
      contents: `
        const SCHEMA_SYM = Symbol.for("vercel.ai.schema");
        export const tool = (t) => t;
        export const jsonSchema = (schema, opts) => ({
          [SCHEMA_SYM]: true,
          _type: undefined,
          jsonSchema: schema,
          validate: opts?.validate,
        });
      `,
      loader: "js",
    }));

    b.onResolve({ filter: /^@ai-sdk\/gateway$/ }, () => ({
      path: "gateway-stub",
      namespace: "lean-ai",
    }));
    b.onLoad({ filter: /^gateway-stub$/, namespace: "lean-ai" }, () => ({
      contents: `
        const fail = () => { throw new Error("Vercel AI Gateway is not enabled in Replyline; set LLM_PROVIDER=openai or anthropic."); };
        export const gateway = fail;
        export const createGateway = fail;
        export class GatewayError extends Error {
          static isInstance() { return false; }
        }
        export class GatewayAuthenticationError extends GatewayError {
          static isInstance() { return false; }
        }
      `,
      loader: "js",
    }));

    // Replyline only extracts text streams from PDFs (no raster rendering/OCR), so PDF.js JPEG2000/JBIG2 decoders (~900 KiB) are never used.
    b.onResolve({ filter: /pdfjs-decoders(\.mjs)?$/ }, (args) =>
      args.importer.replace(/\\/g, "/").includes("/unpdf/") ? { path: "pdfjs-decoders-stub", namespace: "lean-ai" } : null,
    );
    b.onLoad({ filter: /^pdfjs-decoders-stub$/, namespace: "lean-ai" }, () => ({
      contents: "export const loadDecoder = () => Promise.resolve(null);",
      loader: "js",
    }));
  },
};

await build({
  entryPoints: [resolve(root, "src/cli/index.ts")],
  outdir,
  outbase: resolve(root, "src"),
  bundle: true,
  platform: "node",
  target: "node26",
  format: "esm",
  splitting: true,
  chunkNames: "chunks/[name]-[hash]",
  minify: true,
  treeShaking: true,
  // pg tries an optional require("pg-native") inside try/catch; keep it external so esbuild does not fail.
  external: ["pg-native"],
  plugins: [leanAiPlugin],
  banner: {
    js: 'import { createRequire as __rlCreateRequire } from "node:module"; const require = __rlCreateRequire(import.meta.url);',
  },
  logLevel: "info",
});

try {
  chmodSync(resolve(outdir, "cli/index.js"), 0o755);
} catch {
  // chmod is a no-op on Windows
}
