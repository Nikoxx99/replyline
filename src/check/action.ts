import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_FILES = ["replyline.check.yaml", "replyline.check.yml", "replyline.check.json"];

/** Resolve a check file strictly inside the caller's repository without relying on GNU realpath flags. */
export function resolveCheckFile(workspace: string, requested?: string): string {
  if (!workspace) throw new Error("Choose a check file inside the repository.");
  let root: string;
  try {
    root = realpathSync(workspace);
  } catch {
    throw new Error("Choose a check file inside the repository.");
  }
  let candidate = requested?.trim() ?? "";
  if (!candidate) {
    for (const name of DEFAULT_FILES) {
      const full = join(root, name);
      if (existsSync(full) && statSync(full).isFile()) { candidate = name; break; }
    }
  }
  if (!candidate) throw new Error("Choose a check file inside the repository.");
  let file: string;
  try {
    file = realpathSync(resolve(root, candidate));
  } catch {
    throw new Error("Choose a check file inside the repository.");
  }
  const rel = relative(root, file);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || !statSync(file).isFile()) {
    throw new Error("Choose a check file inside the repository.");
  }
  return file;
}

/** Read the locked version and sha512 integrity of the zero-dependency `yaml` package from pnpm-lock.yaml. */
export function readLockedYaml(lockfile: string): { version: string; integrity: string } {
  const pkgMatch = /^  yaml@([0-9]+\.[0-9]+\.[0-9][^:\s]*):\r?\n(?:    .+\r?\n)*?    resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+)\}/m.exec(lockfile);
  if (!pkgMatch) throw new Error("Could not find locked yaml package integrity in pnpm-lock.yaml.");
  const [, version, integrity] = pkgMatch;
  const snapRe = new RegExp(`^  yaml@${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: \\{\\}\\r?$`, "m");
  if (!snapRe.test(lockfile)) throw new Error(`Locked yaml@${version} must have no transitive dependencies.`);
  return { version, integrity };
}

/** Ensure the locked `yaml` package is available without installing all devDependencies. */
export async function ensureLockedYaml(
  actionRoot: string,
  cacheBase = process.env.RUNNER_TEMP || tmpdir(),
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const installed = join(actionRoot, "node_modules", "yaml", "dist", "index.js");
  if (existsSync(installed)) return installed;

  const lockfile = readFileSync(join(actionRoot, "pnpm-lock.yaml"), "utf8");
  const { version, integrity } = readLockedYaml(lockfile);
  const registry = (process.env.npm_config_registry || "https://registry.npmjs.org").replace(/\/+$/, "");
  const url = `${registry}/yaml/-/yaml-${encodeURIComponent(version)}.tgz`;
  const res = await fetchFn(url, { redirect: "follow", signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Failed to fetch locked yaml@${version} (HTTP ${res.status}).`);
  const tgz = Buffer.from(await res.arrayBuffer());
  if ("sha512-" + createHash("sha512").update(tgz).digest("base64") !== integrity) {
    throw new Error(`Integrity mismatch for locked yaml@${version}.`);
  }

  // Only extract the verified archive. Never execute a parser from a shared runner cache.
  const stage = mkdtempSync(join(cacheBase, "replyline-yaml-"));
  process.once("exit", () => rmSync(stage, {recursive:true, force:true}));
  execFileSync("tar", ["-xzf", "-", "-C", stage], {input:tgz});
  const entry = join(stage, "package", "dist", "index.js");
  if (!existsSync(entry)) throw new Error("The locked YAML package is missing its entry point.");
  return entry;
}

/** Register Node 26 ESM hooks so local `.js` imports resolve to `.ts` source without tsx. */
export function registerSourceHooks(actionRoot: string, yamlEntry?: string): void {
  const srcPrefix = pathToFileURL(join(actionRoot, "src") + "/").href;
  const yamlUrl = yamlEntry ? pathToFileURL(yamlEntry).href : undefined;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "yaml" && yamlUrl) {
        return { url: yamlUrl, shortCircuit: true };
      }
      if (
        specifier.endsWith(".js") &&
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        context.parentURL?.startsWith(srcPrefix)
      ) {
        const tsUrl = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
        if (existsSync(fileURLToPath(tsUrl))) {
          return { url: tsUrl.href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

async function main() {
  const actionRoot = resolve(import.meta.dirname, "..", "..");
  let file: string;
  try {
    file = resolveCheckFile(process.env.GITHUB_WORKSPACE ?? "", process.env.CHECK_FILE);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }

  const yamlEntry = /\.json$/i.test(file) ? undefined : await ensureLockedYaml(actionRoot);
  registerSourceHooks(actionRoot, yamlEntry);

  const { runCheck } = await import("../cli/check.js");
  await runCheck([
    `--url=${process.env.CHECK_URL ?? ""}`,
    `--timeout=${process.env.CHECK_TIMEOUT || "30000"}`,
    `--concurrency=${process.env.CHECK_CONCURRENCY || "4"}`,
    "--", file,
  ]);
}

const isEntry = process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntry) {
  main().catch((error) => {
    console.error((error as Error).message || String(error));
    process.exit(2);
  });
}
