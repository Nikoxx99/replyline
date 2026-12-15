# Replyline

Open-source AI agent (Apache 2.0) that answers a business's customers on WhatsApp, Instagram, Messenger and the other Chatwoot channels. It is for businesses that already work in Chatwoot and want a bot to resolve the repetitive questions and hand the rest to their human agents. It is built for anyone, anywhere: the code, CLI, panel and docs are in English, and the agent answers in each customer's language. Technical detail in `docs/architecture.md`; usage in `README.md`.

## Working on the repo

- pnpm and Node 26+ (ML-KEM needs Node 26 / OpenSSL 3.5). `pnpm typecheck`, `pnpm test` (needs `DATABASE_URL` with pgvector; default `postgres://replyline:replyline@localhost:5432/replyline_test`), `pnpm build`.
- Tests use `LLM_PROVIDER=fake`: `src/core/fake-model.ts` implements the AI SDK model interface, so tools and the whole flow are tested without API keys. When you change a prompt or a marker (`HANDOFF: [category]`, `EXTRACT_FAQ`, `DESCRIBE_IMAGE`), update the fake model too.
- All data is per tenant: every query filters by `tenant_id`.
- Secrets stored in the database (Chatwoot bot token, webhook secret, tool headers) go through `src/core/secrets.ts` (`encryptSecret`/`decryptSecret`, format `pq1:`). A new secret column must be encrypted the same way and added to `reencryptAll` and `countPlaintext` in `src/core/secret-store.ts`.
- Schema: one new migration per change in `migrations/`, idempotent (`IF NOT EXISTS`). New behavior starts off, or keeps the previous behavior for tenants that already exist.
- CLI, panel and docs text in plain English. Customer-facing text comes from the model in the customer's language, or from the tenant's own settings.
