# Replyline architecture

## Decisions

| Topic | Choice | Why |
|---|---|---|
| Channels | Chatwoot (Agent Bot + webhooks) | It already unifies WhatsApp (with coexistence), Instagram, Messenger and more, and it has the inbox for human agents. Replyline reimplements nothing from Meta. |
| Language | TypeScript on Node 26 | One package for the CLI and the server. Node 26 ships OpenSSL 3.5, which has ML-KEM. |
| Models | AI SDK (Apache 2.0) | Moving from OpenAI to Anthropic or a local model is one environment variable. A full agent framework (Mastra, VoltAgent) was left out to avoid depending on its roadmap and storage; it can be added later if several agents need orchestration. |
| Knowledge | Postgres + pgvector | One database for knowledge, conversations and FAQs; easy to back up and to host. |
| Search | Hybrid: vectors + full text in the tenant's language, fused with RRF | Vectors understand meaning; full text gets names, codes and prices right. The text search configuration (`english`, `spanish`, `simple`...) is per tenant. |
| Multiple tenants | A `tenant_id` column in every table and one webhook URL per tenant with a secret | One installation serves several businesses without mixing their information. |
| Learning | FAQ queue with human approval | Learning straight from chats would put mistakes and personal data into the RAG. Here a person approves, fixes or rejects from the CLI or the panel. |
| Bursts | Short wait per conversation + a Postgres advisory lock | One answer per burst even with several Replyline instances, without queues or Redis. |
| Images and audio | Turned into text on arrival | History, search, metrics and learning keep working with text; the answering model never needs to see files. |
| Tools | Declarative HTTP (URL, method, parameters, headers) | A business connects its API without writing code; the AI SDK decides when to call it. |
| Secrets at rest | Hybrid post-quantum encryption (ML-KEM-1024 + X25519 → HKDF-SHA-512 → AES-256-GCM) from `node:crypto` | Bot tokens and API keys stolen in a database dump stay unreadable, now and against a future quantum computer, with no third-party crypto. |
| Test mode | A fake model that implements the AI SDK interface | Tests go through the same `generateText` as production, tools included. |
| Web panel | Server-rendered HTML with Hono, no UI framework | No build and no front-end dependencies; one private link per tenant. |
| Language of the product | English code, CLI, panel and docs; the agent answers in the customer's language | Anyone, anywhere can run it. Tenant-specific text (instructions, handoff message) is written by each business. |

## The life of a message

1. The customer writes on WhatsApp. Chatwoot creates or updates the conversation in **Pending** status (the bot handles it) and calls the webhook `POST /webhooks/chatwoot/<tenant>?secret=...`.
2. Replyline loads the tenant, decrypts its secrets and checks the webhook secret. It answers Chatwoot right away and processes the event in the background. An unknown tenant gets 404; a key that cannot decrypt gets 500, so Chatwoot retries once the key is fixed.
3. When the message has attachments, it downloads voice notes and transcribes them, and describes images with the model. Everything becomes text.
4. It stores the message as unhandled. When Chatwoot sends the same message again, it is ignored.
5. It waits `BURST_SECONDS`. If another customer message arrived meanwhile, this turn ends and the latest one answers.
6. It takes the conversation lock, gathers the unhandled messages (the burst) and searches the tenant's knowledge (burst + the customer's latest messages).
7. It builds the prompt with the tenant's instructions, the chunks found and its tools. The model can call tools for a few steps (`MAX_TOOL_STEPS`).
8. When the model answers, it sends the answer through the Chatwoot API and marks the burst as handled.
9. When the model replies `HANDOFF: [category] reason` (optionally followed by a line for the customer in their language), it sends the customer the tenant's handoff message or that line, leaves a private note with the category and the reason, and sets the conversation to **Open**.
10. Messages from human agents also arrive by webhook; they are stored and close what the customer had written.
11. When the conversation is marked **Resolved**, the model extracts reusable questions and answers, emails and phone numbers are removed, and they become **pending** FAQs.
12. Someone at the business reviews them in the panel or with `replyline faq pending`. Approved ones become knowledge documents.

## Tables

- `tenants`: businesses, Chatwoot data (bot token encrypted), webhook secret (encrypted), panel token hash, instructions, search language (`search_language`) and settings (`settings`: `burst_seconds`, `handoff_message`).
- `documents`: editable knowledge, with version, tags, source (`manual`, `file`, `web`, `faq`) and active flag.
- `chunks`: chunks with their vector and their text index in the tenant's language; rebuilt on edit or when the language changes.
- `messages`: a copy of the conversations (customer, bot, agent), with `handled` to know what is still unanswered.
- `learned_faqs`: what was learned, with status `pending`, `approved` or `rejected`.
- `agent_tools`: each tenant's tools (URL, method, parameters, and headers encrypted in `headers_enc`).
- `eval_cases` and `eval_runs`: test questions and the results of each run.
- `agent_events`: log of answers, handoffs (with category and question), attachments, resolved conversations, learning and errors. Metrics come from here.

## Code

```
src/
  cli/index.ts          CLI commands
  channels/webhook.ts   webhook receiver, bursts and the logic of each event
  channels/chatwoot.ts  Chatwoot API client
  panel/                web panel (FAQs, metrics, evals)
  core/agent.ts         prompt, RAG, tools and the handoff decision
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

- Each tenant has its own webhook URL with a random secret, compared in constant time.
- Every query filters by `tenant_id`.
- Stored secrets (Chatwoot bot token, webhook secret, tool headers) are encrypted with the `pq1` scheme:
  - A fresh ML-KEM-1024 encapsulation and an ephemeral X25519 exchange per value. Both shared secrets go through HKDF-SHA-512 with a digest of both ciphertexts and both public keys, and the column name, as context (an X-Wing-style combiner). The value stays safe as long as either ML-KEM or X25519 holds.
  - AES-256-GCM with the column name as authenticated data: a value copied into another column, or tampered with, fails to decrypt.
  - Stored format: `pq1:<ML-KEM ciphertext>:<X25519 ephemeral>:<iv>:<tag>:<data>`, base64url.
  - Private key `rlsk1_…` (64-byte ML-KEM seed + 32-byte X25519 key) in `REPLYLINE_SECRET_KEY`; public key `rlpk1_…` for encrypt-only machines.
  - Rotation (`replyline secrets rotate`) re-encrypts everything in one transaction. Values saved before encryption existed keep working until `db migrate` or `secrets encrypt` encrypts them.
- FAQs go through a personal-data filter and human review before use.
- Web panel: the link carries a random token and only its hash is stored. The session is an `HttpOnly`, `SameSite=Strict` cookie scoped to the tenant's path; forms carry an anti-CSRF token and a foreign `Origin` is rejected. A new link invalidates every session.
- Tools: headers (the business's API keys) are stored encrypted and the CLI shows them masked. Calls have a timeout and the response is cut before it reaches the model.
- Attachments are downloaded with a time and size limit (`MEDIA_MAX_MB`).
