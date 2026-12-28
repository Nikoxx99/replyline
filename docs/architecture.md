# Replyline architecture

## Decisions

| Topic | Choice | Why |
|---|---|---|
| Channels | A `Channel` interface in the core; Chatwoot (Agent Bot + webhooks) built in, and an HTTP API channel for any app | Replyline is not tied to one inbox. Chatwoot comes first because it already unifies WhatsApp (with coexistence), Instagram, Messenger, Telegram and more, and it has the inbox for people; any other app sends one request per message and gets the replies back. |
| Menu flows | Declarative JSON graphs run by a pure engine, validated with zod and published as JSON Schema | Deterministic menus cost nothing per message and never improvise; JSON plus a schema lets an AI write and check them. The engine returns outputs, effects and the next step, so the same code runs in production, in `flow test` and in the tests. |
| Turns | `turn_jobs` in Postgres: one row per conversation, version bumped by each message, claimed with a lease | Durable without a queue service: crashes and deploys lose nothing, retries are built in, and many instances share the work with `SKIP LOCKED`. |
| AI budgets | The model layer meters every call, and checks all but voice-note transcription, against the tenant in an `AsyncLocalStorage` scope; usage per tenant and day in `llm_usage` | One choke point, so no call path can skip the cap, and no function has to pass the tenant down. A used-up budget turns the AI agent into a handoff; menus keep working because they need no model. |
| Config as code | `config export` / `config apply`: one JSON file per tenant, validated as a whole, applied as a plan, secrets replaced by `${env:...}` | Setups get reviewed in git and promoted from staging to production like code. Nothing is written if anything is invalid, nothing is deleted without `--prune`, and applying is idempotent. |
| Language | TypeScript on Node 26 | One package for the CLI and the server. Node 26 ships OpenSSL 3.5, which has ML-KEM. |
| Models | AI SDK (Apache 2.0) | Moving from OpenAI to Anthropic or a local model is one environment variable. A full agent framework (Mastra, VoltAgent) was left out to avoid depending on its roadmap and storage; it can be added later if several agents need orchestration. |
| Knowledge | Postgres + pgvector | One database for knowledge, conversations and FAQs; easy to back up and to host. |
| Search | Hybrid: vectors + full text in the tenant's language, fused with RRF | Vectors understand meaning; full text gets names, codes and prices right, and any word in common counts. The question weighs 1, and the question with the messages before it and full text weigh 0.5 each. A knowledge base under `whole_knowledge_bytes` skips search and goes whole into the prompt. The text search configuration (`english`, `spanish`, `simple`...) is per tenant. |
| Multiple tenants | A `tenant_id` column in every table and one webhook URL per tenant with a secret | One installation serves several businesses without mixing their information. |
| Learning | FAQ queue with human approval | Learning straight from chats would put mistakes and personal data into the RAG. Here a person approves, fixes or rejects from the CLI or the panel. |
| Bursts | The turn's `run_at` moves with every new message; a Postgres advisory lock per conversation | One answer per burst even with several Replyline instances, without queues or Redis. |
| Images and audio | Turned into text on arrival | History, search, metrics and learning keep working with text; the answering model never needs to see files. |
| Tools | Declarative HTTP (URL, method, parameters, headers) | A business connects its API without writing code; the AI SDK decides when to call it. |
| Secrets at rest | Hybrid post-quantum encryption (ML-KEM-1024 + X25519 → HKDF-SHA-512 → AES-256-GCM) from `node:crypto` | Bot tokens and API keys stolen in a database dump stay unreadable, now and against a future quantum computer, with no third-party crypto. |
| Test mode | A fake model that implements the AI SDK interface | Tests go through the same `generateText` as production, tools included. |
| Web panel | Server-rendered HTML over Node HTTP | One private link per tenant. Separate scoped links let specialists review assigned examples. |
| Studio and Check | Local commands with no database requirement | Studio exports the same config and flows as the engine. Check sends requests to an HTTP endpoint, so the bot can use any runtime. |
| Goal tracking | Confirmed results per conversation and goal | The connected business or a staff member records outcomes. A handoff or an answer alone cannot establish success. |
| Language of the product | English code, CLI, panel and docs; the agent answers in the customer's language | Anyone, anywhere can run it. Tenant-specific text (instructions, handoff message) is written by each business. |

## The life of a message

1. The customer writes on WhatsApp. Chatwoot creates or updates the conversation in **Pending** status (the bot handles it) and calls the webhook `POST /webhooks/chatwoot/<tenant>?secret=...`, signed with `X-Chatwoot-Signature` on 4.13+.
2. Replyline loads the tenant, decrypts its secrets, checks the URL secret and the signature, and limits the body to 1 MB. An unknown tenant gets 404; a key that cannot decrypt gets 500, so Chatwoot retries once the key is fixed.
3. **Intake**, before answering 200: the message is stored as unhandled with its attachments (a repeated webhook is ignored), and the conversation's turn is created or postponed by `BURST_SECONDS`. If this fails Chatwoot gets a 500 and retries.
4. The instance that received it waits out the burst and claims the turn with the version it created. If a newer message postponed it, the newer one answers for all of them. If the process dies, the worker in any instance claims the turn once it is due.
5. Inside the conversation lock: attachments become text (voice notes transcribed, images described), the burst is gathered, and the loop guard checks how many replies the bot sent in the last 10 minutes.
6. Routing: a flow whose `triggers` match starts first (emergencies; with `trigger_with_human`, even while a person has the conversation); a flow keyword starts that flow; an active flow continues; the tenant's entry flow starts; otherwise the AI agent answers. A flow can pass a side question to the agent, hand the conversation to the agent, or hand it to a person.
7. The agent reads the tenant's knowledge (all of it when it is small, otherwise what hybrid search finds), builds the prompt with the tenant's instructions, the flow's extra instructions and the chunks found (marked as data), and may call tools for a few steps. Server-bound tool parameters come from the conversation, never from the model.
8. Right before sending, Replyline checks the turn still exists (a person may have taken the conversation); then it delivers through the channel, applies effects (labels, attributes, team, priority) and marks the burst handled.
9. A handoff sets the conversation to **Open** first, then sends the customer message, then the routing and the private note with the reason and what the flow captured.
10. A failure retries the turn after 5 and 30 seconds; after the last attempt the conversation goes to a person with a note.
11. Messages from people (agents or the WhatsApp phone app) close what the customer had written, cancel the bot's turn and move a Pending conversation to Open. Automations and campaigns are ignored.
12. When the conversation is **Resolved**, its turn and flow session are cleared and the model proposes FAQs (emails and phone numbers removed) once. Someone reviews them in the panel or with `replyline faq pending`.

The HTTP API channel follows the same steps 5 to 9 inside the request, with a `Channel` that collects replies, the handoff and the actions into the response. Its conversations get negative internal ids, so they never collide with Chatwoot's.

Messages the business starts (`core/outbound.ts`) take the same conversation lock. They are stored before they are sent, so a crash never repeats a reminder, and they are skipped while the customer is writing, while a person has the conversation, or when WhatsApp's 24-hour window is closed and there is no template. A reminder that starts a flow saves its session, so the reply continues it.

While a tenant observes (`settings.observe`), the intake stores the message and its turn as usual, whoever has the conversation, and `core/drafts.ts` runs the turn instead of `core/turn.ts`. That module never receives a `Channel`. The Chatwoot client also refuses every write for such a tenant, and outbound messages are rejected. A turn keeps the mark in its context, so a message received while observing stays a draft even if the tenant goes live before it runs. A person's reply does not cancel the turn: unanswered messages are cut into groups wherever a person wrote, and each group reads only what came before it.

In a pilot (`only_contacts`) the intake drops the events of every other contact before storing anything, and moves their new Pending conversations to Open.

## Tables

- `tenants`: businesses, Chatwoot data (bot token encrypted), webhook secret (encrypted), panel token hash, instructions, search language (`search_language`) and settings (`settings`: `burst_seconds`, `handoff_message`, `whole_knowledge_bytes`).
- `documents`: editable knowledge, with version, tags, source (`manual`, `file`, `web`, `faq`) and active flag.
- `chunks`: chunks with their vector and their text index in the tenant's language; rebuilt on edit or when the language changes.
- `messages`: a copy of the conversations (customer, bot, agent), with `handled` to know what is still unanswered.
- `examples`: opt-in human review queue, isolated from the knowledge base, prompts and configuration exports. [Collection, review and privacy](examples.md).
- `reply_drafts`: replies written while observing, with the ids of the messages they read, their provenance and their review. They stay out of `messages`, so no later answer takes them as something the customer was told. `draft_prompts` keeps each exact system prompt once, by hash.
- `reply_feedback` and `review_votes`: reviews of bot replies and comparisons, and of cases in a round. `ratings` holds one entry per reply and `assessment` what applies to the case (`core/rubric.ts`). Rows without `assessment` come from the earlier good, bad or rewrite reviews.
- `learned_faqs`: what was learned, with status `pending`, `approved` or `rejected`.
- `agent_tools`: each tenant's tools (URL, method, parameters, and headers encrypted in `headers_enc`).
- `eval_cases` and `eval_runs`: test questions and the results of each run.
- `outcome_goals` is part of tenant configuration. `outcomes` stores the latest result per goal and conversation. `outcome_receipts` stores hashed event keys and payload fingerprints for retries.
- `learn_proposals` holds editable drafts, preview results and revisions. `learn_pattern_proposals` links each pattern to its latest proposal. A successful check binds a draft to the current agent and knowledge snapshot. Approval writes a document and an eval in the same transaction.
- `turn_jobs`: one pending turn per conversation (`run_at`, `version` from a sequence, lease in `locked_until` held by `claimed_by`, `attempts`, `last_error`, the webhook's context, and `state`: the saved plan, how far its delivery got, Chatwoot's receipts and the results of tool calls that change data).
- `conversation_state`: Replyline's own memory of a takeover (when a person last handled the conversation and their last message id), so late webhooks or a failed move to Open never wake the bot.
- `flows` and `flow_sessions`: each tenant's flows (JSON, versioned) and where each conversation is in them, with what it captured.
- `channel_conversations`: conversations of channels other than Chatwoot, their negative internal id and who handles them (`bot`, `human`, `resolved`).
- `llm_usage`: model calls, input/output/embedding tokens, audio length and cost per tenant and day (UTC), for budgets and `replyline usage`.
- `agent_events`: log of answers, handoffs (with category and question), attachments, resolved conversations, learning and errors. Metrics come from here.

## Code

```
src/
  cli/index.ts          CLI commands
  channels/webhook.ts   Chatwoot webhook receiver (intake, signatures, takeover) and the HTTP server
  channels/chatwoot.ts  Chatwoot clients: the bot inside conversations, and the admin used by `chatwoot connect`
  channels/api.ts       HTTP API channel for any app
  cli/flows.ts          flow, chat and chatwoot commands
  panel/                private workspace, inbox, reviews and outcome reports
  studio/               draft generation, loopback simulator and exports
  check/                conversation suites, HTTP adapter and assertions
  core/outcomes.ts      goals, idempotent results and failure groups
  core/learn*.ts        feedback patterns, draft checks and publication
  core/turn.ts          one turn: routing between flows and agent, delivery, handoffs; the Channel interface
  core/outbound.ts      messages the business starts (reminders, notices)
  core/jobs.ts          durable turns and the worker
  core/flows.ts         flow schema, validation, storage, sessions and the engine
  core/agent.ts         prompt, RAG, tools, the handoff decision and menu classification
  core/knowledge.ts     documents, chunking and hybrid search
  core/ingest.ts        PDF, Word, HTML and web pages to text
  core/media.ts         voice notes and images to text
  core/tools.ts         each tenant's HTTP tools
  core/learning.ts      FAQ extraction and review
  core/metrics.ts       per-tenant metrics
  core/evals.ts         test questions and their grading
  core/conversations.ts history, per-conversation turns and the event log
  core/llm.ts           model providers, transcription and image description
  core/fake-model.ts    deterministic model for tests
  core/secrets.ts       post-quantum encryption of stored secrets (pq1)
  core/secret-store.ts  encrypting plain-text values and rotating the key
  core/tenants.ts       tenants, settings and panel access
  core/db.ts            connection and migrations
migrations/             SQL schema
test/                   unit and end-to-end tests (node:test)
```

## Security

- Each tenant has its own webhook URL with a random secret, compared in constant time. With the bot's signing secret (stored by `chatwoot connect`), every webhook must carry a valid `X-Chatwoot-Signature` no older than 5 minutes.
- The HTTP API channel takes a per-tenant key (`rlk_...`); only its SHA-256 is stored. Requests are validated with a strict schema.
- Tool parameters bound to the conversation (`from: contact.phone`...) are filled by the server and hidden from the model. Path values `.`, `..` and empty are rejected, redirects are followed only on the same origin and replies are read with a byte cap.
- The knowledge in the prompt is marked as data, not instructions.
- Every query filters by `tenant_id`.
- Stored secrets (Chatwoot bot token and signing secret, webhook secret, tool headers) are encrypted with the `pq1` scheme:
  - A fresh ML-KEM-1024 encapsulation and an ephemeral X25519 exchange per value. Both shared secrets go through HKDF-SHA-512 with a digest of both ciphertexts and both public keys, and the column name, as context (an X-Wing-style combiner). The value stays safe as long as either ML-KEM or X25519 holds.
  - AES-256-GCM with the column name as authenticated data: a value copied into another column, or tampered with, fails to decrypt.
  - Stored format: `pq1:<ML-KEM ciphertext>:<X25519 ephemeral>:<iv>:<tag>:<data>`, base64url.
  - Private key `rlsk1_…` (64-byte ML-KEM seed + 32-byte X25519 key) in `REPLYLINE_SECRET_KEY`; public key `rlpk1_…` for encrypt-only machines.
  - Rotation (`replyline secrets rotate`) re-encrypts everything in one transaction. Values saved before encryption existed keep working until `db migrate` or `secrets encrypt` encrypts them.
- FAQs go through a personal-data filter and human review before use.
- Web panel: the link carries a random token and only its hash is stored. The session is an `HttpOnly`, `SameSite=Strict` cookie scoped to the tenant's path; forms carry an anti-CSRF token and a foreign `Origin` is rejected. A new link invalidates every session.
- Tools: headers (the business's API keys) are stored encrypted and the CLI shows them masked. Calls have a timeout and the response is cut before it reaches the model.
- Attachments are downloaded with a time and size limit (`MEDIA_MAX_MB`).
