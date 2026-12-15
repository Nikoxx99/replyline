// CLI: config as code (export / apply / schema), and the monthly AI budget with its usage.
import type { Command } from "commander";
import { readFileSync, writeFileSync } from "node:fs";
import { applyConfig, configJsonSchema, exportConfig, planConfig, type Plan } from "../core/config-io.js";
import { budgetOf, budgetShare, dailyUsage, hasLimit, monthUsage, overBudget, pricesOf, type Budget } from "../core/budget.js";
import { getTenant, updateSettings } from "../core/tenants.js";
import type { CliHelpers } from "./flows.js";

const MARK = { create: "+", update: "~", delete: "-", unchanged: " " } as const;

function printPlan(plan: Plan, verbose = false) {
  console.log(`Tenant ${plan.tenant}${plan.creates_tenant ? " (new)" : ""}`);
  for (const c of plan.changes) {
    if (c.action === "unchanged" && !verbose) continue;
    const label = c.kind === "document" ? c.detail ?? c.name : c.name;
    const extra = c.kind !== "document" && c.detail ? `  (${c.detail})` : "";
    console.log(`  ${MARK[c.action]} ${c.kind.padEnd(8)} ${label}${extra}`);
  }
  const s = plan.summary;
  console.log(`\n${s.create} to create, ${s.update} to update, ${s.delete} to delete, ${s.unchanged} unchanged.`);
  for (const w of plan.warnings) console.log(`warning: ${w}`);
  for (const e of plan.errors) console.log(`error: ${e}`);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e: any) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
}

const usd = (n: number) => `USD ${n.toFixed(n < 1 ? 4 : 2)}`;

export function registerConfigCommands(program: Command, { tenant, run, print, confirm }: CliHelpers) {
  // Only an explicit --tenant retargets a file; REPLYLINE_TENANT must not silently apply it elsewhere.
  const target = () => program.opts().tenant as string | undefined;

  const cfg = program.command("config").description("a tenant's whole setup as one JSON file: keep it in git, review it, apply it anywhere");
  cfg.command("export [file]").description("writes the tenant's instructions, settings, tools, flows and evals (no secrets)")
    .option("--knowledge", "include the knowledge base documents")
    .action(run(async (file, o) => {
      const data = await exportConfig(await tenant(), { knowledge: o.knowledge });
      const text = `${JSON.stringify(data, null, 2)}\n`;
      if (!file) return void process.stdout.write(text);
      writeFileSync(file, text);
      const vars = data.tools.flatMap((t) => Object.values(t.headers));
      console.log(`Saved ${file}: ${data.tools.length} tools, ${data.flows.length} flows, ${data.evals.length} evals${data.knowledge ? `, ${data.knowledge.length} documents` : ""}.`);
      if (vars.length) console.log(`Tool keys are not in the file. Applying it on a new server reads them from: ${vars.join(", ")}`);
    }));
  cfg.command("apply <file>").description("makes the tenant match the file; shows the plan first (use --tenant to apply it to another tenant)")
    .option("--dry-run", "only show what would change")
    .option("--prune", "also delete tools, flows, evals, settings (and documents, if the file has them) that are not in the file")
    .option("-y, --yes", "do not ask before deleting")
    .option("-v, --verbose", "list unchanged items too")
    .option("--json")
    .action(run(async (file, o) => {
      const input = readJson(file);
      const opts = { slug: target(), prune: o.prune };
      const { plan } = await planConfig(input, opts);
      const changes = plan.summary.create + plan.summary.update + plan.summary.delete;
      if (plan.errors.length || o.dryRun || changes === 0) {
        print(o.json, { applied: false, ...plan }, () => {
          printPlan(plan, o.verbose);
          if (!plan.errors.length && changes === 0) console.log("Nothing to do.");
          else if (!plan.errors.length) console.log("Dry run: nothing was changed.");
        });
        if (plan.errors.length) process.exitCode = 1;
        return;
      }
      if (plan.summary.delete && !o.yes) {
        if (!process.stdin.isTTY) throw new Error(`The plan deletes ${plan.summary.delete} items; run again with --yes to confirm.`);
        printPlan(plan, o.verbose);
        if (!(await confirm(`Delete ${plan.summary.delete} items?`))) return void console.log("Cancelled.");
      }
      const done = await applyConfig(input, opts);
      if (done.errors.length) process.exitCode = 1;
      print(o.json, { applied: !done.errors.length, ...done }, () => {
        printPlan(done, o.verbose);
        if (!done.errors.length) console.log(`Applied to ${done.tenant}.`);
      });
    }));
  cfg.command("schema").description("prints the JSON Schema of the config file (editors and AI assistants validate with it)")
    .option("-o, --out <file>", "write it to a file")
    .action(run(async (o) => {
      const text = `${JSON.stringify(configJsonSchema(), null, 2)}\n`;
      if (o.out) writeFileSync(o.out, text);
      else process.stdout.write(text);
    }));

  program.command("budget [slug]").description("monthly AI spending cap: when it is used up, the AI agent hands conversations to people and menus keep answering")
    .option("--monthly-usd <amount>", "cap in US dollars (0 removes it)", Number)
    .option("--monthly-tokens <n>", "cap in tokens (0 removes it)", Number)
    .option("--warn-at <fraction>", "log a warning event at this share of the budget (default 0.8)", Number)
    .option("--input-price <usd>", "USD per million input tokens (default LLM_PRICE_INPUT)", Number)
    .option("--output-price <usd>", "USD per million output tokens (default LLM_PRICE_OUTPUT)", Number)
    .option("--embedding-price <usd>", "USD per million embedding tokens (default EMBEDDING_PRICE)", Number)
    .option("--off", "remove the budget (usage is still recorded)")
    .option("--json")
    .action(run(async (slug, o) => {
      let t = slug ? await getTenant(slug) : await tenant();
      const nums: [keyof Budget, number | undefined][] = [
        ["monthly_usd", o.monthlyUsd], ["monthly_tokens", o.monthlyTokens], ["warn_at", o.warnAt],
        ["input_usd_per_mtok", o.inputPrice], ["output_usd_per_mtok", o.outputPrice], ["embedding_usd_per_mtok", o.embeddingPrice],
      ];
      for (const [k, v] of nums) if (v !== undefined && !(Number.isFinite(v) && v >= 0)) throw new Error(`${k}: use a number of 0 or more.`);
      if (o.warnAt !== undefined && o.warnAt > 1) throw new Error("--warn-at is a fraction between 0 and 1, e.g. 0.8.");
      if (o.off || nums.some(([, v]) => v !== undefined)) {
        const next: Budget = o.off ? {} : { ...budgetOf(t) };
        if (!o.off) for (const [k, v] of nums) if (v !== undefined) (next as any)[k] = v === 0 && k.startsWith("monthly") ? undefined : v;
        const clean = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined));
        if (clean.monthly_usd && !pricesOf(clean).input && !pricesOf(clean).output) {
          throw new Error("A budget in dollars needs model prices: pass --input-price and --output-price (USD per million tokens) or set LLM_PRICE_INPUT and LLM_PRICE_OUTPUT.");
        }
        t = await updateSettings(t.slug, { budget: Object.keys(clean).length ? clean : null });
      }
      const b = budgetOf(t);
      const u = await monthUsage(t.id);
      const data = { tenant: t.slug, budget: b, prices: pricesOf(b), month: u, share: budgetShare(b, u), exceeded: overBudget(b, u) };
      print(o.json, data, () => {
        console.log(`Tenant ${t.slug}`);
        console.log(`Budget      ${hasLimit(b) ? [b.monthly_usd && `USD ${b.monthly_usd}`, b.monthly_tokens && `${b.monthly_tokens} tokens`].filter(Boolean).join(" and ") + " per month" : "none (usage is recorded)"}`);
        console.log(`This month  ${usd(u.usd)}, ${u.tokens} tokens in ${u.calls} calls${hasLimit(b) ? ` (${Math.round(data.share * 100)}%)` : ""}`);
        if (data.exceeded) console.log(`Used up     ${data.exceeded}: the AI agent hands conversations to people until next month.`);
        const p = data.prices;
        console.log(`Prices      input ${p.input}, output ${p.output}, embeddings ${p.embedding} USD per million tokens`);
      });
    }));

  program.command("usage").description("AI tokens and cost per day for the tenant")
    .option("--days <n>", "period in days", Number, 31).option("--json")
    .action(run(async (o) => {
      const t = await tenant();
      const [days, month] = await Promise.all([dailyUsage(t.id, o.days), monthUsage(t.id)]);
      print(o.json, { tenant: t.slug, month, days }, () => {
        if (!days.length) return console.log("No AI usage recorded yet.");
        console.log("day          calls    input   output  embed      cost");
        for (const d of days) {
          console.log(`${d.day}  ${String(d.calls).padStart(6)} ${String(d.input_tokens).padStart(8)} ${String(d.output_tokens).padStart(8)} ${String(d.embedding_tokens).padStart(6)}  ${usd(d.usd).padStart(10)}`);
        }
        console.log(`\nThis month: ${usd(month.usd)}, ${month.tokens} tokens in ${month.calls} calls.`);
      });
    }));
}
