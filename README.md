# <img src="https://raw.githubusercontent.com/Nikoxx99/replyline/main/assets/brand/icon.svg" width="36" alt=""> Replyline — AI agents and menu chatbots

Test your existing support bot over HTTP, or build one from your docs. Run it on your own infrastructure, connect WhatsApp through Chatwoot or use your app's API, and turn real mistakes into regression tests.

[![npm](https://img.shields.io/npm/v/replyline.svg)](https://www.npmjs.com/package/replyline)
[![Docker](https://img.shields.io/badge/Docker-GHCR-1F6FEB?logo=docker&logoColor=white)](https://github.com/Nikoxx99/replyline/pkgs/container/replyline)
[![Apache 2.0](https://img.shields.io/badge/license-Apache_2.0-10192D.svg)](https://github.com/Nikoxx99/replyline/blob/main/LICENSE)
[![CI](https://github.com/Nikoxx99/replyline/actions/workflows/ci.yml/badge.svg)](https://github.com/Nikoxx99/replyline/actions/workflows/ci.yml)

## Test a bot or build a draft

Both commands run with Node.js 26+ and pnpm. Neither needs a Replyline database.

**Already have a bot?** [Check](docs/check.md) runs multi-turn conversations against an HTTP endpoint. Assert what the bot says, which tools it calls and when it hands off. Run the same file on pull requests with the [GitHub Action](examples/check/github-actions.yml). Use a test endpoint with sandboxed tools, since these are real requests.

```sh
pnpm dlx replyline@0.18.0 check replyline.check.yaml --url https://bot.example.com/chat
```

**Starting from your own material?** [Studio](docs/studio.md) turns a public page or local files into a draft. Open the private local link, edit the menu and answers, then download the configuration and tests. The simulator uses local search. Model responses can differ after deployment.

```sh
pnpm dlx replyline@0.18.0 studio ./docs
```

Try both on the same example from this repository. Keep the first command running and use the printed Check endpoint in another terminal.

```sh
pnpm replyline studio examples/studio/bikes.md --tests bikes.check.json
pnpm replyline check bikes.check.json --url "<printed Check endpoint>"
```

Once connected, track [paid orders, attended appointments or resolved issues](docs/outcomes.md). Use [Learn](docs/learn.md) to review recurring problems, test an answer and publish it with a regression case.

## Try a menu in 60 seconds

With Node 26+ and pnpm, download the [support flow](https://github.com/Nikoxx99/replyline/blob/main/examples/flows/support.json) and act as a customer asking for a quote. The demo runs locally without a database, AI key or messaging account.

```bash
curl -fsSLo support.json https://raw.githubusercontent.com/Nikoxx99/replyline/main/examples/flows/support.json
pnpm dlx replyline@0.18.0 flow validate support.json --offline
pnpm dlx replyline@0.18.0 flow test support.json --say hi --say 3 --say "12 blue mugs"
```

The bot asks what you need, then hands the request to sales with the private note `Sales lead from Alex: 12 blue mugs`. For an interactive session, run `pnpm dlx replyline@0.18.0 flow test support.json`.

## Install

[Start with Docker or the npm package](#get-started) · [Connect Chatwoot](#with-chatwoot) · [Use the HTTP API](#the-http-api-channel) · [Website](https://nikoxx99.github.io/replyline/)

For a permanent CLI install, run `pnpm add -g replyline@0.18.0`. The commands below use `replyline` for that install. Without a global install, use `pnpm dlx replyline@0.18.0`. From a clone with dependencies installed, use `pnpm replyline`.

## How Replyline works

Replyline answers customers and hands conversations to your team. Chatwoot connects WhatsApp, Instagram, Messenger, Telegram, email and the web widget. Any other app can send messages through the HTTP API.

Use it as an **AI agent** (any model through the [AI SDK](https://ai-sdk.dev)), as a **menu chatbot** ("1. Track my order, 2. Talk to sales"), or both in the same conversation. It is small: one Node process and Postgres (no Redis, no queue), a 54 MB Docker image with no runtime dependencies that starts in about 90 ms and idles at 60-75 MB of RAM, where typical bot platforms ship 350 MB to 1.5 GB images ([numbers](docs/performance.md)). It is CLI-first and JSON in and out, so people and AI assistants change it with the same commands.

- **Menu flows**: declarative JSON with menus, questions with validation, API calls, branches, Chatwoot actions, AI and human handoffs. Native buttons where the channel has them, numbered lists everywhere else. A published JSON Schema and `flow test` let an AI write and check flows on its own.
- **An AI agent with a knowledge base per tenant** (RAG on Postgres + pgvector). Load it from Markdown, text, PDF, Word or web pages.
- **Tools**: the agent and the flows call the business API live (orders, stock, bookings). Parameters such as the customer's phone can be filled by the server and hidden from the model.
- **Never leaves a customer hanging**: every message and its turn are stored before the channel gets its OK; a worker picks up what a crash or a deploy left behind, retries, and hands the conversation to a person if it still cannot answer.
- **Messages the way people write them**: it waits for a burst of messages and answers them together; it understands voice notes and images.
- **Hands off like a colleague**: to a Chatwoot team, with labels, priority and a private note with what it learned; it steps aside as soon as a person replies.
- **Learning from chats**: resolved conversations propose FAQs; nothing enters the knowledge base until a person approves it.
- **Any language**: the agent answers in the customer's language; flows and handoff messages are written by each business.
- **Metrics and evals**: resolution rate without a human, handoff reasons, unanswered questions and automated evals per tenant.
- **Secure by default**: signed Chatwoot webhooks, per-tenant API keys, and post-quantum encryption (ML-KEM-1024 + X25519 + AES-256-GCM) of every stored secret.

License: Apache 2.0.

## How it fits

```
 WhatsApp · Instagram · Messenger · Telegram · Email · Web
                         │
                     Chatwoot ──(Agent Bot webhook, signed)──┐
                         ▲                                   ▼
                         └──── replies, buttons, handoff ── Replyline ──► Postgres + pgvector
                                                             ▲   │        (knowledge, chats, flows,
 Your app (web chat, mobile, your own WhatsApp or Telegram)  │   │         turns, FAQs, metrics)
            └──── POST /v1/tenants/<slug>/messages ──────────┘   └──► Business API (tools)
                                                             ▲
                                 replyline (CLI), web panel and AI assistants
```

Each channel is a small adapter over one core: the flow engine, the agent, durable turns and handoffs are the same for all of them. More in [docs/architecture.md](docs/architecture.md).

<a id="get-started-in-5-minutes"></a>

## Get started

Start in a new directory with an empty database. Both routes create a sample business called `my-shop`, two example tools, a support menu and a document about opening hours. The fake provider answers without an AI key. The tools have placeholder URLs, so order lookup hands off to a person until you connect your own API.

### Docker Compose

Use a recent Docker Compose v2 (2.24+). It runs Postgres with pgvector and builds the app from this checkout. These commands use a POSIX shell.

```bash
git clone https://github.com/Nikoxx99/replyline.git
cd replyline
umask 077
touch .env
# If Postgres already uses port 5432 on this computer, run this before init:
# echo POSTGRES_PORT=55432 >> .env
docker compose build app
docker compose run --rm --user "$(id -u):$(id -g)" -v "$PWD/.env:/app/.env" app replyline init
docker compose up -d app
docker compose exec app replyline doctor
```

The file mount keeps the generated key on the host. Compose waits for Postgres and always uses port 5432 inside the network. For a different HTTP port, put `PORT=3100` in `.env` before running `init`. Run the printed curl on the host. For later commands use `docker compose exec app replyline …`.

### npm package with pnpm

Use Node.js 26+ and Postgres 16+ with pgvector. Ubuntu's bundled Corepack can fail to run pnpm 12. Use [pnpm's standalone installer](https://pnpm.io/installation) instead (`curl -fsSL https://get.pnpm.io/install.sh | sh -` on Linux), reopen your shell and check `node -v` and `pnpm -v`.

```bash
mkdir my-bot && cd my-bot
# If your database differs from postgres://replyline:replyline@localhost:5432/replyline,
# export DATABASE_URL for every command, or set it in .env before init.
pnpm dlx replyline@0.18.0 init
pnpm dlx replyline@0.18.0 doctor
pnpm dlx replyline@0.18.0 serve
```

Run the curl printed by `init` in another terminal. You should see “Hi Ana!” and four choices, including “Buy or get a quote”. Send a new `message.id` for each new message. Keep the same `conversation_id` to continue the chat.

### What to keep

- Back up `.env` securely and keep it out of git. Its `REPLYLINE_SECRET_KEY` decrypts the stored secrets. Restore the original key when moving an existing database.
- Save the HTTP API key from the curl. Replyline stores only its hash. Running `init` again keeps your setup and key. To replace a lost API key, run `replyline tenant api-key my-shop`. This invalidates the previous key.
- Automation can read `replyline init --json` (including `api_key` once, then `null`) and `replyline doctor --json`. Keep the first result out of logs. Doctor exits 1 when a check fails and includes a fix for each failure.
- Before serving customers, choose [real providers](#models), set their keys and replace the sample tools, flow and documents. The fake provider is for testing. Stop and restart the server after editing `.env` (for Docker, run `docker compose up -d app`).

From a checkout, import your own files in dependency order. The paths below are the bundled examples. Each tool referenced by a flow must exist first.

```bash
replyline tool import examples/tools.json
replyline flow import examples/flows/support.json --entry
replyline kb import examples/knowledge
# Optional, replace with a site you control:
replyline kb crawl https://example.com/ --pages 1
replyline chat --say hi --say 3 --say "12 blue mugs"
```

### With Chatwoot

Set `PUBLIC_URL` in `.env` to the address Chatwoot can reach, such as `https://bot.example.com`. Use your Chatwoot server URL and the account number from `/app/accounts/<id>`. Connect with an administrator's access token from **Profile settings → Access token**. Pass it via `CHATWOOT_API_TOKEN` or stdin. Replyline never stores the administrator token.

```bash
replyline chatwoot connect my-shop --url https://chat.example.com --account 1 --inboxes 4
replyline chatwoot status my-shop
replyline doctor
```

Omit `--inboxes` in a terminal to choose from a list. In scripts or JSON mode, pass IDs such as `--inboxes 1,4`. Only `--inboxes all` selects every inbox. A local or private webhook address requires `--allow-local` and a network shared with Chatwoot. Doctor still flags private addresses. Status tries the bot token first. Standard Chatwoot restricts inbox assignments to user tokens, so keep the administrator token available for that check and unset it afterwards.

The bot answers **Pending** conversations and moves them to **Open** on handoff. Set a conversation to Pending to give it back. To set up the bot manually, use **Settings → Bots** with the URL from `replyline tenant webhook my-shop` and store its token with `replyline tenant edit my-shop --bot-token ...`.

### With any other app

Use the key returned by `init` as a bearer token. Keep it on your server. Replace the host below with your Replyline URL.

```bash
curl -X POST https://bot.example.com/v1/tenants/my-shop/messages \
  -H "Authorization: Bearer $REPLYLINE_API_KEY" -H "Content-Type: application/json" \
  -d '{"conversation_id":"user-43","message":{"id":"m1","text":"Hi!"},"contact":{"name":"Ana"}}'
```

Read `replies` and present the menu options to the customer. See [the HTTP API channel](#the-http-api-channel) for handoffs and retries.

### Deploying the server

- **Compose and Coolify** — use the Compose file's `exec node dist/cli/index.js serve` after migrations so Node receives SIGTERM. Set the stop timeout to at least 60 seconds (Compose uses `stop_grace_period: 70s`). With an external database, supply its `DATABASE_URL` and remove the bundled database override. Store the same encryption key on every replica.
- **Plain Docker** — the image starts Node directly. Run `docker run --rm --env-file .env ghcr.io/nikoxx99/replyline replyline db migrate` first, then `docker run --stop-timeout 70 --env-file .env -p 3000:3000 ghcr.io/nikoxx99/replyline`. The database must be reachable from the container.
- **Kubernetes** — run migrations in a Job or init container. Use the image command or end your shell wrapper with `exec node dist/cli/index.js serve`. Set `terminationGracePeriodSeconds: 70`.
- **Connections** — budget for peak replicas during rollout. Keep `replicas × (DB_POOL_MAX + DB_LOCK_POOL_MAX) < max_connections − 10`. The defaults are 15 + 20 per replica, so a database with 100 connections has room for two replicas at those settings. PgBouncer must use **session mode** because the conversation locks belong to a Postgres session.

## Menu flows

A flow is a JSON graph of nodes. The engine walks it with each customer message, with no model call unless a node asks for the AI agent. Start from [examples/flows/support.json](examples/flows/support.json); its schema is [flow.schema.json](flow.schema.json) (`replyline flow schema`).

```json
{
  "id": "support",
  "start": "welcome",
  "keywords": ["menu", "0"],
  "nodes": {
    "welcome": {
      "type": "menu",
      "text": "Hi {{contact.name}}! How can we help you today?",
      "options": [
        { "label": "Track my order", "next": "ask_order", "match": ["order", "tracking"] },
        { "label": "Ask a question", "next": "ai" },
        { "label": "Talk to a person", "next": "human" }
      ],
      "fallback": "agent"
    },
    "ask_order": { "type": "ask", "text": "What is your order number?", "var": "order", "validate": "number", "next": "lookup" },
    "lookup": { "type": "tool", "tool": "lookup_order", "args": { "number": "{{vars.order}}" }, "var": "info", "next": "show", "on_error": "human" },
    "show": { "type": "message", "text": "Order {{vars.order}}: {{vars.info.status}}." },
    "ai": { "type": "agent", "text": "Sure, ask me anything.", "instructions": "Help with products, shipping and returns." },
    "human": { "type": "handoff", "category": "asked_for_human", "team_id": 3, "labels": ["menu"], "priority": "high" }
  }
}
```

| Node | What it does |
|---|---|
| `message` | Sends text, then goes to `next` (none ends the flow) |
| `menu` | Shows options and waits. Accepts the number, the label, a button tap or a `match` word. `fallback`: `retry` (ask again), `agent` (the AI answers the side question and the menu stays; `tools` limits what it may call) or `classify` (the AI picks the option) |
| `ask` | Asks and stores the answer in `vars.<var>`. `validate`: `text`, `number`, `email`, `phone` or `{ "pattern": "..." }`; pulls the value out of a sentence ("it's 4521" → `4521`). `save_to_attribute` copies it to the Chatwoot conversation |
| `tool` | Calls one of the tenant's tools with `{{templates}}`; the JSON reply is in `vars.<var>`; `on_error` on failures |
| `branch` | Goes to the first case that matches (`equals`, `contains`, `matches`, `exists`), or `else` |
| `action` | Changes the conversation: labels, custom attributes, team or agent, priority, status |
| `agent` | Hands the conversation to the AI agent, with optional extra `instructions` and only the `tools` it needs there (a shorter prompt costs less). With `"answer": true` it answers the message that got there: an entry flow can `branch` on `{{input}}`, show the menu for a greeting and answer a question right away |
| `handoff` | Hands it to a person: customer message, private note with what the flow captured, team, labels, priority |
| `end` | Says goodbye and ends the flow; the next message starts over |

Templates: `{{contact.name}}`, `{{contact.email}}`, `{{contact.phone}}`, `{{vars.<name>}}` (also nested: `{{vars.info.status}}`), `{{conversation.id}}` and `{{input}}`.

- **Buttons.** On WhatsApp, the web widget, Telegram and Messenger, menus go out as native buttons or lists (Chatwoot `input_select`); the numbered list stays in the text for every other channel. WhatsApp cuts button titles at 20 characters, and `flow validate` warns about it.
- **Which flow answers.** A message that matches a flow's `keywords` starts it; otherwise an active flow continues; otherwise the tenant's entry flow (`flow entry <id>`) starts; otherwise the AI agent answers. Without an entry flow, nothing changes for existing tenants. A flow left idle for `FLOW_TIMEOUT_MINUTES` (a day by default) starts over.
- **Triggers.** `triggers` are regular expressions that start a flow when any part of a message matches, in the middle of anything else, voice notes included: use them for what cannot wait, such as an emergency. With `"trigger_with_human": true` they also answer while a person has the conversation.
- **Without an AI model.** Flows never need one unless they use `agent` nodes or the `agent`/`classify` fallbacks, so a pure menu bot runs with no API key at all.

Write and check flows from the terminal, or let an AI assistant do it:

```bash
replyline flow schema -o flow.schema.json
replyline flow validate flows/support.json --json            # errors with their path; exit code 1 when invalid
replyline flow test flows/support.json --say hi --say 1 --say "it's 4521" --buttons
replyline flow import flows/support.json --entry
replyline flow show support -o flows/support.json             # edit, validate, import again (the version goes up)
```

## The HTTP API channel

Any app can use the same flows, agent, tools and handoffs. Each tenant has one key (`tenant api-key <slug>`, only its hash is stored).

`POST /v1/tenants/<slug>/messages` with `Authorization: Bearer rlk_...`:

| Field | |
|---|---|
| `conversation_id` | Your id for the conversation (user id, phone number...) |
| `message.id` | Your id for the message: a repeated id is not answered twice |
| `message.text`, `message.attachments` | Text, and images or voice notes as `{ "type": "image" \| "audio", "url": "..." }` |
| `role` | `customer` (default) or `agent`, when a person from the business replied in your app |
| `contact` | `name`, `email`, `phone`, `id`: used by flows, templates and server-bound tool parameters |
| `buttons` | Whether your app shows menu options as buttons (default `true`) |

The response carries `replies` (with `options` for menus), `status` (`bot`, `human` or `resolved`), `handoff` (category, reason and the note for your team) and `actions` (labels, team, priority, attributes) for your app to apply. Completed turns include `tools`, the names of tools called, without arguments or results. While the status is `human`, messages are stored but not answered. `POST /v1/tenants/<slug>/conversations/<id>/status` with `{"status": "bot" | "human" | "resolved"}` gives the conversation back to the bot or closes it (resolving proposes FAQs). A `503` means the message is stored but could not be answered yet: send it again with the same `message.id`.

### Messages the business starts

`POST /v1/tenants/<slug>/outbound` sends a reminder or a notice in a Chatwoot conversation the customer already started, with the same key:

```json
{ "id": "appointment-4521-24h", "conversation_id": 87, "flow": "appointment_reminder", "vars": { "time": "3:00 pm" }, "channel": "Channel::Whatsapp" }
```

| Field | |
|---|---|
| `id` | Your id for the message: the same one is never sent twice |
| `text` or `flow` | Plain text, or a flow that starts with `vars` and continues with the customer's reply |
| `template` | WhatsApp template (`name`, `language`, `category`, `params`) sent when the 24-hour window is closed |
| `when_human` | `skip` (default) stays out while a person has the conversation; `send` writes anyway |

The response is `sent`, `duplicate` or `skipped`, with `why`: `customer_writing`, `human_handling` or `window_closed`. A skipped message can be tried again with the same `id`. The AI agent sees what was sent, so "yes, eggs" after "Did you have breakfast?" makes sense to it.

## Chatwoot

- **Statuses.** The bot handles **Pending** conversations and moves them to **Open** on handoff.
- **A person takes over.** When an agent replies in a Pending conversation (also from the WhatsApp phone app), Replyline moves it to Open and drops whatever it was about to say. Automation rules and campaigns do not count as people. Turn it off with `tenant edit <slug> --no-human-takeover`. To hand it back, use **Mark as pending** (the arrow next to **Resolve**); `--takeover-note "..."` leaves that reminder as a private note, in your team's words, every time a person takes over (`none` removes it).
- **Handoff routing.** `tenant edit <slug> --handoff-team 3 --handoff-labels bot-handoff --handoff-priority high` applies to every handoff; a flow's `handoff` node can override them.
- **Where the bot answers.** `--inboxes 1,4` limits it to some inboxes; `--skip-labels vip,legal` keeps it out of conversations with those labels.
- **Pilot.** `--only-contacts +15550102030,+15550102031` makes the bot answer those numbers only. Nothing is stored about anyone else, and their new conversations go straight to **Open**, as if there were no bot. `--only-contacts all` ends the pilot. Set it before `chatwoot connect`.
- **Loop guard.** After `--max-bot-turns` replies in 10 minutes in one conversation (15 by default), usually another bot or an auto-reply on the other side, it hands off.
- **Signed webhooks.** On Chatwoot 4.13+ every webhook carries `X-Chatwoot-Signature`; with the secret stored by `chatwoot connect`, Replyline rejects unsigned, forged or replayed calls. The secret in the URL protects older versions.
- **What a bot token can do.** Chatwoot lets bot tokens send messages, change status, priority, assignments, labels (4.15+) and custom attributes; it never lets them update contacts or list messages. Flows store what they capture on the conversation's custom attributes for that reason.
- **Resolved conversations.** Since Chatwoot 4.13 the bot receives status changes; for older versions add `--status-webhook` to `chatwoot connect`. Either way a resolved conversation is learned from once.

## Reliability

- **Webhook delivery.** Replyline stores the message, attachments and turn before returning 200. Chatwoot retries only HTTP 429 and 500, three times, three seconds apart. It does not retry a 502, 503, timeout or connection refusal. On failure it normally opens a Pending conversation for a person unless the account enables `keep_pending_on_bot_failure`.
- **Turns survive crashes and deploys.** The instance that received the message answers it right away; a worker in every instance picks up turns left behind, with a lease that is renewed while the turn runs, so no two instances answer the same turn. On SIGTERM, `serve` turns `/ready` to 503, finishes the turns and HTTP API requests in progress (up to `SHUTDOWN_GRACE_SECONDS`, 50 by default) and gives back what it still holds; set your orchestrator's grace period a bit longer (the bundled `docker-compose.yml` uses 70 seconds).
- **Retries never repeat what was done.** A turn saves its answer as a plan before sending anything, and its progress after each message. A retry continues the plan where it stopped: it does not ask the model again, does not repeat a tool call that changes data (POST tools also get an `Idempotency-Key` header that stays the same across retries), and does not resend a message that Chatwoot confirmed (every bot message carries `content_attributes.replyline`, and Chatwoot reports it back to the bot).
- **Retries, then a person.** A failed turn is retried after 5 and 30 seconds; after `TURN_MAX_ATTEMPTS` (3) the conversation goes to a person with a private note explaining why. A model provider that is down or rate limited is waited out for 10 minutes before attempts count. One that refuses the account (no credit, a bad key, a retired model) sends the conversation to a person at once. If Chatwoot itself is down, the handoff keeps trying, for up to a day, until a person has the conversation.
- **Takeovers hold.** When a person replies, Replyline remembers it: a late or repeated webhook of an older customer message, or a move to Open that Chatwoot failed, does not wake the bot. Moving the conversation back to Pending gives it back to the bot; after 30 minutes without a person's reply, a conversation still in Pending goes back to the bot too.
- **Monitoring.** `GET /ready` returns the queue: pending turns, turns running, turns retrying after an error, the age of the oldest one and the worker's last poll.
- **Scales out.** Run as many instances as you need against the same Postgres: bursts, turns and migrations coordinate through it.

## AI budgets

Each tenant can have a monthly cap on what its AI spends. Every model call made for a tenant (answers, menu classification, image descriptions, learning, search embeddings, voice-note transcription) records its tokens, or its minutes of audio, and its cost per day, whether or not there is a cap.

```bash
replyline budget my-shop --monthly-usd 50 --input-price 0.25 --output-price 2   # USD per million tokens
replyline budget my-shop --monthly-tokens 20000000                              # or a cap in tokens
replyline usage -t my-shop                                                     # tokens, voice-note minutes and cost per day
```

- At `--warn-at` (80% by default) Replyline logs a `budget` warning event; at 100% it logs `exceeded`.
- Once the month is used up, the AI agent stops calling the model: it hands each conversation to a person, with a private note saying why. Menu flows need no model, so they keep answering. Free-text replies to a menu are asked again instead of being classified. Voice notes are still transcribed, so menus, triggers and the person who takes over understand them.
- It starts again on the 1st (UTC), or as soon as you raise the cap. `--off` removes it; tenants without a budget work exactly as before.
- Prices default to `LLM_PRICE_INPUT`, `LLM_PRICE_OUTPUT`, `EMBEDDING_PRICE` and, in USD per minute of audio, `TRANSCRIPTION_PRICE`; set them per tenant when tenants use different deals. Voice notes count towards a cap in dollars, not towards one in tokens.

## Config as code

A tenant's whole setup is one JSON file: instructions, settings (handoff routing, entry flow, budget...), tools, flows, evals and, with `--knowledge`, its documents. Keep it in git, review changes in PRs, and apply it to staging and then production, or use one tenant as the template for the next.

```bash
replyline -t my-shop config export replyline.json --knowledge
replyline -t my-shop config apply replyline.json --dry-run      # shows the plan: + create, ~ update, - delete
replyline -t my-shop-prod config apply replyline.json           # the same setup on another tenant (created if missing)
replyline config schema -o replyline.schema.json                # JSON Schema for editors and AI assistants
```

- **No secrets in the file.** Tool header values are exported as `${env:REPLYLINE_<TOOL>_<HEADER>}`. When applying, the variable is read; if it is not set and the tool already has a value, the stored one is kept. Chatwoot tokens, signing secrets, webhook secrets, API keys and panel links never leave the database.
- **Everything is checked first.** Schema, tool URLs and parameters, every flow (as in `flow validate`), the entry flow and missing variables: if anything is wrong, nothing is written.
- **Nothing is deleted unless you ask.** Items missing from the file stay, unless you pass `--prune` (which asks before deleting, or takes `--yes`). Applying is idempotent: running it again after an interruption finishes the job, and a second run reports "Nothing to do".

## What it does with each message

- **Bursts.** People write "hi", "quick question", "how much is shipping?" as three messages. Replyline waits `BURST_SECONDS` (4 by default) after the last one and answers everything in one message. Each tenant can change it with `tenant edit <slug> --burst-seconds 6`; `0` answers every message. A menu pick, a keyword or a trigger is a whole answer: `--quick-reply-seconds 1` answers those sooner, so the general wait can be longer for people who type in pieces.
- **Small knowledge bases are read whole.** Up to `WHOLE_KNOWLEDGE_BYTES` (12,000 by default, about 3,000 tokens) every active document goes into every answer, so there is nothing for search to miss. A larger one is searched, and the best `RAG_TOP_K` chunks go in. Change it per tenant with `tenant edit <slug> --whole-knowledge 20000`; `0` always searches and `default` follows the installation. Tenants created before 0.13.0 keep searching until you set it. Metrics do not count document use for answers that read everything.
- **Search follows the question.** What the customer said just before helps with "and how much is it?", but weighs less than the question, so changing the subject does not bring back the previous one.
- **Voice notes.** They are transcribed (OpenAI `gpt-transcribe` by default, Whisper on Cloudflare or Cohere Transcribe) and treated as text: `[Voice note] ...`.
- **Images.** The answering model (or `IMAGE_MODEL`) describes them (receipts, product photos, damage) and copies the useful data: `[Image] ...`. When an attachment cannot be read, it asks the customer to type it.
- **Tools.** When the tenant has tools, the agent uses them when the question calls for it (e.g. "where is my order 4521?") and answers with what the API returned.
- **Context tools.** A tool added with `--context` (or `"context": true`) is called before every AI answer and its result goes into the prompt, so the model cannot forget to look it up: allergies, the plan the customer pays for, an open debt. Its required parameters must come from the conversation (`--bind`). It also saves the extra model call a tool normally costs.
- **Claims.** Models sometimes answer "I've booked it" without calling the tool. Give the tool a `--claim`, a regular expression of what such an answer says (`"I('ve| have) (booked|scheduled)"`), and Replyline holds back any answer that says it when the tool did not run: the model gets one chance to call it or correct itself, and if it insists a person takes over. Tools that share words can share the expression; one of them having run is enough.
- **Handoff** with a category: `no_info`, `asked_for_human`, `complaint`, `payment`, `upset` or `other`. The private note in Chatwoot shows the category and the reason. The customer gets the tenant's `--handoff-message` if it has one; otherwise the model writes a short message in the customer's language.

## Languages

The agent replies in the language the customer writes in. Two settings make each tenant fit its market:

- `--language` (on `tenant create` or `tenant edit`) is the Postgres full-text search configuration for its knowledge base: `english`, `spanish`, `portuguese`, `french`, `german` and every other one your Postgres ships, or `simple` (the default), which works with any language but does not stem words. Changing it reindexes the tenant's knowledge.
- `--handoff-message` fixes the text the customer sees when the conversation goes to a person.

## Secrets and encryption

Replyline stores four kinds of secrets in Postgres: the Chatwoot bot token and its signing secret, the webhook secret of each tenant, and the headers of each tool (usually API keys). API keys for the HTTP channel and panel links are stored only as hashes. All of them are encrypted at rest with the `pq1` scheme:

- **ML-KEM-1024** (FIPS 203, the parameter set NSA's CNSA 2.0 requires) encapsulates a fresh key for every value, so data stolen today cannot be decrypted by a future quantum computer.
- **X25519** with an ephemeral key is combined with it, so the data stays safe even if someone finds a break in the lattice problems behind ML-KEM. Both secrets go through **HKDF-SHA-512**, bound to the ciphertexts, the public keys and the column name.
- **AES-256-GCM** encrypts the value; the column name is authenticated data, so a value copied to another column does not decrypt.

Everything comes from `node:crypto` (OpenSSL 3.5), with no third-party crypto dependencies. That is why Replyline needs Node 26.

```bash
replyline secrets generate-key     # prints REPLYLINE_SECRET_KEY and its REPLYLINE_PUBLIC_KEY
replyline secrets status           # whether a key is set and how many secrets are still in plain text
replyline secrets encrypt          # encrypts values saved before encryption existed (db migrate does it too)
replyline secrets rotate --old-key-file old.key   # re-encrypts everything with the current key
```

- `serve` refuses to start without `REPLYLINE_SECRET_KEY`. Keep the key in your secret manager: without it the stored secrets cannot be recovered.
- A machine that only adds tenants and tools can hold `REPLYLINE_PUBLIC_KEY` instead: it can encrypt but never decrypt.
- To rotate: generate a new key, put it in `REPLYLINE_SECRET_KEY`, pass the old one with `--old-key-file` (or `REPLYLINE_OLD_SECRET_KEY`) and run `secrets rotate`. It runs in one transaction. Keys never go on the command line, so they do not end up in your shell history.
- Upgrading from 0.2: `db migrate` encrypts the existing plain-text values when the key is set; until then they keep working and the command warns you.

## Tools: calling the business API

Each tool is an HTTP call with parameters the agent fills in from the conversation:

```bash
pnpm replyline tool add lookup_order \
  -d "Status and tracking number of an order. Use it when the customer asks about their order and gives the number." \
  --url "https://api.myshop.com/orders/{number}" \
  --param "number:string:Order number" \
  --header "Authorization: Bearer <TOKEN>"

pnpm replyline tool test lookup_order --param number=4521
pnpm replyline tool import examples/tools.json
```

Parameters that must come from the conversation, never from the model, are bound with `--bind`: `--bind phone=contact.phone` fills `phone` with the customer's number and hides it from the model, so a customer cannot ask for someone else's orders. Sources: `contact.phone`, `contact.email`, `contact.name`, `contact.id`, `conversation.id`, `conversation.channel` (in JSON: `{"name": "phone", "from": "contact.phone"}`).

With `GET`, parameters that are not in the URL go in the query string; with `POST`, as JSON. The response is cut to 4,000 characters. Path values like `..` are rejected and redirects are followed only within the same site, because the headers carry the business's keys. Headers are stored encrypted and the CLI shows them masked. When the API fails or takes longer than `TOOL_TIMEOUT_MS`, the agent gets the error and decides (usually, ask for the data or hand off).

## Web panel

```bash
pnpm replyline tenant panel my-shop --base-url https://bot.myshop.com
```

It prints a private link for the tenant. Opening it starts a 30-day session in that browser. Creating another link invalidates the previous one and closes open sessions. The panel has:

- **Inbox** shows the latest bot activity per conversation over 30 days. Open the original conversation in Chatwoot, or pause and resume the bot for HTTP conversations. The connected app still delivers human replies. Question previews require reply review to be enabled.
- **[Outcomes](docs/outcomes.md)** tracks confirmed goals and minutes of staff time. Choose **Record outcome** from the inbox to carry over the conversation.
- **[Learn](docs/learn.md)** groups corrections and missed goals. A person checks and approves proposed answers before they enter live knowledge.

- **Examples**: [find human replies](docs/examples.md), edit the exchange, then choose training, evaluation or rejection. This queue is separate from live knowledge.
- **Feedback** lets you [score replies on several dimensions and compare two answers blind](docs/feedback.md). [Observe a channel](docs/feedback.md#observe-a-channel-without-answering) to collect drafts from real messages without answering any. Invite specialists to [review selected cases independently](docs/feedback.md#review-rounds), resolve disagreements and export approved feedback.
- **FAQs**: the learned ones, to fix and approve or reject one by one or in bulk.
- **Metrics**: conversations, resolved without a human, handoff reasons, most used documents and **unanswered questions**, which you can answer right there so the agent uses the answer from then on.
- **Evals**: the result of the last run and a button to run them.

## Evals

Test questions per tenant with what is expected: that the agent answers (mentioning certain words, avoiding others, using a given document) or that it hands off.

```bash
pnpm replyline eval add "How much is shipping within the city?" --must-include '$8' --source "Shipping and delivery"
pnpm replyline eval add "I want to file a complaint" --expect handoff
pnpm replyline eval import examples/evals.json
pnpm replyline eval run --min 0.9     # exit code 1 when fewer than 90% pass
pnpm replyline eval history
```

Run them before changing the model, the instructions or the knowledge, or in the business's CI.

## The CLI

Every command takes `-t, --tenant <slug>` or uses `REPLYLINE_TENANT`. Commands that print data take `--json`, and with `--json` errors are JSON too (`{"error": {"message": ...}}`), so scripts and AI assistants can drive Replyline.

| Command | What it does |
|---|---|
| `init [--json]` | Sets up the sample business and prints a first HTTP request |
| `doctor [--json]` | Checks Node, Postgres, migrations, keys, providers, public URL and Chatwoot |
| `db migrate` | Creates or updates the tables and encrypts plain-text secrets |
| `secrets generate-key / public-key / status / encrypt / rotate` | Manages the encryption key and the stored secrets |
| `tenant create <slug> -n <name> [--language]` | New tenant with its own knowledge |
| `tenant edit <slug>` | Changes Chatwoot, token, instructions, `--language`, `--burst-seconds`, `--quick-reply-seconds`, `--handoff-message`, `--takeover-note`, handoff routing (`--handoff-team`, `--handoff-labels`, `--handoff-priority`), `--inboxes`, `--only-contacts`, `--skip-labels`, `--no-human-takeover`, `--max-bot-turns`, `--whole-knowledge` |
| `tenant api-key <slug>` | Creates the key for the HTTP API channel |
| `chatwoot connect <slug> --url --account [--inboxes] [--base-url] [--allow-local]` | Creates or updates the bot in Chatwoot, assigns the chosen inboxes and stores its token and signing secret |
| `chatwoot status <slug>` | Which inboxes have the bot |
| `flow schema / validate / import / list / show / test / entry / enable / disable / rm` | Menu flows (see [Menu flows](#menu-flows)) |
| `chat [--say ...]` | Talks to the tenant end to end (flows, agent, tools, handoffs) |
| `tenant list` | Lists tenants |
| `tenant webhook <slug>` | Prints the URL to paste in Chatwoot |
| `tenant panel <slug>` | Creates a private link to the web panel |
| `kb add [file or URL] [--text] [--title] [--tags]` | Adds a document: `.md` `.txt` `.pdf` `.docx` `.html`, a web page or text |
| `kb import <folder>` | Adds or updates every supported file in a folder; importing again never duplicates |
| `kb crawl <url> [--pages N]` | Adds a page and, with `--pages`, follows links without leaving the site |
| `kb refresh` | Downloads the web pages again and updates the ones that changed |
| `kb list [--tag] [--source]` | Lists documents with version and tags |
| `kb show <id>` | Shows a document (the first 8 characters of the id are enough) |
| `kb edit <id>` | Opens it in your `$EDITOR`, or change it with `--text`, `--file`, `--title`, `--tags` |
| `kb enable / disable <id>` | Stops using a document without deleting it |
| `kb rm <id>` | Deletes it (asks first, or `--yes`) |
| `kb search <query>` | Shows what the agent would find |
| `kb export <folder>` | Saves everything as `.md`, for backups or to version it in git |
| `tool add <name> -d --url [--method] [--param] [--header] [--bind] [--context] [--claim]` | Creates or replaces a call to the business API; `--context` loads it before every AI answer; `--claim` checks that answers saying it ran are true |
| `tool import <file.json>` | Creates several from a JSON file |
| `tool list / show / test / enable / disable / rm` | Manages tools |
| `examples collect [--chatwoot <conversation> --url <server>] [--dry-run]` | Find candidate exchanges in recent messages or selected Chatwoot conversations |
| `examples import <file> [--dry-run]` | Queue de-identified question and answer pairs from any channel |
| `examples list [--status <set>] [--search <text>] [--page <n>]` | Review 20 examples at a time |
| `examples review <id> <training\|evaluation\|rejected> [--checked]` | Edit with `--question` and `--answer` before approval |
| `examples export <training\|evaluation> [-o file]` | Export approved pairs only, as JSON |
| `tenant edit <slug> --review-replies on\|off` | Enable or hide stored bot replies in Feedback (off by default) |
| `tenant edit <slug> --observe on\|off [--observe-model <name>]` | Write drafts for review and send nothing (off by default) |
| `chatwoot connect <slug> --observe --url --account --inboxes` | Listen to Chatwoot inboxes through an account webhook, without a bot |
| `feedback import <file> [--dry-run]` | Queue blind comparisons |
| `feedback export <drafts\|bot\|comparisons> -o <new-file> [--prompts]` | Save scores, rewrites and preference pairs with their strength privately |
| `feedback export approved --round <uuid> -o <new-file>` | Save the organizer’s selected reviews without reviewer names or notes |
| `faq pending [--status]` | Learned FAQs waiting for review |
| `faq approve <id> [--question] [--answer]` | Fixes it if needed and adds it to the knowledge base |
| `faq reject <id>` | Discards it |
| `faq learn <conversation> [--from-chatwoot --url <server>]` | Proposes FAQs from one conversation |
| `eval add / import / export / list / rm` | Manages test questions |
| `eval run [--min 0.9]` | Runs the evals and stores the result |
| `eval history` | Results of the latest runs |
| `metrics [--days 30]` | Resolution without a human, handoff reasons and unanswered questions |
| `ask <text>` | Asks the agent from the terminal, with its sources and tools |
| `config export [file] [--knowledge]` | Writes the tenant's whole setup as JSON, without secrets |
| `studio <url or path>` | Preview a draft and export its configuration and checks |
| `check [file] --url <endpoint>` | Run conversation tests against an HTTP bot |
| `learn patterns` | Find recurring mistakes and missed goals |
| `outcomes report` | Inspect goal completion and staff time |
| `adoption report` | Inspect [opt-in local usage and tenant activity](docs/adoption.md) |
| `config apply <file> [--dry-run] [--prune] [--yes]` | Makes a tenant match the file, showing the plan first (`-t` applies it to another tenant) |
| `config schema [-o file]` | JSON Schema of the config file |
| `budget [slug] [--monthly-usd] [--monthly-tokens] [--warn-at] [--input-price] [--output-price] [--embedding-price] [--transcription-price] [--off]` | Monthly AI spending cap and this month's usage |
| `usage [--days 31]` | AI tokens, voice-note minutes and cost per day |
| `serve [-p port]` | Starts the server: Chatwoot webhooks, the HTTP API, the web panel and the turn worker |

A typical routine: export → edit the `.md` files in git → import again (it updates the same documents); once a day, review pending FAQs and unanswered questions in the panel; and before every big change, `eval run`.

## Models

Replyline uses the [AI SDK](https://ai-sdk.dev) (Apache 2.0), so the provider is a setting in `.env`:

- **OpenAI** for answers, embeddings and voice notes (default).
- **Anthropic** for answers (`LLM_PROVIDER=anthropic`), with OpenAI embeddings and transcription.
- **Cloudflare Workers AI** for answers, embeddings and voice notes, with a free daily allowance: see below.
- **Cohere Transcribe** for voice notes (`TRANSCRIPTION_PROVIDER=cohere` and `COHERE_API_KEY`): `cohere-transcribe-2.0` by default, or `cohere-transcribe-2.0-nano`. Its trial keys are not for production use.
- **Local models** (Ollama, vLLM, LiteLLM) through `OPENAI_BASE_URL`, including an OpenAI-compatible speech server with `TRANSCRIPTION_PROVIDER=openai`.
- **fake**: no keys, for tests. A deterministic model that goes through the same path as the real ones, tools included.

`EMBEDDING_DIM` must match the embedding model and is fixed when the tables are created. To describe images, the answering model must accept them (`gpt-6-luna` and the Claude models do); otherwise name one that does in `IMAGE_MODEL`, or set `IMAGES=false`.

`LLM_REASONING_EFFORT` sets how much the model thinks before answering, in the model's own terms (`none`, `low`, `medium`...). Reasoning is billed as output and counts towards `MAX_OUTPUT_TOKENS`, so keep the cap well above the length of an answer.

`replyline doctor` makes one small real call to each configured model, so it also catches a key without credit and a model the provider has retired.

### Run it on Cloudflare's free allowance

Workers AI gives every account 10,000 neurons a day at no charge. Create an API token with the Workers AI permission and set:

```bash
LLM_PROVIDER=cloudflare
EMBEDDING_PROVIDER=cloudflare
TRANSCRIPTION_PROVIDER=cloudflare
CLOUDFLARE_ACCOUNT_ID=...
CLOUDFLARE_API_TOKEN=...
EMBEDDING_DIM=1024          # before the first db migrate
```

The defaults are `@cf/openai/gpt-oss-120b` for answers, `@cf/google/gemma-4-26b-a4b-it` for images, `@cf/baai/bge-m3` for search and `@cf/openai/whisper-large-v3-turbo` for voice notes; leave `LLM_MODEL`, `LLM_REASONING_EFFORT`, `IMAGE_MODEL`, `EMBEDDING_MODEL` and `TRANSCRIPTION_MODEL` out, or name other models from [its catalog](https://developers.cloudflare.com/workers-ai/models/). On the Workers Free plan, calls fail once the day's allowance is used and conversations go to a person until 00:00 UTC. On the Workers Paid plan, usage above the allowance is billed.

## Performance

Replyline ships as a self-contained code-split bundle (0 runtime npm dependencies, 2.98 MiB runtime payload, 3.7 KiB entry) inside a 33.3 MiB compressed Alpine + Node 26 Docker image, boots in ~108 ms to `/health` (~48 ms CLI `--help`), idles around ~63–67 MiB RSS, and sustains ~750 flow turns/s (~367 AI agent turns/s with `LLM_PROVIDER=fake`) over the HTTP API — 90–98% smaller than typical self-hosted bot/workflow platforms. See [docs/performance.md](docs/performance.md) for full benchmarks and reproduction steps (`pnpm bench`).

## Tests

```bash
DATABASE_URL=postgres://replyline:replyline@localhost:5432/replyline_test pnpm test
```

Runs everything with fake models, a real Postgres and a fake server that plays Chatwoot, the business API and a website: loading Markdown, Word, PDF and web pages without duplicates; per-tenant search language; answers, handoffs and repeated webhooks; tools; bursts; voice notes and images; learning a FAQ and approving it in the panel; evals and metrics; encryption (encrypted columns, plain-text migration, key rotation, wrong keys); menu flows (matching, validation, buttons, fallbacks, loops); AI budgets (metering, warnings, the handoff once used up); config export and apply (no secrets, plans, prune, validation, the CLI); durable turns (crash recovery, retries, giving up to a person); human takeover, signed webhooks, routing filters and the loop guard; the HTTP API channel; safe tools; and `chatwoot connect`. GitHub CI runs the same on every PR.

## Roadmap

Done in v0.6:

- [x] Retries that never repeat: saved plans, Chatwoot delivery receipts and idempotent tool calls.
- [x] No conversation dropped by a Chatwoot or model outage; deploys that finish the answers in progress.
- [x] Takeovers that hold against late webhooks and failed status changes; HTTP API answers that can be fetched again.
- [x] `replyline init` and `replyline doctor`, `--json` everywhere, and a Docker Compose that shuts down cleanly.
- [x] Every finding of the reliability audit fixed and covered by tests that run on every PR (kill -9, SIGTERM, replicas, outages).

Done in v0.5:

- [x] Monthly AI budgets per tenant, with usage per day.
- [x] Config as code: `config export` / `config apply` with a plan, no secrets in the file, and `--prune`.
- [x] Leaner and faster: 4 fewer dependencies, a 33 MiB Docker image, a CLI that starts in ~50 ms, and fewer database round trips per message.
- [x] Published on npm (`replyline`), GitHub Packages and GHCR (`ghcr.io/nikoxx99/replyline`), with a project site.

Done in v0.4:

- [x] Channel-agnostic core, with Chatwoot built in and an HTTP API channel for any app.
- [x] Menu flows with buttons, validation, tools, Chatwoot actions and AI or human handoffs.
- [x] Durable turns: no message lost to a crash or a deploy, retries, and a person as the last resort.
- [x] `chatwoot connect`, signed webhooks, human takeover, handoff routing, inbox and label filters, loop guard.
- [x] Server-bound tool parameters and safer tool calls.

Done in v0.3:

- [x] Post-quantum encryption of Chatwoot tokens, webhook secrets and tool headers, with key rotation.
- [x] Everything in English, the agent answers in the customer's language, and a search language per tenant.

Done in v0.2:

- [x] Group consecutive customer messages before answering (people write in bursts).
- [x] Agent tools: look up orders or stock through the business API.
- [x] Images and voice notes (transcription) from WhatsApp.
- [x] A simple web panel to review FAQs, besides the CLI.
- [x] Metrics: resolution rate without a human, handoff reasons, unanswered questions.
- [x] Automated evals with test questions per tenant.
- [x] PDF, Word and web page ingest.
- [x] Local bot drafts from documents and public pages with Studio.
- [x] Multi-turn tests for HTTP bots and flows with Check and GitHub Actions.
- [x] Review conversation activity, record business results and test proposed answers before publishing.

Next:

- [ ] Alerts when the queue gets stuck or handoffs spike.
- [ ] A fallback model from another provider when the main one is down.
- [ ] More channels without Chatwoot (WhatsApp Cloud API, Telegram) on the same `Channel` interface.
- [ ] Scheduled refresh of web pages, not only with `kb refresh`.
- [ ] OCR for scanned PDFs.
- [ ] Tools that change data (bookings, new orders) with customer confirmation.

## Contributing

Issues and pull requests are welcome. Before sending changes: `pnpm typecheck && pnpm test`.

Built by [Nicolas Echeverry](https://nicodelatam.com/en/).
