import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";

const help = `Usage: replyline adoption report|share [--tenant <slug>] [--json]
  report          Count active weeks and results over the last 28 UTC dates
  share           Preview the exact JSON report. Add --send to POST it once
                  to REPLYLINE_ADOPTION_URL (HTTPS, no redirects).
Set REPLYLINE_ACTIVITY_FILE to a private file to count local Check runs
and Studio starts. No file is written by default. Use --tenant to include
that tenant's message and outcome totals. No conversation text is exported.`;

const day = (d: Date) => d.toISOString().slice(0, 10);
const week = (d: Date) => {
  const start = new Date(d);
  start.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
  return day(start);
};

/** Opt-in journal. Never copy arguments, URLs, conversation text or test results. */
export async function recordActivity(command: "check" | "studio", file: string) {
  await appendFile(file, day(new Date()) + " " + command + "\n", { mode: 0o600 });
}

export async function localActivity(file: string, now = new Date()) {
  const end = day(now), start = day(new Date(now.valueOf() - 27 * 86400000));
  const active = new Set<string>();
  let checks = 0, studios = 0;
  const text = await readFile(file, "utf8").catch(e => {
    if (e.code === "ENOENT") return "";
    throw e;
  });
  for (const line of text.split("\n")) {
    const match = /^(\d{4}-\d\d-\d\d) (check|studio)$/.exec(line);
    if (!match || match[1] < start || match[1] > end) continue;
    const date = new Date(match[1]);
    if (!Number.isFinite(date.getTime()) || day(date) !== match[1]) continue;
    active.add(week(date));
    if (match[2] === "check") checks++;
    else studios++;
  }
  return { checks, studios, active_weeks: active.size };
}

export async function tenantActivity(slug: string, since: string, through: string) {
  const { resolveTenant } = await import("../core/tenants.js");
  const { query } = await import("../core/db.js");
  const { id } = await resolveTenant(slug);
  const { rows: [stats] } = await query(
    `SELECT count(DISTINCT conversation_id)::int AS conversations,
            count(DISTINCT date_trunc('week',created_at AT TIME ZONE 'UTC'))::int AS active_weeks,
            (SELECT count(*)::int FROM outcomes WHERE tenant_id=$1 AND status='success'
             AND updated_at >= $2 AND updated_at < $3) AS successful_outcomes,
            (SELECT count(*)::int FROM reply_feedback WHERE tenant_id=$1
             AND reviewed_at >= $2 AND reviewed_at < $3) AS reviewed_replies
       FROM agent_events WHERE tenant_id=$1 AND created_at >= $2 AND created_at < $3
         AND kind IN ('answered','handoff') AND conversation_id IS NOT NULL`, [id, since, through]);
  return { workspace: createHash("sha256").update("replyline:adoption:" + id).digest("hex").slice(0, 24), ...stats };
}

export async function shareReport(payload: string, endpoint: string, send: typeof fetch = fetch) {
  if (!URL.canParse(endpoint)) throw new Error("Set REPLYLINE_ADOPTION_URL to your HTTPS receiver.");
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new Error("Use an HTTPS receiver without credentials or a fragment.");
  const res = await send(url, { method: "POST", body: payload, headers: { "content-type": "application/json" },
    redirect: "error", signal: AbortSignal.timeout(5000) });
  await res.body?.cancel();
  if (!res.ok) throw new Error(`Receiver returned HTTP ${res.status}.`);
}

export async function runAdoption(args: string[], version: string, tenant?: string) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    json: { type: "boolean" }, send: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help || !args.length) return console.log(help);
  const action = positionals[0];
  if (positionals.length !== 1 || !["report","share"].includes(action) || (values.send && action !== "share"))
    throw new Error("Use adoption report or adoption share [--send].");
  const file = process.env.REPLYLINE_ACTIVITY_FILE;
  if (!file && !tenant) throw new Error("Choose --tenant or set REPLYLINE_ACTIVITY_FILE. See adoption --help.");
  const now = new Date();
  const start = day(new Date(now.valueOf() - 27 * 86400000));
  const end = day(new Date(now.valueOf() + 86400000));
  const payload = JSON.stringify({ version, from: start, through: day(now),
    local: file ? await localActivity(file, now) : undefined,
    tenant: tenant ? await tenantActivity(tenant, start+"T00:00Z", end+"T00:00Z") : undefined });
  console.log(payload);
  if (values.send) await shareReport(payload, process.env.REPLYLINE_ADOPTION_URL ?? "");
}
