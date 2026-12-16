# Reliability audit

Audited version: v0.5.0 (`edb7e72`). Question: can a business with 10,000 messages a day run Replyline in production, and is it reliable all the time?

Findings R01 to R38 have tests that reproduce them. The other five do not: R39 was checked with `dash`, R40 and R41 come from the load and chaos runs, R42 from a separate experiment, and R44 from reading the code. **Status (v0.6):** every finding is fixed. The tests that reproduced them now check the fixes and run with `pnpm test` on every PR; see [Status after the fixes](#status-after-the-fixes). The sections below keep the original analysis.

```bash
pnpm exec tsx --test test/stability.test.ts test/stability-process.test.ts                     # every [Rxx] test checks its fix
pnpm build && node scripts/load-chatwoot.mjs                                                   # load, with every message followed to its answer
pnpm build && node scripts/chaos-kill.mjs --mode kill|deploy|database|chatwoot|model           # the same load while things break
```

When a fix lands, its test starts to pass: change `bug("Rxx", ...)` to `test(...)`. `pnpm test` lists its files one by one in `package.json`, so `test/stability.test.ts` and `test/stability-process.test.ts` must be added there for CI to run them.

## Verdict

**Volume is not the problem. Recovery is.**

- **Safe today:** 10,000 messages a day while everything around Replyline works. One server answered a peak of ten times the average with no message lost or repeated, and it has about five times that capacity to spare. Memory stays flat. Several servers share one database correctly. `kill -9` and a Postgres restart lost no message.
- **Not safe today:** what happens on a deploy, a Chatwoot restart or a failed call. In those moments Replyline can drop a conversation with nobody noticing, repeat an answer or a booking, leave a customer waiting 3 minutes, or talk over an agent. With 10,000 messages a day, expect to see these cases regularly.
- **Before real customers:** findings 1 to 10, at least. A pilot with agents watching the inbox can start earlier.
- **"100% reliable"** is not something this or any system can promise. What it can promise after these fixes is that every message ends with an answer or with a person, and that the worst case of a crash is one repeated message.

## Measured numbers

Built bundle, Node 26.13, PostgreSQL 18.7 with pgvector 0.8.1, Linux (WSL2) on a Ryzen 7 5700G shared by the server, the database and the load generator. Chatwoot and the model are fakes with realistic delays: the model's answers take a median of 4 seconds unless noted (log-normal, some take over 10), embeddings 150 ms, Chatwoot 150 ms. Customers send 1 to 3 messages in a row, so there are about half as many answers as messages. "Wait" goes from the customer's message to the answer that covers it, and includes the 4-second burst.

### Load

10,000 messages a day are 0.12 per second on average; a peak of ten times that is 1.16 per second.

| Run | Servers | Messages | Lost | Repeated | Wait p50 / p95 / p99 | Webhook p99 | Memory (max) |
|---|---:|---:|---:|---:|---|---:|---:|
| Peak of 10x, 15 minutes (1.1 msg/s) | 1 | 1,000 | 0 | 0 | 9.3 / 14.3 / 17.6 s | 92 ms | 109 MB |
| 3.2 msg/s | 1 | 450 | 0 | 0 | 8.9 / 14.1 / 17.1 s | 10 ms | 128 MB |
| 5.6 msg/s | 1 | 900 | 0 | 0 | 9.0 / 13.8 / 18.3 s | 15 ms | 158 MB |
| 10 msg/s | 1 | 1,500 | 0 | 0 | 16.9 / 40.4 / **53.1 s** (max 190 s) | 20 ms | 165 MB |
| 11 msg/s, model at 8 s | 1 | 900 | 0 | 0 | 62.5 / **238.5 / 284.0 s** | 37 ms | 132 MB |
| 23 msg/s | 3 | 1,500 | 0 | 0 | 9.6 / 15.9 / 18.9 s | 17 ms | 131 MB each |
| A whole day in 10 minutes (16 msg/s), model at 1 s | 2 | 10,000 | 0 | 0 | 6.1 / 8.7 / 11.3 s | 12 ms | 162 MB |
| Five days in 14 minutes (61 msg/s), model at 50 ms, no burst | 1 | 50,000 | 0 | 0 | 0.1 / 0.4 / 2.7 s | 73 ms | 255 MB |

- **One server's limit is 20 turns at once** (`DB_LOCK_POOL_MAX`), not CPU: the longer the model takes, the fewer messages fit. With a 4-second model it goes well up to about 6 messages per second, five times the peak of this business. Past that, turns fail with "timeout exceeded when trying to connect" and finding 10 turns each failure into a 3-minute wait. Nothing was lost.
- **No memory leak.** In the 50,000-message run, memory was at 246 MB after one minute and at 255 MB after 13, with a drop to 209 MB in between. The embedding cache is bounded (512 entries).
- The event loop stayed free: `/health` p99 was 17 ms in the 50,000-message run and 7 ms or less in the rest.

### Chaos

Two servers, 4 messages per second, a 2-second model and a 2-second burst.

| What broke | Messages | Lost | Repeated | Sent to a person | Wait p50 / p95 / max |
|---|---:|---:|---:|---:|---|
| `kill -9` of a server, 11 times, every 15 s | 712 | 0 | 5 | 0 | 4.6 / 183.9 / 189 s |
| Rolling deploy (SIGTERM), 9 times | 697 | 0 | 2 | 0 | 4.5 / 184.4 / 189 s |
| Postgres down for 8 s, 3 times | 589 | 0 | 0 | 30 | 4.7 / 183.6 / 188 s |
| Chatwoot API down for 60 s | 553 | **22** | 0 | 5 | 5.9 / 182.3 / 216 s |
| Chatwoot API down for 180 s | 1,030 | **297** | 0 | 14 | 22.3 / 185.4 / 323 s |
| Model with 429 for 60 s | 531 | 0 | 0 | 0 | 5.8 / 181.5 / 203 s |
| Model with 429 for 180 s | 1,047 | 0 | 0 | 89 | 80.5 / 208.2 / 324 s |

- **A clean deploy is as bad as a `kill -9`**: the same 3-minute waits and 45 turns cut with "Cannot use a pool after calling end on the pool". That is finding 1.
- **A 3-minute Chatwoot outage lost 297 of 1,030 messages** (finding 3), and left nothing in the database to notice it: no pending turn and no unhandled message.
- **The 3 minutes are the lease** (`TURN_LEASE_SECONDS=180`). With the renewal of finding 32 the lease can go down to 30 seconds, and so does the wait after a crash.
- **With Postgres down**, Chatwoot gets a 500, tries for 6 seconds and opens the conversation for people. This is correct behavior.

## Findings

Severity: **critical** loses messages, repeats actions or silences the bot in events that happen every week (a deploy, a Chatwoot restart, an agent replying with a photo); **high** needs a less common event or does less damage; **medium** and **low** are worth fixing without hurry. Line numbers are those of `edb7e72`.

| # | Id | Severity | What happens | Where |
|---:|---|---|---|---|
| 1 | R37 | critical | Every deploy cuts the answers in progress: 3 minutes of silence, or a repeated answer | `src/cli/index.ts:98-100` |
| 2 | R39 | critical | With the documented `docker-compose.yml`, the server never receives SIGTERM | `docker-compose.yml:31` |
| 3 | R02, R07 | critical | Chatwoot down for about 40 seconds: the conversations of that minute are dropped for good | `src/core/jobs.ts:77`, `src/core/turn.ts:283-297` |
| 4 | R14 | critical | A retry repeats tool calls: two bookings, two orders | `src/core/turn.ts:173-178`, `src/core/tools.ts:159` |
| 5 | R12, R13 | critical | A retry repeats messages that were already delivered, up to 3 times | `src/core/turn.ts:187`, `src/core/turn.ts:250` |
| 6 | R15 | critical | An agent who answers with a photo, a PDF or a voice note does not take over: the bot keeps talking | `src/channels/webhook.ts:99` |
| 7 | R05 | critical (HTTP API) | If the app misses one response, that answer is lost for good | `src/channels/api.ts:142` |
| 8 | R06 | high | An emoji in the wrong place repeats the answer 3 times and then calls a person (worse since v0.5.0) | `src/core/turn.ts:132`, `src/core/conversations.ts:151` |
| 9 | R16, R17 | high | The bot answers after a person did: late webhooks, or Chatwoot failing to change the status | `src/channels/webhook.ts:110-112`, `src/channels/webhook.ts:121` |
| 10 | R20 | high | A turn that fails while the customer writes again is blocked for 3 minutes | `src/core/jobs.ts:82-86` |
| 11 | R03 | high | A message is lost when the previous turn was cancelled while it ran | `src/core/jobs.ts:91`, `src/channels/webhook.ts:184` |
| 12 | R21 | high | 20 messages in one API conversation stop every other conversation of that server | `src/core/conversations.ts:84-90` |
| 13 | R22, R23 | high | Some turns retry forever, every 3 minutes, with no error and no person | `src/channels/webhook.ts:179`, `src/core/jobs.ts:48` |
| 14 | R38 | high | A database restart while someone saves knowledge from the panel ends the whole process | `src/core/db.ts:33-47`, `src/core/knowledge.ts:85` |
| 15 | R24 | high | One long message freezes the server for everyone: 22 seconds with 150,000 characters | `src/core/conversations.ts:10`, `src/core/flows.ts:273` |
| 16 | R18, R19 | high | The bot keeps talking after a person steps in: HTTP API, and flows with several messages | `src/channels/api.ts:147`, `src/core/turn.ts:186-189` |
| 17 | R08 | high | The bot's own handoff cancels its retry: no message to the customer, no note, no team | `src/channels/webhook.ts:155`, `src/core/turn.ts:88` |
| 18 | R25 | high | Embeddings and transcription have no timeout | `src/core/llm.ts:62`, `src/core/llm.ts:75` |
| 19 | R41 | medium | When the model is down for more than about a minute, waiting conversations start going to people | `src/core/jobs.ts:72`, `src/core/config.ts:45` |
| 20 | R28 | medium | In a flow, only the last message of a burst counts: "4521" + "please" is "not a number" | `src/core/turn.ts:130`, `src/core/turn.ts:173` |
| 21 | R30 | medium | A menu tapped in the web widget carries the bot's name and no phone as the customer's data | `src/channels/webhook.ts:43` |
| 22 | R09 | medium | Bursts of more than 32 messages lose the oldest ones | `src/core/conversations.ts:98` |
| 23 | R29 | medium | Messages that arrive out of order are read out of order | `src/core/conversations.ts:98-110` |
| 24 | R44 | medium | Nobody can see that the queue is stuck | `src/core/jobs.ts:95`, `src/channels/webhook.ts:223-226` |
| 25 | R31 | medium | An AI conversation inside a flow jumps back to the menu after 24 hours, even if it is active | `src/core/turn.ts:102`, `src/core/turn.ts:252` |
| 26 | R32 | medium | Handoff labels and attributes delete the ones added meanwhile | `src/channels/chatwoot.ts:77-94` |
| 27 | R11 | medium | One download or transcription error discards the voice note | `src/core/media.ts:33` |
| 28 | R10 | medium | A message with a NUL character can never be stored | `src/channels/webhook.ts:250` |
| 29 | R35 | medium | Long messages reach the models uncut and fail on every attempt | `src/core/agent.ts:71`, `src/core/conversations.ts:111` |
| 30 | R26 | medium | A customer who does not stop writing never gets an answer | `src/channels/webhook.ts:140-141` |
| 31 | R40 | low | Three replicas can use more connections than a default Postgres accepts | `src/core/db.ts:21-26` |
| 32 | R27 | low | A turn longer than its lease takes two workers | `src/core/jobs.ts:48` |
| 33 | R33 | low | Messages left unanswered in a closed conversation are answered in the next one | `src/channels/webhook.ts:153-160` |
| 34 | R34 | low | A flow whose tool was deleted ignores `on_error` | `src/core/turn.ts:175-178` |
| 35 | R42 | low | Search misses results for tenants with more than about 5,000 chunks | `src/core/knowledge.ts:164` |
| 36 | R36 | low | Two "resolved" webhooks at once propose the same FAQs twice | `src/channels/webhook.ts:161-167` |

### Status after the fixes

| Finding | How it was fixed |
|---|---|
| R37, R39, R40 | `serve` stops gracefully: `/ready` turns 503, turns and HTTP API requests in progress finish, turns still waiting for their burst stay for another instance, and claims are given back at once. Compose runs the server with `exec` and a 70-second grace period; the deploy notes give the connection budget. |
| R02, R07, R41 | Failures are classified. A model outage (429, 5xx, timeouts) is waited out for 10 minutes before attempts count. After the last attempt the handoff is a saved plan: the turn exists until a person has the conversation, and a Chatwoot outage only delays it (up to a day). |
| R12, R13, R14 | Turns save their answer as a plan before sending and their progress after each step; retries continue the plan. Bot messages carry `content_attributes.replyline` and Chatwoot's report of them is a receipt. POST tool results are kept per turn and sent with an `Idempotency-Key`. |
| R03, R08, R19, R20, R27 | Each claim has its own id (`claimed_by`), versions come from a sequence, the lease is renewed while the turn runs, a failed turn is released by its claim, and a handoff in progress is not cancelled by its own status change. Every step checks the turn is still ours. |
| R15, R16, R17, R33 | Replies with files take over; Replyline keeps its own memory of takeovers (`conversation_state`); leaving the bot closes the customer's unanswered messages. |
| R05, R18, R21 | The HTTP API stores each answer on its message and returns it for a repeated id, checks for a takeover before answering, and queues requests per conversation before taking a lock connection. |
| R06, R10 | Text is cleaned of NUL characters and half emoji before it reaches Postgres. |
| R09, R26, R28, R29, R30, R31, R34, R36 | The burst is read apart from the history and in Chatwoot's order, capped at 20 seconds from its first message; a flow takes the message that fits the node; contact data comes from the conversation; agent mode stays alive while it is used; a missing tool follows `on_error`; resolved conversations are learned once under a lock. |
| R22, R23 | A turn that cannot start (no Chatwoot setup) fails with an error and ends; a turn that keeps killing the process goes to a person. |
| R11, R24, R25, R32, R35, R38, R42 | Temporary media errors retry; redaction and regexes work on bounded text; embeddings and transcription have timeouts and search falls back to full text; labels and attributes are read before writing; long messages are cut; transactions survive dropped connections; vector search fills its candidates. |
| R44 | `/ready` returns the queue (pending, running, retrying, oldest) and the worker's last poll. |

### Fixed by v0.5.0

The audit started on v0.4.0. Two of its critical findings no longer happen, and their tests now run as normal tests:

- **R01:** a failure between storing a message and creating its turn lost the message. Both are now one statement.
- **R04:** a voice note sent while the previous one was being transcribed was ignored. The turn now converts pending attachments after taking the lock.

A safety net is still worth it, because findings 11, 22 and 33 also leave messages without a turn. Once a minute, the worker creates a turn for every unhandled customer message between 2 minutes and 24 hours old, with a positive `conversation_id` and no row in `turn_jobs`. Fix finding 33 first, or the net will revive messages of closed conversations.

### What Chatwoot really does

Read from Chatwoot's source (`lib/webhooks/trigger.rb`, `app/jobs/agent_bots/webhook_job.rb`, `app/listeners/agent_bot_listener.rb`, branch `develop`), because several findings depend on it:

- It waits 5 seconds for the webhook and **retries only after a 429 or a 500**: 3 tries, 3 seconds apart. A 502, a 503, a timeout or a refused connection is not retried. The README says "if that fails, Chatwoot gets a 500 and retries", which is true only while Replyline is up to answer that 500.
- When it gives up on a `message_created`, it moves the Pending conversation to Open, unless the account has `keep_pending_on_bot_failure`. So a message that never reached Replyline goes to a person. It does this only for webhooks: if the bot took the message and failed later, nobody opens the conversation.
- Webhooks run in parallel Sidekiq jobs, so two messages can arrive in any order.
- It reports the bot's own messages back to the bot (`sender.type: "agent_bot"`), with the `content_attributes` they were created with. Replyline drops them today; they are the delivery receipt that finding 5 needs.

### 1. Every deploy cuts the answers in progress (R37)

`shutdown` calls `worker.stop()`, which waits only for turns taken by the worker. Almost every turn runs on the other path, `answerNow`, which nobody tracks. Then `closeDb()` closes the pool and the turn fails with "Cannot use a pool after calling end on the pool".

- **If the model was thinking:** no answer, and the turn stays locked until its 180-second lease ends. The customer waits 3 minutes on every deploy.
- **If the answer was being sent:** it was delivered but not saved, so the next process sends it again.
- **HTTP API:** the request in progress gets a 503.

Tests: three `[R37]` tests in `stability-process.test.ts`; `chaos-kill.mjs --mode deploy` measures it.

**Fix.** Track every turn and request, and give back what cannot finish:

```ts
// src/core/jobs.ts
const inFlight = new Set<Promise<unknown>>();
export const track = <T>(p: Promise<T>): Promise<T> => {
  inFlight.add(p);
  void p.catch(() => {}).finally(() => inFlight.delete(p));
  return p;
};
export const drained = (ms: number) => Promise.race([Promise.allSettled([...inFlight]), sleep(ms, undefined, { ref: false })]);

// src/channels/webhook.ts: wrap the turn, not the wait for the burst. A turn that has not been claimed is safe in turn_jobs.
async function answerNow(tenant, intake, client) {
  ...
  if (wait > 0) await sleep(wait * 1000);
  if (stopping()) return { action: "left_for_worker" };
  const job = await claimTurn(...);
  return job ? track(runChatwootTurn(tenant, job, client)) : { action: "grouped" };
}

// src/cli/index.ts
const shutdown = async () => {
  setStopping();                       // /ready answers 503, so the load balancer stops sending
  await sleep(config.drainSeconds * 1000);   // 5 s by default; keep accepting webhooks meanwhile
  const closed = new Promise((ok) => server.close(ok));
  server.closeIdleConnections();
  await Promise.all([worker.stop(50_000), drained(50_000), Promise.race([closed, sleep(50_000)])]);  // longer than LLM_TIMEOUT_MS
  await releaseMyTurns();              // UPDATE turn_jobs SET locked_until = NULL WHERE claimed_by = $1
  await closeDb();
  process.exit(0);
};
```

`handleApiMessage` goes through `track` too. `claimed_by` is the column of finding 11.

### 2. Docker Compose never delivers SIGTERM (R39)

`command: ["sh", "-c", "node ... db migrate && node ... serve"]` leaves `sh` as process 1, and `sh` does not pass signals to its child. Checked with `dash`: after `TERM` to the shell, the child is still alive. Docker then kills everything after 10 seconds, so finding 1 does not even get the chance to work. With plain `docker run` the image's `CMD` is fine.

**Fix**, in `docker-compose.yml`:

```yaml
    command: ["sh", "-c", "node dist/cli/index.js db migrate && exec node dist/cli/index.js serve"]
    stop_grace_period: 70s
```

The same `exec` and a stop timeout of 60 seconds or more belong in the deployment notes for Coolify or Kubernetes.

### 3. A Chatwoot outage drops conversations (R02, R07)

Attempts run at 0, 5 and 30 seconds after each failure. After the third one `failTurn` **deletes** the turn, and then `giveUp` tries to hand off through the same Chatwoot that is down. It fails, and its `finally` marks the messages as handled. The conversation stays in Pending: no bot, no person, no trace except one `error` event. The comment "Chatwoot's own fallback moves failed bot conversations to Open" does not apply, because the webhook itself was accepted.

A Chatwoot update is enough: its web process restarts for a minute while Sidekiq keeps sending webhooks. A crash between the delete and the handoff has the same result (R07).

**Fix.** The turn is deleted only when someone took the conversation, and a channel outage does not use up the attempts:

```ts
// src/channels/webhook.ts, runChatwootTurn
} catch (e) {
  const outage = e instanceof ChatwootError && (e.status === 0 || e.status === 429 || e.status >= 500);
  if (outage || job.attempts < config.turnMaxAttempts) return retryLater(job, e, { countAttempt: !outage });
  const handed = await giveUp(tenant, job.conversation_id, job.context, channel, e);  // returns true only if setStatus worked
  if (handed) await finishTurn(job);
  else await retryLater(job, e, { countAttempt: true });
}
```

- `retryLater` sets `run_at` with a backoff of 5 s, 30 s, 2 min and then 5 min, up to 24 hours from `created_at`.
- `giveUp` marks the messages and clears the session only after `setStatus("open")` worked.
- After a long outage, an answer that is hours old is worse than a person: if the turn is older than 15 minutes, go straight to the handoff.

### 4 and 5. Retries repeat what was already done (R14, R12, R13)

A retry starts the turn from zero: it runs the tools again, asks the model again and sends every message again.

- **R14:** a flow calls `POST /bookings`, the confirmation fails with a 500, and 5 seconds later there are two bookings. The same happens with the agent's tools.
- **R13:** a flow sends "part one", "part two" fails, and the customer gets "part one" twice.
- **R12:** Chatwoot creates the message but the response is lost (a proxy's 502 or 504, a timeout over 15 seconds, `kill -9`). The customer gets the same answer 3 times and then "let me connect you with someone".

**Fix.** Store the plan before acting on it, and progress after each step. One `state jsonb` column in `turn_jobs`:

```ts
type TurnState = {
  plan?: { outputs: FlowOutput[]; effects: FlowEffect[]; session: Session | null; result: TurnResult; burst: number[] };
  sent: number;          // outputs delivered for sure
  sending?: number;      // output being sent when the process died or the response was lost
  tools?: Record<string, string>;   // result of each POST tool, by call key
};
```

1. Compute the answer (flow or agent), then save `plan` before sending anything. A retry with a plan goes straight to delivery: no tools and no model.
2. For each output: save `sending = i`, send it, save `sent = i + 1`.
3. Send `content_attributes: { replyline: "<version>:<i>" }` with each message. When Chatwoot reports it back (`sender.type === "agent_bot"`, dropped today at `webhook.ts:98`), set `sent = i + 1`. On a retry, an output in `sending` is sent again only if its receipt did not arrive during the backoff. Check on a real Chatwoot that the attribute comes back on your version.
4. `runTool` sends `Idempotency-Key: sha256(tenant, conversation, turn version, tool, arguments)` on POST, and its result goes to `state.tools`, so a retry reuses it.

This leaves one honest gap: a crash of the only replica in the milliseconds between Chatwoot creating the message and the receipt. Repeating one message is the right choice there; losing it is not.

### 6. An agent who answers with a file does not take over (R15)

`if (!content) return ignored` runs before `isHumanReply`. A photo of the product, a PDF quote or a voice note has no text, so the takeover never happens and the bot answers on top of the agent.

**Fix**, in `receive`: move the check after `isHumanReply` and store a placeholder in the existing statement.

```ts
if (!isHumanReply(payload)) return done({ action: "ignored", why: "automated message" });
const files = Array.isArray(payload.attachments) ? payload.attachments.length : 0;
if (!content && !files) return done({ action: "ignored", why: "empty message" });
await query(`WITH ins AS (...)`, [tenant.id, conversationId, payload.id ?? null, content || "[The agent sent a file]"]);
```

### 7. The HTTP API can lose its answers (R05)

The reply exists only in the HTTP response. If the app times out (the model may take 45 seconds), the connection drops or the server restarts, the app repeats the request with the same `message.id`, as the README asks, and gets `"result": "duplicate", "replies": []`.

**Fix.** Add `messages.reply jsonb`. In `commitTurn`, save `{ replies, actions, status, handoff }` on every message of the burst, in the same update that sets `handled = true`, and return it for a repeated id. A repeated id whose turn is still running waits on the lock and then reads it.

### 8. An emoji repeats the answer (R06)

`redact(question).slice(0, 500)` can cut an emoji in half, and Postgres rejects half an emoji in `jsonb`. Since v0.5.0 the event is saved by `commitTurn`, in the same statement that marks the messages as handled, and that statement runs after the answer was sent. So the answer goes out, saving it fails, and the turn retries. In the test, the customer gets the same answer 3 times and then "let me connect you with someone". The HTTP API gives a 503 on every attempt. It takes a message of 500 characters or more with an emoji exactly at the cut. A NUL character in the model's answer fails in the same place.

**Fix.** Clean what goes into the database, and keep metrics out of the way of the answer:

```ts
// src/core/conversations.ts
const clean = (v: string) => v.toWellFormed().replaceAll("\0", "");
const toJson = (detail: object) => JSON.stringify(detail, (_, v) => (typeof v === "string" ? clean(v) : v));
// commitTurn: opts.botReply ? clean(opts.botReply) : null, and toJson(opts.event.detail); logEvent: toJson(detail)
```

### 9. The bot answers after a person did (R16, R17)

The only memory of a takeover is the conversation's status in Chatwoot, and the webhook carries the status of the moment it was created.

- **R16:** the customer's webhook is retried or reordered and arrives after the agent's reply. It says Pending, so the bot answers.
- **R17:** `setStatus("open")` fails after the agent replied. It is logged and forgotten, and the bot answers the next message.

**Fix.** Keep the takeover in Replyline: a `conversation_state (tenant_id, conversation_id, human_since, last_human_message_id)` table.

- A person's reply, or the status `open` or `snoozed`, sets `human_since`. The status `pending` or `resolved` clears it.
- A customer message is the bot's only if the payload says Pending **and** `human_since` is null **and** `payload.id > last_human_message_id`.
- With `human_takeover: false`, apply only the last rule. Where Chatwoot does not send status changes (before 4.13 and without `--status-webhook`), `human_since` expires after 30 minutes.
- When `setStatus` fails, retry it from the worker instead of only logging it.

### 10. A failed turn with a newer message blocks for 3 minutes (R20)

If the customer writes "hello?" while the turn runs, its version goes up. When the turn fails, `failTurn` updates `WHERE version = old` and matches nothing, so `locked_until` stays set until the lease ends. `finishTurn` and `commitTurn` handle this case; `failTurn` does not. It happens exactly when things go wrong, because that is when customers write again.

**Fix**, in `failTurn`: if the update matches no row, release the lock and keep the newer message's `run_at`:

```ts
if (!rowCount) await query("UPDATE turn_jobs SET locked_until = NULL, last_error = $3 WHERE tenant_id=$1 AND conversation_id=$2 AND claimed_by=$4", [...]);
```

Do the same in the `give_up` branch, which today hands off and marks the newer message as handled.

### 11. A cancelled turn that is still running takes the next message with it (R03)

`cancelTurn` deletes the row, and the next message creates it again with `version = 0`, the same number the running turn has. `stillOurs` only checks that *a* row exists, so the old turn believes it is valid, sends its answer and `commitTurn` deletes the new row. The new message is never answered. It needs an agent to resolve or open and return the conversation while the model works.

**Fix.** Never repeat a version, and identify who holds the claim:

```sql
CREATE SEQUENCE IF NOT EXISTS turn_version_seq;
ALTER TABLE turn_jobs ALTER COLUMN version SET DEFAULT nextval('turn_version_seq');
ALTER TABLE turn_jobs ADD COLUMN IF NOT EXISTS claimed_by uuid;
```

`ON CONFLICT` uses `version = nextval('turn_version_seq')`. Both claims set `claimed_by = gen_random_uuid()` and return it. `stillOurs`, `commitTurn`, `finishTurn` and `failTurn` filter by `claimed_by = job.claimed_by`.

### 12. One conversation can stop the whole server (R21)

`withConversationTurn` takes one of the 20 lock connections and only then waits for the conversation's lock. Twenty API messages in the same conversation hold all of them, and every other turn of that server, from any tenant, waits 10 seconds and fails. The Chatwoot path is protected by the turn's lease.

**Fix.** Wait in memory before taking the connection, so each conversation uses at most one per server:

```ts
const tails = new Map<string, Promise<void>>();
async function inOrder<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  const run = previous.then(fn);
  const tail = run.then(() => {}, () => {});
  tails.set(key, tail);
  try { return await run; } finally { if (tails.get(key) === tail) tails.delete(key); }
}
```

### 13. Turns that retry forever in silence (R22, R23)

- **R22:** `new ChatwootClient(tenant)` is outside the `try`. Without a bot token (the webhook URL pasted in Chatwoot by hand, the token not set yet), it throws before `failTurn` exists for it. Every 3 minutes the worker claims the turn again, forever.
- **R23:** attempts are checked only in `failTurn`. A turn that kills or freezes the process (finding 15, out of memory) never gets there, so it comes back after each restart and kills it again.

**Fix.** Create the channel inside the `try`. In `runQueuedTurn` and `answerNow`, if `job.attempts > config.turnMaxAttempts`, skip the turn and go to the handoff of finding 3. `getTenantById` in `runQueuedTurn` needs the same treatment: record the error in `last_error` and back off.

### 14. A dropped connection ends the process (R38)

`pool.connect()` returns a client with no `error` listener, and Node ends the process on an `error` event that nobody listens to. `addDocument` and `updateDocument` hold such a client **while they call the embeddings API**, so the window is seconds long. The panel does this inside the server when someone approves a FAQ. `withConversationTurn` already does it right. `migrate` and `reencryptAll` have the same gap, but only in the CLI.

**Fix.** Make `withTx` in `db.ts` listen for errors, and compute the embeddings before `BEGIN`:

```ts
export async function withTx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const onError = (e: Error) => console.error("[db] connection error:", e.message);
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});   // today a failed ROLLBACK hides the real error
    throw e;
  } finally {
    client.off("error", onError);
    client.release();
  }
}
```

### 15. One long message freezes everyone (R24)

`[\w.+-]+@` tries again from every character, so the time grows with the square of the longest run without spaces. `redact` runs on the whole question of every turn. `EMAIL_RE` has the same shape in flows that ask for an email.

| Characters in a row | Event loop blocked |
|---:|---:|
| 10,000 | 0.07 s |
| 40,000 | 1.2 s |
| 80,000 | 4.9 s |
| 150,000 (Chatwoot's limit) | 22 s |

WhatsApp cuts at 4,096 characters, so the risk is in the web widget, email and API inboxes.

**Fix.** Bound the repetition, `/[\w.+-]{1,64}@[\w-]{1,255}\.[\w.-]{1,255}/g` (and the same in `EMAIL_RE`), and cut before redacting: `redact(question.slice(0, 2000)).slice(0, 500)`. Patterns written by the business (`validate.pattern`, `matches`) run on at most 1,000 characters.

### 16. The bot keeps talking after a person steps in (R18, R19)

- **R18:** `handleApiMessage` calls `processTurn` without `stillOurs`. An agent takes over with `role: "agent"` while the model thinks, and the response still brings the bot's answer.
- **R19:** `stillOurs` is checked once. In a flow with several messages, the ones after the agent's reply still go out.

**Fix.** In `api.ts`, pass `stillOurs: async () => (await currentStatus(tenant.id, id)) === "bot"`, read the status again before answering, and make the last update `... WHERE status = 'bot'`. In `turn.ts`, `send` checks `stillOurs` before each output after the first.

### 17. The bot's own handoff cancels its retry (R08)

`handOff` sets the status to Open, Chatwoot reports `conversation_status_changed: open`, and Replyline treats it as a person taking over: it deletes the turn that is still running. If the next call fails, `failTurn` updates zero rows and returns "retry", but there is nothing left to retry. The conversation is Open with no message for the customer, no private note and no team or labels.

**Fix.** Before `setStatus`, save `state.handoff = { text, note, routing, step }` (the column of finding 5). `cancelTurn` on a status change skips rows with `state ? 'handoff'`. The retry continues from `step`, without asking the model again.

### 18. Embeddings and transcription have no timeout (R25)

`respond` and `complete` use `LLM_TIMEOUT_MS`; `embedMany` and `transcribe` do not. If the provider accepts the connection and stays silent, the turn holds its lock connection until Node's fetch gives up (5 minutes by default), with 2 more tries after that. Twenty of those and the server answers nobody.

**Fix.** `abortSignal: AbortSignal.timeout(config.llmTimeoutMs)` in both calls. Also, `search` should fall back to full text when the embeddings fail: an answer with half the search is better than none.

### 19. A longer model outage sends conversations to people (R41)

Three attempts, each with the SDK's own 2 retries, last about a minute. With the model answering 429 for 60 seconds, nobody was sent to a person. With 180 seconds, 89 of 1,047 messages were (68 handoffs). A person is a correct ending, so nothing is lost, but a longer outage fills the team's inbox. It also multiplied the calls: 3,171 to the model for 582 answers.

**Fix.** Separate "this message fails" from "the provider is down". For 429, 5xx and timeouts of the model, keep retrying for longer (30 s, 1 min, 2 min, up to 10 minutes) before the handoff, and respect `retry-after`. Add an optional `LLM_FALLBACK_MODEL` from another provider for the last attempts. Configurable per tenant, because some businesses prefer a person after one minute.

### 20 to 36. Medium and low

- **20. Flows read only the last message (R28).** `lastMessage` is the flow's input. **Fix:** for `ask`, use the latest message of the burst that passes `extract`, or the whole burst; for `menu`, the latest one that matches an option. Keep the current behavior when none does.
- **21. Web widget menus lose the contact (R30).** In `message_updated`, `payload.sender` is the bot. The greeting says "Hi Replyline!" and tools bound to `contact.phone` fail. **Fix:** in `contextOf`, use `conversation.meta?.sender` first and `payload.sender` only when its type is `contact`.
- **22. Bursts over 32 messages (R09).** Burst and history share one `LIMIT HISTORY_MESSAGES + 20`. The oldest messages stay unhandled with no turn. **Fix:** two queries: every unhandled customer message (the partial index `messages_unhandled_idx` already exists), and the last `HISTORY_MESSAGES` of the rest.
- **23. Order of a burst (R29).** It follows the arrival order. "Canada" and "no, I mean Mexico" can swap. **Fix:** sort the burst by `chatwoot_message_id` when every message has one.
- **24. No visibility (R44).** `/ready` only checks that the database answers. A stuck queue, a revoked bot token or a rejected signature show up only as lines in the log. A server clock more than 5 minutes off rejects every signed webhook with no message at all. **Fix:** a `GET /metrics` (or fields in `/ready`) with pending, retrying and oldest turn, and the time of the last worker poll; a warning, at most once a minute, when a signature is rejected, with the clock difference.
- **25. Agent mode expires while active (R31).** `updated_at` of the session changes only when a flow step runs. **Fix:** save the session again after each answer in agent mode.
- **26. Labels and attributes (R32).** Chatwoot replaces the whole list, and Replyline sends the one the webhook carried, which can be minutes old. An automation's "vip" disappears. **Fix:** read the current ones right before writing, and use the webhook's only if Chatwoot refuses the read (bot tokens before 4.15).
- **27. One media error is final (R11).** `attachmentToText` turns every error into "could not be processed". **Fix:** rethrow timeouts, 429 and 5xx while attempts remain, so the turn retries; keep the current text for the last attempt and for permanent errors.
- **28. NUL characters (R10).** Postgres rejects them: 500, three tries, and the API asks the app to repeat it forever. A tool result with a NUL has a worse version: the message is sent, saving it fails, and the retry sends it again. **Fix:** remove `\u0000` in the reviver of `JSON.parse` at the intake, and in the two inserts of `receive`.
- **29. Long messages (R35).** 57,000 characters went to an embeddings model that takes about 30,000 (8,192 tokens), so every attempt fails. A long message also stays in the history and can break the next 12 turns. **Fix:** embed the last 8,000 characters; cut each history message at 4,000 and the question at 20,000.
- **30. Endless bursts (R26).** Each message postpones the answer with no limit. **Fix:** `run_at = LEAST(EXCLUDED.run_at, turn_jobs.created_at + interval '20 seconds')`, with `created_at` restarted when the row is locked by a running turn; `answerNow` waits until the `run_at` that the query returns.
- **31. Connections (R40).** Each server can open 15 + 20 = 35 connections, so three can need 105 and Postgres accepts 100 by default. It did not happen in the test (71 at most, at 23 messages per second). **Fix:** document `replicas × (DB_POOL_MAX + DB_LOCK_POOL_MAX) < max_connections - 10`. Also say that PgBouncer must run in session mode: the conversation locks belong to a session.
- **32. Leases without renewal (R27).** A turn over 180 seconds (slow tools, media, Chatwoot retries) is claimed by a second worker, which waits on the lock with a slot and a connection. It does not answer twice. **Fix:** renew `locked_until` every third of the lease while the turn runs, filtered by `claimed_by`.
- **33. Messages of closed conversations (R33).** The status `open` or `resolved` cancels the turn but leaves its messages unhandled, so the next turn answers them too. **Fix:** call `markHandled` next to those two `cancelTurn`.
- **34. Deleted tool in a flow (R34).** `getTool` throws before `on_error` can act, so the customer waits for three attempts. **Fix:** return `Error: the tool does not exist` from the `runTool` dependency. It should also refuse tools with `active = false`, which run today.
- **35. Filtered vector search (R42).** The planner uses the tenant's index for small tenants (exact results). In a table of 40,000 synthetic chunks, tenants with 6,000 or more switched to the HNSW index, which takes its 40 candidates from all tenants and filters afterwards: 22 to 27 rows came back instead of 40, and 55 to 72% of the best five. **Fix:** `SET hnsw.iterative_scan = strict_order` on each connection (pgvector 0.8 or later). It returned the 40 rows in the same test, although with synthetic vectors the best five stayed at 69 to 81%, so check it with real documents.
- **36. Learning twice (R36).** Two webhooks check for the previous event at the same time. **Fix:** do the check and the insert inside `pg_advisory_xact_lock`. Also, learning calls the model inside the webhook, which Chatwoot abandons after 5 seconds: run it after answering, one at a time.

## Fix order

1. **Deploys and intake:** findings 1, 2, 6, 8, 10, 15 and 18. Small and independent changes.
2. **One migration for durable turns:** findings 3, 4, 5, 11, 13, 17 and 32 share the columns `claimed_by` and `state` and the version sequence. Do them together.
3. **Takeover memory:** findings 9 and 16.
4. **HTTP API:** findings 7 and 12.
5. The rest, in any order.

## What is already solid

Each of these has a passing test or a run behind it:

- **Repeated webhooks:** five simultaneous deliveries of the same message give one answer.
- **Intake:** a message and its turn are saved together or not at all, so a failure there ends in a 500 and a retry of Chatwoot.
- **Voice notes in a row** are all understood, even if one arrives while the previous one is transcribed.
- **Bursts:** 20 messages in 2 seconds give one answer that covers the 20.
- **Several servers:** 40 conversations with every webhook sent to both servers, one answer each. Eight workers polling at once never take the same turn.
- **`kill -9`** after storing the message, after claiming the turn and while the model works: another server answers, once.
- **Dropped database connections,** even the one that holds the conversation's lock: the process stays up and the answer goes out once.
- **An agent's text reply** while the model thinks stops the bot.
- **Tools that hang,** before or after their headers, or drop the connection: an error for the model within the timeout.
- **A model that fails or hangs** delays the answer and does not lose it, within the attempts.
- **Odd payloads:** empty bodies, arrays, half an emoji, right-to-left text, 20,000 characters, broken attachments. None causes a 500, except the NUL character (finding 28).
- **Signatures** accept 5 minutes of clock difference in both directions and reject the rest.
- **Migrations:** six processes migrating an empty database at once all finish well.
- **Abandoned flows** start over after the timeout instead of taking an old answer.
