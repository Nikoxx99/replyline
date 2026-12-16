#!/usr/bin/env node
// Load test of the built server: customers writing through a fake Chatwoot, answered by a fake model with real latencies.
// Follows every message to its answer and reports latency, throughput, lost and duplicated answers, memory and connections.
//
//   pnpm build && DATABASE_URL=postgres://... node scripts/load-chatwoot.mjs [--messages 1000] [--rate 1.16] ...
//
// 10,000 messages a day are 0.116 per second on average; a peak hour of ten times that is 1.16 per second.
import { writeFileSync } from "node:fs";
import { options, sleep, startLab } from "./load-lib.mjs";

const o = options({
  messages: 1000, rate: 1.16, conversations: 500, tenants: 5, replicas: 1, burst: 4,
  llmMs: 4000, embedMs: 150, chatwootMs: 150,
  /** Messages a customer sends in a row, at most (one second apart). */
  maxRow: 3,
  sampleSeconds: 5, quiet: 240, port: 4100, out: "",
});

const lab = await startLab(o);
try {
  const conversations = [...lab.convs.values()];
  const started = performance.now();
  const pending = [];
  let sent = 0;
  let due = 0;
  while (sent < o.messages) {
    const conv = conversations[Math.floor(Math.random() * conversations.length)];
    const row = Math.min(1 + Math.floor(Math.random() * o.maxRow), o.messages - sent);
    for (let i = 0; i < row; i++) pending.push(sleep(i * 1000).then(() => lab.say(conv)));
    sent += row;
    // Poisson arrivals: customers do not take turns.
    due += (row * 1000 * -Math.log(1 - Math.random())) / o.rate;
    await sleep(Math.max(0, started + due - performance.now()));
  }
  await Promise.all(pending);
  const seconds = (performance.now() - started) / 1000;
  await lab.settle(o.quiet);
  const result = { options: o, sentInSeconds: Math.round(seconds), messagesPerSecond: Number((o.messages / seconds).toFixed(2)), ...lab.report() };
  console.log(JSON.stringify(result, null, 2));
  if (o.out) writeFileSync(o.out, JSON.stringify({ ...result, samples: lab.samples }, null, 2));
} finally {
  await lab.close();
}
