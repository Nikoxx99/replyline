import { grade, readReply, requestBody, type Message } from "./adapter.js";
import type { Suite } from "./suite.js";

type Target = { url: URL; timeout: number; token?: string; concurrency?: number };
type TurnResult = {
  user: string; reply?: string; handoff?: boolean; tools?: string[];
  passed: boolean; failures: string[]; durationMs: number;
};
type ScenarioResult = { name: string; passed: boolean; skipped: number; turns: TurnResult[] };

async function post({ url, token, timeout }: Target, body: string): Promise<unknown> {
  const signal = AbortSignal.timeout(timeout);
  let response: Response;
  let source = "";
  try {
    response = await fetch(url, {
      method: "POST", redirect: "manual", signal, body,
      headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    });
    if (!response.ok) await response.body?.cancel();
    else if (response.body) {
      const decoder = new TextDecoder();
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > 1_048_576) throw new RangeError();
        source += decoder.decode(chunk, { stream: true });
      }
      source += decoder.decode();
    }
  } catch (error) {
    if (signal.aborted) throw new Error(`Request timed out after ${timeout} ms.`);
    if (error instanceof RangeError) throw new Error("Response exceeds 1 MiB.");
    throw new Error("Could not reach the bot or read its response.");
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!source.trim()) throw new Error("Empty response.");
  const type = response.headers.get("content-type") ?? "";
  if (/^text\/plain\b/i.test(type)) return source;
  try { return JSON.parse(source); }
  catch { throw new Error("Expected a JSON or text/plain response."); }
}

export async function runSuite(suite: Suite, target: Target) {
  const scenarios = new Array<ScenarioResult>(suite.scenarios.length);
  const workers = Math.max(1, Math.min(target.concurrency ?? 1, suite.scenarios.length || 1));
  let next = 0;

  async function runScenario(scenario: Suite["scenarios"][number]): Promise<ScenarioResult> {
    const conversationId = crypto.randomUUID();
    const history: Message[] = [];
    const turns: TurnResult[] = [];
    for (const { user, expect } of scenario.turns) {
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      try {
        const body = requestBody(suite, target.url, conversationId, user, history);
        const reply = readReply(await post(target, body), suite.response);
        const failures = grade(reply, expect ?? {});
        turns.push({ user, reply: reply.text, handoff: reply.handoff, tools: reply.tools,
          passed: !failures.length, failures, durationMs: elapsed() });
        history.push({ role: "user", content: user }, { role: "assistant", content: reply.text });
      } catch (error) {
        // Without a reply there is no reliable history for the next turn. Never retry a POST.
        turns.push({ user, passed: false, failures: [(error as Error).message], durationMs: elapsed() });
        break;
      }
    }
    return {
      name: scenario.name, passed: turns.every((turn) => turn.passed),
      skipped: scenario.turns.length - turns.length, turns,
    };
  }

  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < suite.scenarios.length) {
      const index = next++;
      scenarios[index] = await runScenario(suite.scenarios[index]);
    }
  }));

  const passed = scenarios.filter((s) => s.passed).length;
  return { total: scenarios.length, passed, failed: scenarios.length - passed, scenarios };
}
