// Spending cap per tenant. Every model call made on behalf of a tenant records what it used and its cost;
// once the month's budget is used up, paid calls stop and the AI agent hands conversations to people.
// Menu flows need no model, so they keep answering. Tenants without a budget only get usage recorded.
import { AsyncLocalStorage } from "node:async_hooks";
import { query } from "./db.js";
import { config } from "./config.js";
import type { Tenant } from "./tenants.js";

/** Lives in tenant settings under `budget`. Prices are USD per million tokens (per minute for audio) and override the env defaults. */
export type Budget = {
  monthly_usd?: number;
  monthly_tokens?: number;
  /** Fraction of the budget that logs a warning event (default 0.8). */
  warn_at?: number;
  input_usd_per_mtok?: number;
  output_usd_per_mtok?: number;
  embedding_usd_per_mtok?: number;
  transcription_usd_per_minute?: number;
};

export type Prices = { input: number; output: number; embedding: number; transcription: number };

export type Usage = {
  calls: number; input_tokens: number; output_tokens: number; embedding_tokens: number; tokens: number; audio_seconds: number; usd: number;
};

export const budgetOf = (t: Pick<Tenant, "settings">): Budget => (t.settings?.budget as Budget | undefined) ?? {};

export const pricesOf = (b: Budget): Prices => ({
  input: b.input_usd_per_mtok ?? config.llmPriceInput,
  output: b.output_usd_per_mtok ?? config.llmPriceOutput,
  embedding: b.embedding_usd_per_mtok ?? config.embeddingPrice,
  transcription: b.transcription_usd_per_minute ?? config.transcriptionPrice,
});

export const hasLimit = (b: Budget) => (b.monthly_usd ?? 0) > 0 || (b.monthly_tokens ?? 0) > 0;

export class BudgetExceededError extends Error {
  constructor(readonly tenant: string, readonly reason: string) {
    super(`The monthly AI budget of "${tenant}" is used up (${reason}).`);
  }
}

// The tenant a model call is made for. Set once around a turn, a learning run or a CLI command,
// so the model layer can meter calls without every function passing the tenant down.
const scope = new AsyncLocalStorage<Tenant>();

export function withTenant<T>(tenant: Tenant, fn: () => Promise<T>): Promise<T> {
  return scope.getStore()?.id === tenant.id ? fn() : scope.run(tenant, fn);
}

const ZERO: Usage = { calls: 0, input_tokens: 0, output_tokens: 0, embedding_tokens: 0, tokens: 0, audio_seconds: 0, usd: 0 };

/** What the tenant spent this calendar month (UTC). */
export async function monthUsage(tenantId: string): Promise<Usage> {
  const { rows } = await query<Record<string, string>>(
    `SELECT coalesce(sum(calls),0) AS calls, coalesce(sum(input_tokens),0) AS input_tokens,
            coalesce(sum(output_tokens),0) AS output_tokens, coalesce(sum(embedding_tokens),0) AS embedding_tokens,
            coalesce(sum(audio_ms),0) AS audio_ms, coalesce(sum(cost_micros),0) AS micros
     FROM llm_usage WHERE tenant_id=$1 AND day >= date_trunc('month', now() AT TIME ZONE 'utc')::date`,
    [tenantId],
  );
  return toUsage(rows[0]);
}

export async function dailyUsage(tenantId: string, days = 31) {
  const { rows } = await query<{ day: string } & Record<string, string>>(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, calls, input_tokens, output_tokens, embedding_tokens, audio_ms, cost_micros AS micros
     FROM llm_usage WHERE tenant_id=$1 AND day > (now() AT TIME ZONE 'utc')::date - $2::int ORDER BY day`,
    [tenantId, days],
  );
  return rows.map((r) => ({ day: r.day, ...toUsage(r) }));
}

function toUsage(r: Record<string, string> | undefined): Usage {
  if (!r) return { ...ZERO };
  const n = (k: string) => Number(r[k] ?? 0);
  const u = { calls: n("calls"), input_tokens: n("input_tokens"), output_tokens: n("output_tokens"), embedding_tokens: n("embedding_tokens") };
  return { ...u, tokens: u.input_tokens + u.output_tokens + u.embedding_tokens, audio_seconds: n("audio_ms") / 1000, usd: n("micros") / 1e6 };
}

/** Why the budget is used up, or null while there is room. */
export function overBudget(b: Budget, u: Usage): string | null {
  if (b.monthly_usd && b.monthly_usd > 0 && u.usd >= b.monthly_usd) return `USD ${u.usd.toFixed(2)} of ${b.monthly_usd}`;
  if (b.monthly_tokens && b.monthly_tokens > 0 && u.tokens >= b.monthly_tokens) return `${u.tokens} of ${b.monthly_tokens} tokens`;
  return null;
}

/** Share of the budget used (the larger of money and tokens), 0 when there is no limit. */
export function budgetShare(b: Budget, u: Usage): number {
  return Math.max(
    b.monthly_usd && b.monthly_usd > 0 ? u.usd / b.monthly_usd : 0,
    b.monthly_tokens && b.monthly_tokens > 0 ? u.tokens / b.monthly_tokens : 0,
  );
}

/** Called by the model layer before every paid call. Throws BudgetExceededError when the month is used up. */
export async function assertBudget(): Promise<void> {
  const tenant = scope.getStore();
  if (!tenant) return;
  const b = budgetOf(tenant);
  if (!hasLimit(b)) return;
  const reason = overBudget(b, await monthUsage(tenant.id));
  if (reason) throw new BudgetExceededError(tenant.slug, reason);
}

/** Records one model call. Logs a `budget` event the moment the month crosses the warning line or the limit. */
export async function recordUsage(kind: "chat" | "embedding" | "audio", used: { input?: number; output?: number; seconds?: number }): Promise<void> {
  const tenant = scope.getStore();
  if (!tenant) return;
  const b = budgetOf(tenant);
  const p = pricesOf(b);
  const input = Math.max(0, Math.round(used.input || 0));
  const output = Math.max(0, Math.round(used.output || 0));
  const audioMs = Math.max(0, Math.round((used.seconds || 0) * 1000));
  const micros = Math.round({ chat: input * p.input + output * p.output, embedding: input * p.embedding, audio: (audioMs / 60_000) * p.transcription * 1e6 }[kind]);
  try {
    await query(
      `INSERT INTO llm_usage (tenant_id, day, calls, input_tokens, output_tokens, embedding_tokens, audio_ms, cost_micros)
       VALUES ($1, (now() AT TIME ZONE 'utc')::date, 1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, day) DO UPDATE SET calls = llm_usage.calls + 1,
         input_tokens = llm_usage.input_tokens + EXCLUDED.input_tokens,
         output_tokens = llm_usage.output_tokens + EXCLUDED.output_tokens,
         embedding_tokens = llm_usage.embedding_tokens + EXCLUDED.embedding_tokens,
         audio_ms = llm_usage.audio_ms + EXCLUDED.audio_ms,
         cost_micros = llm_usage.cost_micros + EXCLUDED.cost_micros`,
      [tenant.id, kind === "chat" ? input : 0, kind === "chat" ? output : 0, kind === "embedding" ? input : 0, audioMs, micros],
    );
    if (!hasLimit(b)) return;
    const after = await monthUsage(tenant.id);
    const before: Usage = {
      ...after, usd: after.usd - micros / 1e6, tokens: after.tokens - input - output,
    };
    const warnAt = b.warn_at ?? 0.8;
    const [was, now] = [budgetShare(b, before), budgetShare(b, after)];
    const level = was < 1 && now >= 1 ? "exceeded" : was < warnAt && now >= warnAt ? "warning" : null;
    if (level) {
      const detail = { level, share: Number(now.toFixed(3)), usd: Number(after.usd.toFixed(4)), tokens: after.tokens, budget: b };
      console.warn(`[budget] ${tenant.slug}: ${level} (${Math.round(now * 100)}% of the monthly budget)`);
      await query("INSERT INTO agent_events (tenant_id, conversation_id, kind, detail) VALUES ($1, NULL, 'budget', $2)", [
        tenant.id, JSON.stringify(detail),
      ]);
    }
  } catch (e: any) {
    // Metering must never break an answer that was already paid for.
    console.error(`[budget] could not record usage for ${tenant.slug}: ${e?.message ?? e}`);
  }
}
