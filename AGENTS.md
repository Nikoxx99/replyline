# Replyline

Open-source (Apache 2.0), channel-agnostic engine for AI agents and menu chatbots ("1. Orders, 2. Sales...") that answer a business's customers on any messaging channel and hand the rest to its people. Chatwoot is supported out of the box from day one (and through it WhatsApp, Instagram, Messenger, Telegram and the rest); any other app plugs in through the HTTP API channel. It is not "for Chatwoot": new channels implement the `Channel` interface in `src/core/turn.ts`. It is meant to be small, robust and easy to change by people and by AI (CLI first, JSON in and out). It is built for anyone, anywhere: the code, CLI, panel and docs are in English, and the agent answers in each customer's language. Technical detail in `docs/architecture.md`; usage in `README.md`.

## Working on the repo

- pnpm and Node 26+ (ML-KEM needs Node 26 / OpenSSL 3.5). `pnpm typecheck`, `pnpm test` (needs `DATABASE_URL` with pgvector; default `postgres://replyline:replyline@localhost:5432/replyline_test`), `pnpm build`.
- Tests use `LLM_PROVIDER=fake`: `src/core/fake-model.ts` implements the AI SDK model interface, so tools and the whole flow are tested without API keys. When you change a prompt or a marker (`HANDOFF: [category]`, `EXTRACT_FAQ`, `DESCRIBE_IMAGE`), update the fake model too.
- All data is per tenant: every query filters by `tenant_id`.
- Secrets stored in the database (Chatwoot bot token and signing secret, webhook secret, tool headers) go through `src/core/secrets.ts` (`encryptSecret`/`decryptSecret`, format `pq1:`). A new secret column must be encrypted the same way and added to `reencryptAll` and `countPlaintext` in `src/core/secret-store.ts`.
- Schema: one new migration per change in `migrations/`, idempotent (`IF NOT EXISTS`). New behavior starts off, or keeps the previous behavior for tenants that already exist.
- Channel-specific code lives in `src/channels/`; `src/core/` never imports a channel, only the `Channel` interface. Chatwoot conversation ids are positive; conversations from other channels get negative internal ids, so they never collide.
- Observe mode (`settings.observe`) must never write to a channel: `src/core/drafts.ts` takes no `Channel`, and `ChatwootClient` refuses writes. A new way to send something checks `observing(tenant)` and gets a case in `test/drafts.test.ts`.
- The review rubric lives in `src/core/rubric.ts`. Adding a dimension or changing what one means raises `RUBRIC`, and saved reviews must stay readable.
- Every model call goes through `src/core/llm.ts`, which checks and meters the tenant's AI budget (`src/core/budget.ts`). A new entry point that calls the model on behalf of a tenant runs inside `withTenant(tenant, ...)`; one that must not fail when the budget is used up catches `BudgetExceededError`.
- Config as code (`src/core/config-io.ts`): a new tenant-level setting or table that belongs to a tenant's setup goes into `config export`/`apply` too, never with secrets, and `replyline.schema.json` is regenerated (`replyline config schema -o replyline.schema.json`).
- Flows (`src/core/flows.ts`) are pure: the engine returns outputs, effects and the next step, and the caller delivers them. Validate every flow with `checkFlow`; when you add a node type, update the JSON Schema test and `examples/flows/`.
- CLI, panel and docs text in plain English. Customer-facing text comes from the model in the customer's language, or from the tenant's own settings.
