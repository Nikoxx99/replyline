# Contributing to Replyline

For a bug, include the smallest example that reproduces it. For a feature, describe what the customer or agent is trying to do. Use fictional messages and remove tokens, private links and customer details. Report vulnerabilities [privately](SECURITY.md).

## Run the project locally

Use Node.js 26 or newer and the pnpm version listed in `package.json`. The end-to-end tests need PostgreSQL 16 or newer with pgvector. Use a dedicated test database. The suite runs migrations, rotates keys and clears test tenants.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

The default test database is `postgres://replyline:replyline@localhost:5432/replyline_test`. Set `DATABASE_URL` before running the tests to use a different test database. The database user needs permission to create tables. Install the `vector` and `pgcrypto` extensions in that database if the user cannot create them.

The suite sets `LLM_PROVIDER=fake` and uses fake embeddings, transcription, Chatwoot and business APIs. You can run `pnpm test:unit` without PostgreSQL. Neither suite needs an API key.

## Send a change

1. Branch from `main`. Keep each pull request focused on one change.
2. Add a test for the behavior. If you change a prompt or a marker, update the [fake model](src/core/fake-model.ts) too.
3. Scope queries to the tenant. Use the existing [secret store](src/core/secret-store.ts) for credentials and add an idempotent migration for schema changes.
4. Run the checks above. Describe how to verify the change and include screenshots for visible changes. Keep the CLI, panel and documentation in English.

Please follow the [code of conduct](CODE_OF_CONDUCT.md).
