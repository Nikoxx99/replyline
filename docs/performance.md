# Performance & footprint

Replyline is built to stay small, start fast, and run comfortably on a low-cost VPS alongside Postgres. All numbers below were measured reproducibly with [`scripts/bench.ts`](../scripts/bench.ts) on Node 26.13.0, PostgreSQL 18.7 with pgvector 0.8.1, and Docker 29.1.3.

## Baseline vs optimized (`feat/lean-fast`)

| Metric | Baseline (`main`) | After (`feat/lean-fast`) | Change |
|---|---:|---:|---:|
| Direct production dependencies (`package.json`) | 12 | **0** | **-100%** |
| Installed production packages (`pnpm deploy --prod`) | 64 | **0** | **-100%** |
| Production `node_modules` size | 37.06 MiB | **0 MiB** | **-100%** |
| Total runtime payload (`dist/` + prod `node_modules`) | 37.33 MiB | **4.18 MiB** *(257 KiB entry + lazy chunks)* | **-88.8%** |
| Docker image size (OCI content / Docker disk usage) | 93.70 MiB / 429 MB¹ | **54.49 MiB / 221 MB** | **-41.8% / -48.5%** |
| Server cold start to first `/health` 200 OK (median / p95) | 322.7 ms / 345.3 ms | **92.8 ms / 120.3 ms** | **-71.2% / -65.2%** |
| CLI `--help` latency (median) | 317.7 ms | **93.8 ms** | **-70.5%** |
| CLI `secrets generate-key` latency (median, ML-KEM-1024) | 325.7 ms | **89.9 ms** | **-72.4%** |
| Idle RAM (RSS) — local Node (Windows, median) | 89.72 MiB *(+54.9 MiB app)* | **58.48 MiB** *(+23.7 MiB app)* | **-34.8%** *(-56.8% app overhead)* |
| Idle RAM (RSS) — Linux Docker container (`VmRSS`) | 101.36 MiB *(+52.2 MiB app)* | **74.39 MiB** *(+25.2 MiB app)* | **-26.6%** *(-51.7% app overhead)* |
| Hybrid `search()` warm p95 (271 chunks, fake embeddings) | 2.93 ms | **1.76 ms** *(0 embed calls on hit)* | **-39.9%** *(saves ~80–200 ms API RTT in prod)* |
| Webhook `handleEvent()` p95 (fake LLM, `BURST_SECONDS=0`) | 19.35 ms *(10 DB queries)* | **16.69 ms** *(10 DB queries²)* | **-13.7%** |
| Document reindex (1 of 12 paragraphs changed) | 16.72 ms · 17 DB queries · 12 embeds | **5.52 ms · 6 DB queries · 1–2 embeds** | **-67.0% time · -64.7% queries · ~83–92% fewer embeds** |

¹ The baseline `Dockerfile` on `main` used `RUN corepack enable`, which fails to build on `node:26-slim` because Node 26 removed Corepack. Baseline Docker size and container RSS were measured with `RUN npm install -g pnpm@12.16.1` keeping the exact baseline `node:26-slim` + `prod node_modules` runtime layout.
² `webhookDbQueriesPerMsg` stays at 10 because `src/channels/webhook.ts`, `src/core/conversations.ts`, `src/core/agent.ts`, and `src/core/tenants.ts` were kept untouched in this branch to avoid conflicts with parallel work (see [Next opportunities](#next-opportunities)).

### Docker base image comparison

All three candidates were built with the same bundled `dist/` (no `node_modules`) and verified with `replyline secrets generate-key` (Node 26 + OpenSSL 3.5 ML-KEM-1024):

| Runtime base | OCI content size | Docker disk usage | ML-KEM-1024 | Selected |
|---|---:|---:|---|---|
| `node:26-slim` (baseline + `node_modules`) | 93.70 MiB | 429 MB | Yes | No |
| `node:26-slim` (bundled `dist/` only) | 86.87 MiB | 374 MB | Yes | No |
| `node:26-alpine` (bundled `dist/` only) | 61.37 MiB | 257 MB | Yes | No |
| **`alpine:3.25` + Node 26 binary only** *(no npm/headers)* | **54.49 MiB** | **221 MB** | **Yes** | **Yes** |

Distroless does not yet publish a Node 26 image with OpenSSL 3.5 (required for `node:crypto` ML-KEM-1024). Copying only `/usr/local/bin/node` from `node:26-alpine` onto `alpine:3.25` with `libstdc++`, `libgcc`, `libatomic`, and `ca-certificates` removes npm, yarn, and C++ headers (~25 MB) while keeping a non-root `replyline` user, a built-in Node `HEALTHCHECK`, and `/bin/sh` for `docker-compose.yml` startup migrations.

## Comparison with existing self-hosted platforms

Docker image sizes are live `linux/amd64` compressed sizes queried from the Docker Hub v2 API (`https://hub.docker.com/v2/repositories/<repo>/tags/latest`, checked December 2026). Memory and container counts come from each project's official documentation; items marked *(estimate)* are practical community/operational estimates where official docs do not state an idle RSS figure.

| Platform | Image(s) | Compressed image (`amd64`) | Replyline vs competitor | RAM footprint / minimum | App services (excl. DB) | Sources |
|---|---|---:|---:|---|---|---|
| **Replyline** | `Dockerfile` (`alpine:3.25` + Node 26) | **54.5 MiB** | — | **74 MiB** idle RSS *(measured)* | **1** *(CLI + webhook + panel)* | This repo (`scripts/bench.ts`) |
| **n8n** | `n8nio/n8n:latest` | 351.3 MiB | **-84.5%** | 320 MB – 2 GB baseline | 1 | [Docker Hub](https://hub.docker.com/r/n8nio/n8n/tags), [n8n hosting docs](https://docs.n8n.io/hosting/) |
| **Typebot** | `typebot-builder` + `typebot-viewer` | 405.1 MiB *(295.7 + 109.4)* | **-86.5%** | ~1–2 GB *(estimate, 2 Next.js apps)* | 2 | [Docker Hub builder](https://hub.docker.com/r/baptistearno/typebot-builder/tags), [viewer](https://hub.docker.com/r/baptistearno/typebot-viewer/tags), [Typebot docs](https://docs.typebot.io/self-hosting/deploy/docker) |
| **Botpress** | `botpress/server:latest` | 918.3 MiB | **-94.1%** | 4 GB min / 8 GB rec. | 1 | [Docker Hub](https://hub.docker.com/r/botpress/server/tags), [Botpress v12 docs](https://v12.botpress.com/) |
| **Dify** | `dify-api` + `dify-web` *(core app only)* | 1,058.3 MiB+ *(922.4 + 135.9)* | **-94.8%+** | 4 GiB min / 8 GiB Docker Desktop | 6+ *(api, worker, web, sandbox, redis, vector DB, nginx)* | [Docker Hub dify-api](https://hub.docker.com/r/langgenius/dify-api/tags), [dify-web](https://hub.docker.com/r/langgenius/dify-web/tags), [Dify Docker Compose docs](https://docs.dify.ai/getting-started/install-self-hosted/docker-compose) |
| **Rasa** | `rasa/rasa:latest` | 1,070.8 MiB | **-94.9%** | 4 GB min / 8–16 GB prod | 1–2 *(+ action server)* | [Docker Hub](https://hub.docker.com/r/rasa/rasa/tags), [Rasa docs](https://rasa.com/docs/rasa/) |
| **Flowise** | `flowiseai/flowise:latest` | 1,476.2 MiB | **-96.3%** | ~2–4 GB *(estimate)*; 8 GB queue mode | 1 *(+ Redis in queue mode)* | [Docker Hub](https://hub.docker.com/r/flowiseai/flowise/tags), [Flowise docs](https://docs.flowiseai.com/configuration/deployment/docker) |

## What changed

1. **Bundled, code-split ESM (`scripts/build.mjs`)**: `pnpm build` bundles `src/cli/index.ts` with `esbuild` (`format: "esm"`, `splitting: true`, `minify: true`, `treeShaking: true`). Entry size is 257 KiB; heavy modules (`ai`, `@ai-sdk/openai`, `@ai-sdk/anthropic`, `mammoth`, `unpdf`) live in separate lazy chunks loaded only on first use. Unused `@ai-sdk/gateway` is stubbed out. Production deployments require zero `node_modules`.
2. **Zero-dependency HTML ingest (`src/core/ingest.ts`)**: Replaced `node-html-parser` (and its 10 transitive packages, ~2.4 MiB) with a lightweight streaming HTML tokenizer and link extractor, preserving identical Markdown/heading/list/table output.
3. **Lazy provider & AI SDK loading (`src/core/llm.ts`)**: `ai`, `@ai-sdk/openai`, `@ai-sdk/anthropic`, and `fake-model` are dynamically imported on first call, so `serve`, `--help`, `secrets`, and `db` commands never parse or retain unused LLM SDKs in RAM. Tightened `DESCRIBE_IMAGE` prompt to trim token overhead.
4. **Parallel media processing & streaming size guard (`src/core/media.ts`)**: Multi-attachment messages download and transcribe/describe concurrently via `Promise.all`, and downloads enforce `MEDIA_MAX_MB` while streaming chunks instead of buffering unbounded bodies first.
5. **Minimal Alpine runtime image (`Dockerfile`, `.dockerignore`, `docker-compose.yml`)**: Multi-stage build using `node:26-alpine` to compile and `alpine:3.25` + only the Node 26 binary at runtime, running as non-root user `replyline`, with a built-in Node `HEALTHCHECK` and healthy Postgres startup ordering in `docker-compose.yml`.
6. **Database indexes, pool tuning, embedding cache, and incremental reindexing (`migrations/005_performance.sql`, `src/core/db.ts`, `src/core/knowledge.ts`)**:
   - Added idempotent multi-tenant indexes on `documents(tenant_id, id) WHERE active`, `documents(tenant_id, updated_at DESC)`, `documents(tenant_id, source, source_ref)`, `chunks(tenant_id, document_id)`, `chunks(document_id)`, tenant-scoped GIN `chunks(tenant_id, tsv)` via `btree_gin`, `messages(tenant_id, conversation_id, id DESC)`, `messages(tenant_id, conversation_id, role, id DESC)`, `agent_tools(tenant_id, name) WHERE active`, `agent_events(tenant_id, kind, created_at DESC)`, `agent_events(tenant_id, conversation_id, kind)`, and `learned_faqs(tenant_id, status, created_at)`.
   - Tuned `pool` and `lockPool` (`DB_POOL_MAX`, `DB_LOCK_POOL_MAX`, idle/connect timeouts, `allowExitOnIdle: true`).
   - Added a per-tenant in-process LRU cache (`EMBEDDING_CACHE_MAX`, default 512, 10-minute TTL) of pre-formatted query embeddings in `search()`, plus a named prepared statement (`replyline_hybrid_search_v1`) and stripping of redundant `<title>\n` prefixes from returned context chunks.
   - Rewrote `writeChunks()` to diff existing chunks in place (preserving unchanged rows with zero HNSW/GIN churn), reuse stored vectors for moved chunks, and batch-insert only changed chunks in a single `unnest` query.

## How to reproduce

Requirements: Node 26+, pnpm, PostgreSQL with pgvector (`DATABASE_URL`, default `postgres://replyline:replyline@localhost:5432/replyline_test`), and optionally Docker.

```bash
pnpm install --frozen-lockfile
DATABASE_URL=postgres://replyline:replyline@localhost:5432/replyline_test pnpm bench
```

Flags:
- `--skip-docker`: skip Docker build, image inspection, and container checks
- `--skip-db`: skip Postgres hot-path benchmarks
- `--no-build`: measure existing `dist/` without rebuilding
- `--json`: print machine-readable JSON only

## Next opportunities

The following hot-path reductions live in files reserved by another parallel branch and can be applied cleanly once merged:
- Combine `messageExists` + `saveMessage` (`INSERT ... ON CONFLICT DO NOTHING RETURNING id`) in `src/channels/webhook.ts` when there are no attachments (-1 DB round trip per message).
- Batch `saveMessage(bot)` + `markHandled` + `logEvent` into a single CTE transaction after the model replies (-2 DB round trips per message).
- Cache decrypted `Tenant` rows in memory with a short TTL (e.g. 30–60s) in `src/core/tenants.ts` to skip ML-KEM-1024 + X25519 decryption and a DB lookup on every incoming webhook.
