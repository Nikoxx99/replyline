import { parseArgs } from "node:util";
import { resolveTenant } from "../core/tenants.js";
import { OUTCOME_REASONS, outcomeReport, recordOutcome, saveGoal } from "../core/outcomes.js";

const usage = `Usage: replyline outcomes <goal | record | report> [--tenant <slug>] [--json]

  goal <code> --name "Order paid" [--retire]
  record <code> <pending | success | failure> --id <event> --minutes <total>
         (--conversation <app ID> | --chatwoot <number>) [--reason <code>]
  report [--days <days>]

Failure reasons: ${Object.keys(OUTCOME_REASONS).join(", ")}`;

export async function runOutcomes(args: string[], tenant?: string): Promise<void> {
  if (!args.length || args.includes("--help") || args.includes("-h")) return console.log(usage);
  const [command, ...rest] = args;
  const string = { type: "string" } as const, boolean = { type: "boolean" } as const;
  if (command === "goal") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { name: string, retire: boolean, json: boolean } });
    if (positionals.length !== 1 || !values.name) throw new Error(usage);
    const goal = { goal: positionals[0], name: values.name.trim(), active: !values.retire };
    await saveGoal((await resolveTenant(tenant)).id, goal);
    console.log(values.json ? JSON.stringify(goal) : `${goal.active ? "Saved" : "Retired"} ${goal.name} (${goal.goal}).`);
    return;
  }
  if (command === "record") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
      id: string, reason: string, conversation: string, chatwoot: string, minutes: string, json: boolean,
    } });
    if (positionals.length !== 2 || !values.id || !/^\d+$/.test(values.minutes ?? "") ||
        (values.conversation === undefined) === (values.chatwoot === undefined) ||
        (values.chatwoot !== undefined && !/^[1-9]\d*$/.test(values.chatwoot))) throw new Error(usage);
    const result = await recordOutcome((await resolveTenant(tenant)).id, {
      id: values.id, conversation_id: values.conversation ?? Number(values.chatwoot), goal: positionals[0],
      status: positionals[1], reason: values.reason, human_minutes: Number(values.minutes),
    });
    console.log(values.json ? JSON.stringify(result) : result.result === "duplicate" ? "Already recorded." : "Outcome recorded.");
    return;
  }
  if (command !== "report") throw new Error(usage);
  const { values } = parseArgs({ args: rest, options: { days: string, json: boolean } });
  const report = await outcomeReport((await resolveTenant(tenant)).id, Number(values.days ?? 30));
  if (values.json) return console.log(JSON.stringify(report, null, 2));
  if (!report.goals.length) return console.log('Create a goal with replyline outcomes goal paid --name "Order paid".');
  console.log(`Last ${report.days} days`);
  for (const g of report.goals) {
    const rate = g.close_rate === null ? "—" : `${(100 * g.close_rate).toFixed(1)}%`;
    console.log(`${g.name} (${g.goal})${g.active ? "" : " [retired]"}: ${g.success} succeeded, ${g.failure} failed, ${g.pending} pending. ${rate} closed, ${g.human_minutes} human min, ${g.closes_per_human_hour?.toFixed(2) ?? "—"} closes per human hour.`);
  }
  for (const f of report.failures) console.log(`${f.name} · ${OUTCOME_REASONS[f.reason]}: ${f.count}`);
}
