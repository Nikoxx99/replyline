<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo-dark.svg">
    <img src="assets/brand/logo-light.svg" width="268" alt="Replyline">
  </picture>
</h1>

Open-source AI agent that answers your customers on WhatsApp, Instagram, Messenger and every other channel you run through [Chatwoot](https://www.chatwoot.com/). It comes with:

- **A knowledge base per tenant** (RAG on Postgres + pgvector), isolated per business from day one. Load it from Markdown, text, PDF, Word or web pages.
- **Tools**: the agent calls the business API live (orders, stock, bookings) when a question needs it.
- **Messages the way people write them**: it waits for the customer to finish a burst of messages and answers them together; it understands voice notes (transcription) and images.
- **Learning from chats**: when a conversation is resolved, Replyline proposes FAQs from what your human agents answered. Nothing enters the knowledge base until a person approves it, from the CLI or the web panel.
- **Handoff to a human**: when it does not know, when the customer asks for a person or when the topic is sensitive, it leaves an internal note with the reason and hands the conversation to your agents in Chatwoot.
- **Any language**: the agent answers in the customer's language, and each tenant picks the full-text search language of its knowledge base.
- **Metrics and evals**: resolution rate without a human, handoff reasons, unanswered questions, and automated evals with test questions per tenant.
- **Post-quantum encryption of stored secrets**: Chatwoot bot tokens, webhook secrets and tool headers are encrypted with hybrid ML-KEM-1024 + X25519 and AES-256-GCM.
- **A CLI and a web panel**, so each business manages everything without touching code.

License: Apache 2.0.

## How it fits

```
WhatsApp / Instagram / Messenger / ...
            │
         Chatwoot  ──(Agent Bot webhook)──►  Replyline  ──►  Postgres + pgvector
            ▲                                │    │          (knowledge, chats, FAQs, metrics)
            └──────── answer / handoff ──────┘    └──► Business API (tools)
                                             ▲
                           replyline (CLI) and web panel, used by the business
```

Chatwoot already unifies the channels (including WhatsApp coexistence), so Replyline never talks to Meta directly: it receives Chatwoot events and answers through its API. More in [docs/architecture.md](docs/architecture.md).

## Get started in 5 minutes

Requirements: Node 26+, pnpm and Postgres 16+ with pgvector (or Docker).

```bash
git clone https://github.com/Nikoxx99/replyline.git && cd replyline
pnpm install
cp .env.example .env            # add your OPENAI_API_KEY (or ANTHROPIC_API_KEY + OpenAI embeddings)
pnpm -s replyline secrets generate-key >> .env
docker compose up -d db         # Postgres with pgvector
pnpm replyline db migrate
```

Create your tenant and load its knowledge:

```bash
pnpm replyline tenant create my-shop -n "My Shop" \
  --chatwoot-url https://chat.myshop.com --account 1 --bot-token <AGENT_BOT_TOKEN> \
  --instructions examples/instructions.md --language english

export REPLYLINE_TENANT=my-shop
pnpm replyline kb import examples/knowledge        # .md .txt .pdf .docx .html
pnpm replyline kb crawl https://myshop.com/shipping --pages 20
pnpm replyline kb search "how much is shipping"
pnpm replyline ask "Do you ship to Chicago?"
```

Start the server (webhooks and panel) and connect it to Chatwoot:

```bash
pnpm serve
pnpm replyline tenant webhook my-shop --base-url https://bot.myshop.com
```

In Chatwoot: **Settings → Bots → Add bot**, paste that URL as the *Webhook URL*, copy the bot token into `tenant edit my-shop --bot-token ...` and assign the bot to your inboxes (WhatsApp, Instagram, Messenger). To learn when conversations are resolved too, create a webhook in **Integrations → Webhooks** with the same URL and the *Conversation Status Changed* event.

Replyline handles conversations in **Pending** status. When it hands off, it moves them to **Open**. An agent can give a conversation back to the bot by setting it to Pending again.

Installed as a global command (`pnpm build && pnpm link --global`), all of the above is just `replyline ...`.

## What it does with each message

- **Bursts.** People write "hi", "quick question", "how much is shipping?" as three messages. Replyline waits `BURST_SECONDS` (4 by default) after the last one and answers everything in one message. Each tenant can change it with `tenant edit <slug> --burst-seconds 6`; `0` answers every message.
- **Voice notes.** They are transcribed (OpenAI `gpt-4o-mini-transcribe` by default) and treated as text: `[Voice note] ...`.
- **Images.** The answering model describes them (receipts, product photos, damage) and copies the useful data: `[Image] ...`. When an attachment cannot be read, it asks the customer to type it.
- **Tools.** When the tenant has tools, the agent uses them when the question calls for it (e.g. "where is my order 4521?") and answers with what the API returned.
- **Handoff** with a category: `no_info`, `asked_for_human`, `complaint`, `payment`, `upset` or `other`. The private note in Chatwoot shows the category and the reason. The customer gets the tenant's `--handoff-message` if it has one; otherwise the model writes a short message in the customer's language.

## Languages

The agent replies in the language the customer writes in. Two settings make each tenant fit its market:

- `--language` (on `tenant create` or `tenant edit`) is the Postgres full-text search configuration for its knowledge base: `english`, `spanish`, `portuguese`, `french`, `german` and every other one your Postgres ships, or `simple` (the default), which works with any language but does not stem words. Changing it reindexes the tenant's knowledge.
- `--handoff-message` fixes the text the customer sees when the conversation goes to a person.

## Secrets and encryption

Replyline stores three kinds of secrets in Postgres: the Chatwoot bot token, the webhook secret of each tenant, and the headers of each tool (usually API keys). All of them are encrypted at rest with the `pq1` scheme:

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

With `GET`, parameters that are not in the URL go in the query string; with `POST`, as JSON. The response is cut to 4,000 characters. Headers are stored encrypted and the CLI shows them masked. When the API fails or takes longer than `TOOL_TIMEOUT_MS`, the agent gets the error and decides (usually, ask for the data or hand off).

## Web panel

```bash
pnpm replyline tenant panel my-shop --base-url https://bot.myshop.com
```

It prints a private link for the tenant. Opening it starts a 30-day session in that browser. Creating another link invalidates the previous one and closes open sessions. The panel has:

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

Every command takes `-t, --tenant <slug>` or uses `REPLYLINE_TENANT`. Most have `--json` for scripts.

| Command | What it does |
|---|---|
| `db migrate` | Creates or updates the tables and encrypts plain-text secrets |
| `secrets generate-key / public-key / status / encrypt / rotate` | Manages the encryption key and the stored secrets |
| `tenant create <slug> -n <name> [--language]` | New tenant with its own knowledge |
| `tenant edit <slug>` | Changes Chatwoot, token, instructions, `--language`, `--burst-seconds` or `--handoff-message` |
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
| `tool add <name> -d --url [--method] [--param] [--header]` | Creates or replaces a call to the business API |
| `tool import <file.json>` | Creates several from a JSON file |
| `tool list / show / test / enable / disable / rm` | Manages tools |
| `faq pending [--status]` | Learned FAQs waiting for review |
| `faq approve <id> [--question] [--answer]` | Fixes it if needed and adds it to the knowledge base |
| `faq reject <id>` | Discards it |
| `faq learn <conversation> [--from-chatwoot]` | Proposes FAQs from one conversation |
| `eval add / import / export / list / rm` | Manages test questions |
| `eval run [--min 0.9]` | Runs the evals and stores the result |
| `eval history` | Results of the latest runs |
| `metrics [--days 30]` | Resolution without a human, handoff reasons and unanswered questions |
| `ask <text>` | Asks the agent from the terminal, with its sources and tools |
| `serve [-p port]` | Starts the webhook receiver and the web panel |

A typical routine: export → edit the `.md` files in git → import again (it updates the same documents); once a day, review pending FAQs and unanswered questions in the panel; and before every big change, `eval run`.

## Models

Replyline uses the [AI SDK](https://ai-sdk.dev) (Apache 2.0), so the provider is a setting in `.env`:

- **OpenAI** for answers, embeddings and voice notes (default).
- **Anthropic** for answers (`LLM_PROVIDER=anthropic`), with OpenAI embeddings and transcription.
- **Local models** (Ollama, vLLM, LiteLLM) through `OPENAI_BASE_URL`.
- **fake**: no keys, for tests. A deterministic model that goes through the same path as the real ones, tools included.

`EMBEDDING_DIM` must match the embedding model and is fixed when the tables are created. To describe images, the answering model must accept them (`gpt-5-mini` and the Claude models do); otherwise set `IMAGES=false`.

## Performance

Replyline ships as a self-contained code-split bundle (0 runtime npm dependencies, 4.18 MiB runtime payload) inside a 54.5 MiB compressed Alpine + Node 26 Docker image, boots in ~93 ms to `/health`, and idles around ~58–74 MiB RSS — 84–96% smaller than typical self-hosted bot/workflow platforms. See [docs/performance.md](docs/performance.md) for full benchmarks and reproduction steps (`pnpm bench`).

## Tests

```bash
DATABASE_URL=postgres://replyline:replyline@localhost:5432/replyline_test pnpm test
```

Runs everything with fake models, a real Postgres and a fake server that plays Chatwoot, the business API and a website: loading Markdown, Word, PDF and web pages without duplicates; per-tenant search language; answers, handoffs and repeated webhooks; tools; bursts; voice notes and images; learning a FAQ and approving it in the panel; evals and metrics; and encryption (encrypted columns, plain-text migration, key rotation, wrong keys). GitHub CI runs the same on every PR.

## Roadmap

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

Next:

- [ ] Scheduled refresh of web pages, not only with `kb refresh`.
- [ ] OCR for scanned PDFs.
- [ ] Tools that change data (bookings, new orders) with customer confirmation.

## Contributing

Issues and pull requests are welcome. Before sending changes: `pnpm typecheck && pnpm test`.
