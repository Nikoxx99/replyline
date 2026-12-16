# Is Replyline useful? An outside look

This review steps back from the code and asks whether a real business should use Replyline. The project's claims were tested, not taken from the README.

**What was tested.** v0.4.0 (commit `1758c34`), installed from a clean Linux home directory as two different people would do it, plus load, outage and deploy tests. PRs #7 (packages, images, site) and #8 (AI budgets, config as code) were merged during the review. They were read and are taken into account, but not retested.

**What was not tested.** A real Chatwoot server, a real WhatsApp number or a paid model. Chatwoot was a mock that logs every call, and the load tests used a mock model that takes about 6 seconds to answer. Answer quality was tried only with a small local model. Chatwoot's own behavior comes from its source code.

## 1. Short answers

**Is it really useful?**
Yes, for a narrow group: developers and agencies who already run Chatwoot and want menus, an AI agent and calls to their own API, for several businesses, without a license that forbids reselling. For a single small shop without a developer, no. Chatwoot's own AI, Respond.io or Wati will serve it better. The project was created on the same day as this review and has no known production use, so its usefulness is still a hypothesis.

**With 10,000 messages a day, would I run my messaging on it?**
Not today. It handled the volume: that is about 0.1 messages per second on average, and it answered a steady 1 per second without errors. What is missing is everything around the engine. Nobody is told when it breaks, nobody can read what the bot said, and there is no way to delete a customer's data. I would run it today on one low-risk inbox, with people watching.

**Is it reliable 100% of the time?**
No, and no software is. It is better than most projects of its age: no accepted message was lost in any test, and it recovered from a one-minute model outage by itself. But every deploy with one instance has two visible effects. Messages that arrive while it is down go to a person, and answers in progress freeze for up to three minutes. The README promises neither happens.

**Is it easy to install?**
Not yet. Once the prerequisites are right, the commands take under a minute. Following the README literally on a common Ubuntu setup, six steps failed, and most of the errors did not say what to do.

**Do the steps to connect it to a project make sense?**
For Chatwoot, yes: `chatwoot connect` is the best part of the product, with two dangerous defaults. For an app without Chatwoot, only halfway. Sending a message is one clean request, but when the bot hands off to a person, there is no person, inbox or notification on the other side.

**How does it get 100 times better?**
Stop improving the engine and fix what surrounds it: one command to start, a bot that answers the first message, a safe trial on a real inbox, alerts, and a screen to read conversations. The ranked list is in section 5.

## 2. The onboarding, step by step

Times are machine time on a fast computer and connection, driven by an AI agent. A person would also spend time reading and searching for each error, which was not measured. The base image `node:26-alpine` was already cached.

### Persona A: a developer with Chatwoot who wants a menu and an AI agent on WhatsApp

| Step | Time | Result |
|---|---:|---|
| `git clone` | 1.2 s | Works |
| `pnpm install`, with pnpm from Corepack on Ubuntu's Node 22 | 0.8 s | **Fails**: `Cannot find module .../pnpm.cjs`. That Corepack cannot run the pinned pnpm 12 |
| Install pnpm with its own script | 2.4 s | Works |
| `secrets generate-key` on Node 22 | 1.0 s | **Fails**: `'node:crypto' does not provide an export named 'decapsulate'`. Every command fails this way, and nothing mentions Node 26. `pnpm install` gave no visible warning |
| Install Node 26 | 2.2 s | Works |
| `docker compose up -d db` | 9.7 s | **Fails**: port 5432 was taken by a local Postgres. The port is fixed in the file |
| Change the port in two files, start again | 0.5 s | Works |
| `db migrate` right after, as the README says | 0.5 s | **Fails**: `Connection terminated unexpectedly`. Postgres was still starting. Later commands say `relation "tenants" does not exist`, not "run db migrate" |
| `db migrate` again | 0.7 s | Works |
| `tenant create` | 0.5 s | Works |
| `kb import`, with no OpenAI key yet | 7.3 s | **Fails**: `Could not read hours.md: You didn't provide an API key`. It blames the file, and **exits with code 0** with every file failed |
| `kb crawl https://myshop.com/shipping` | 19.7 s | The README's example is a real website that belongs to someone else. It was crawled |
| `flow import examples/flows/support.json --entry` | 0.5 s | **Fails**: the tool `lookup_order` does not exist. The README never says to import the tools first |
| `tool import`, then `flow import` | 1.1 s | Works |
| `chatwoot connect` | 1.2 s | Works |
| First WhatsApp reply | about 4 s | Works. This is the wait for grouped messages |

The Docker-only route has its own problems:

- Without a `.env` file, Compose stops. With a copy of `.env.example`, the app **restarts in a loop** because the encryption key is missing. The log does say how to create it.
- Once the key is there, it works. But the examples are not in the image, so the suggested `flow import examples/...` ends in `is not valid JSON: ENOENT`. The file does not exist; its JSON is fine.

### Persona B: an AI coding agent asked to "add a support bot to my app"

| Step | Time | Result |
|---|---:|---|
| `db migrate --json`, `tenant create --json`, `tenant api-key --json`, `kb import --json` | about 0.6 s each | **All fail**: `unknown option '--json'`. These are the setup commands an agent needs first, and it must read the key out of plain text |
| `tenant create` twice | 0.7 s | **Fails**: `duplicate key value violates unique constraint "tenants_slug_key"`. An agent retries, so this should be safe to repeat |
| `flow schema`, `flow validate --json`, `flow test` | about 0.7 s each | **Excellent**. Errors name the exact node, and the test needs no database |
| `POST /messages` with a wrong body | 30 ms | **Excellent**. It says which fields are missing and which are unknown |
| `POST /messages` | 94 ms | Works, with the fake model |
| Same message id again | 8 ms | Correctly marked as a duplicate |
| Three messages at once | 50 ms | The customer is told twice that a person will take over. The API channel does not group messages as Chatwoot does |
| The customer asks for a person, then writes "hello??" | 12 ms | Stored, and nothing else. No email, no callback, no inbox |
| Read a conversation through the API | n/a | 404. There is no way to list or read conversations |
| `/openapi.json`, `/llms.txt` on the server | n/a | 404 |

The API works only as request and response. The app waits for the model, with no streaming, no delivery later and no browser access (the CORS preflight gets a 401). A developer still has to build the chat window, the inbox for the team and the notifications. That is most of "a support bot".

### Friction list, worst first

1. **The first message is ignored.** With an entry flow, a customer who opens with "How much is shipping? I need it today" gets the menu and must ask again. On WhatsApp, many people open with their question.
2. **`chatwoot connect` takes every inbox by default.** In the test it put the bot on the management email inbox too. It also accepts a `localhost` address: it warns, reports success, and leaves real inboxes pointing at a server Chatwoot cannot reach.
3. **A crash with no explanation on Node 22**, for every command.
4. **The quickstart fails as written** at `db migrate` and `flow import`.
5. **Failed imports look successful** to scripts, because the exit code is 0.
6. **English leaks to customers.** Flow handoffs without their own text say "Let me connect you with someone from our team" to a customer writing in Spanish.
7. **An empty name shows.** Without a contact name, the greeting is "Hi !".
8. **Changing the embedding model has no way out.** Migrations fix the vector size. Changing `EMBEDDING_DIM` later reports "up to date" and then every import fails. The only fix found was a new database.
9. **Too many words for one thing.** A newcomer meets tenant, channel, inbox, agent, bot, flow, entry, turn, burst, takeover and handoff before the first reply. "Business" and "wait for the customer to finish" would do for two of them.
10. **Connection errors are vague.** A wrong Chatwoot address gives `fetch failed`, and a missing `--account` does not say the number is in the Chatwoot URL.
11. **`chatwoot status` asks for the administrator token again**, so a routine check needs the most powerful credential.
12. **The README promises packages that were not available** when checked: npm returned 404, and the container image was denied to anonymous users.

### Trying a local model

With Ollama on a CPU, `llama3.2:3b` answered shipping costs and opening hours correctly in English and Spanish. Asked about gift cards, which are not in the knowledge base, it **invented a yes**. `qwen3:4b` passed the 45-second limit. A 3B model is a weak test and a paid model should do better. Still, the only barrier against invented answers is the prompt, so a business needs evals before trusting any model.

## 3. Reliability as the operator sees it

Single instance, default settings, conversations that all need the model:

| Test | Result |
|---|---|
| 1 message per second for 90 s | All answered. Half within 10.0 s, 95% within 11.5 s, including the 4 s wait |
| 60 conversations in 5 s | All answered. Slowest: 29 s |
| 150 conversations in 5 s, such as replies to a campaign | All answered, but half waited over 37 s and the slowest 100 s. 92 turns used up one of their three attempts just waiting for a database connection |
| Model down for 1 minute | All answered when it came back, half after 69 s or more |
| Model down for 4 minutes | 90 of 100 conversations went to a person, about one minute after writing. `metrics` files them under "Other reason" |
| Deploy with one instance | Run twice. The 5 and 9 messages that arrived while it was down were refused. 6 accepted messages were cut off each time; in the run that waited long enough, they were answered after about 190 s |

**What the operator sees during all this: almost nothing.** `/ready` said `ok` while the model was down, because it only checks the database. After the spike and the one-minute outage, `metrics` reported "Resolved without a human: 100%" and no errors. Failures appear as lines in the server log. The code can already count waiting and retrying turns (`turnQueueStats`), but nothing calls it.

Two behaviors matter for deploys:

- **Chatwoot does not wait for you.** Its [webhook code](https://github.com/chatwoot/chatwoot/blob/develop/lib/webhooks/trigger.rb) retries only on status 429 and 500, and waits 5 seconds by default. A refused connection, a 502 from a proxy or a timeout is not retried: the conversation goes straight to the team. Customers are safe, but the bot never sees that message, and nothing returns the conversation to it later.
- **Shutdown waits only for recovered turns.** `serve` closes the database while answers to new messages are still being written. They fail with `Cannot use a pool after calling end on the pool`, and their reservation lasts 180 seconds, so the customer waits until it expires.

| When this happens | Who finds out today | How it recovers today |
|---|---|---|
| Replyline is down | The team, when everything lands in their inbox | Restart it. Missed conversations stay with people |
| The model key is revoked or out of credit | Nobody, until the team notices the extra conversations | Fix the key. Nothing reports how many were affected |
| The bot gives wrong answers | A customer complains | Search in Chatwoot. Replyline cannot show which document or prompt caused it |
| A bad flow is published | Nobody | Import the old file, if someone kept it. Only a version number is stored |
| The database is lost | Everyone | No backup or restore guide. Without the encryption key, stored secrets are gone too |

## 4. Who it competes with

Prices were read on the vendors' pages in December 2026, for the plans they show.

| Option | Cost and license | Better than Replyline at | Worse than Replyline at |
|---|---|---|---|
| [Chatwoot Captain](https://www.chatwoot.com/pricing/self-hosted-plans) | Not in the free edition. Self-hosted from $19 per agent a month, [with your own OpenAI key](https://chatwoot.help/hc/user-guide/articles/1755284287-how-to-enable-captain-on-self_hosted-installations) | Already inside the inbox. Nothing to install, a screen for everything | Paid per agent. No deterministic menus as files, no config in git |
| [Respond.io](https://respond.io/pricing) | $79 to $279 a month billed yearly, by active contacts. AI agents from the $159 plan | Finished, hosted product with a shared inbox | Cost grows with contacts. Closed |
| [Wati](https://www.wati.io/pricing/) and [Kommo](https://www.kommo.com/pricing/) | Kommo $25 to $45 per user a month, six-month minimum. Wati by plan and contacts | Sales tools, campaigns, no developer needed | AI credits run out. Little control |
| [Intercom Fin](https://fin.ai/pricing) | $0.99 per outcome, $49 a month minimum | Answer quality tooling, analysis, maturity | Price at volume |
| [Botpress](https://botpress.com/pricing) | $150 a month for 250 conversations, $750 for 1,500, billed yearly | Visual builder, hosting | Price at volume |
| [Typebot](https://typebot.com/pricing) | $89 a month for WhatsApp. Self-host under the [Functional Source License](https://github.com/baptisteArno/typebot.io/blob/main/LICENSE) | By far the best visual flow editor | Weaker human handoff. Its Chatwoot block is [skipped on WhatsApp](https://docs.typebot.com/deploy/whatsapp/overview). No reselling as a competing product |
| [n8n](https://n8n.io/pricing/) | Free to self-host for [internal use](https://github.com/n8n-io/n8n/blob/master/LICENSE.md). Cloud from €20 for 2,500 runs | Connects to everything, huge community | You build menus, grouping, retries and handoff yourself |
| [Dify](https://github.com/langgenius/dify) | Open, but its [license](https://github.com/langgenius/dify/blob/main/LICENSE) needs permission for multi-tenant services | Building and debugging AI apps visually | No messaging channel or handoff found in its README |
| [Flowise](https://github.com/FlowiseAI/Flowise) | Apache 2.0, but archived in August 2026 | n/a | No longer maintained |
| [Meta Business Agent](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing) | About 4 to 5 cents per message | Nothing to install, made by the owner of WhatsApp | WhatsApp only, one provider, price |

**Where Replyline wins**

- **The license.** Apache 2.0, with many businesses in one installation. Dify, Typebot and n8n all restrict reselling. This is its strongest and least mentioned advantage.
- **Menus and AI in the same conversation**, with a clean handoff to people.
- **Bots as files.** A coding agent can write, check and test a flow without opening a screen.
- **Cost per answer at volume**: your own server and model key.

**Where it loses**

- Anything a non-technical person must do alone.
- Reading, searching and improving conversations.
- Trust: no users, no case studies, no track record.
- Image size and startup time, which it wins, do not decide this purchase.

**Who it is really for.** An agency or developer who runs Chatwoot for several businesses and wants to sell each one a bot. The one-sentence pitch would be: *"The open-source bot engine for people who run Chatwoot for their clients."* The toughest competitor is Captain at $19 per agent, not n8n or Dify.

### What 10,000 messages a day cost

**WhatsApp now charges for the bot's replies.** Since October 1, 2026, Meta bills each delivered reply after the first 1,000 a month per number, and Colombia's rate rises on January 1, 2027 ([Meta pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)). Without a payment method, replies after that limit are not delivered.

Estimate for 300,000 replies a month from one number:

| Cost | Per month | Basis |
|---|---:|---|
| WhatsApp, Brazil | about $2,030 | Meta's own example, 0.68 cents per message |
| WhatsApp, Mexico | about $2,560 | [Alibaba's table](https://www.alibabacloud.com/help/en/chatapp/whatsapp-message-rate-adjustments-and-service-conversation-message-billing), minus its 10% markup |
| WhatsApp, Colombia | about $245 | Same table, before the January increase |
| Model | $330 to $660 | `gpt-5-mini` at $0.25 and $2 per million tokens (price from third-party trackers), 2,000 to 4,000 tokens in and 300 to 600 out |

In Brazil or Mexico, WhatsApp costs several times more than the model. The example flow sends the order status and "Anything else?" as two messages, so it pays twice. The new AI budgets count tokens, not messages.

For scale: with five messages per conversation and half of them resolved by AI, Fin would bill about 30,000 outcomes a month, or $29,700. A team of five on self-hosted Captain would pay $95 plus the model.

### What that business would still need

| Area | Today | Missing |
|---|---|---|
| Monitoring and alerts | `/health`, `/ready`, logs | Numbers to graph, alerts, a status command |
| Dashboards | Totals for 7, 30 or 90 days | Response time, errors, per-inbox and per-flow results, cost per conversation |
| Backups and upgrades | Safe, repeatable migrations | A tested restore, upgrade notes, a way back |
| Several instances | Supported by design, through Postgres | A tested deploy recipe and correct shutdown |
| WhatsApp limits | Retries when Chatwoot says "too many requests" | Awareness of Meta's limit of [one message every 6 seconds per customer](https://developers.facebook.com/docs/whatsapp/cloud-api/overview) |
| Quality | Single-question evals, unanswered questions | Review of real conversations, evals for whole conversations, comparing two flows |
| Personal data | FAQs and event questions hide emails and phones | Full conversations are stored as plain text with no expiry. No export or deletion for one customer, and no command to delete a tenant |
| Cost | AI budget per tenant (PR #8) | WhatsApp cost, an outside alert at 80%, a cheaper fallback model |
| Teamwork | Config files, `--dry-run`, so staging and approval in git (PR #8) | Users and roles. The panel is one shared link. No history or rollback |
| Opening hours | Nothing | Different behavior at night and on holidays, when no person can take over |

On personal data, Colombia's [Law 1581](https://www.funcionpublica.gov.co/eva/gestornormativo/norma.php?i=49981) gives 10 business days to answer a query and 15 to resolve a claim, which includes deletion. GDPR and Brazil's LGPD also grant deletion rights. Today the operator would have to write SQL by hand.

## 5. How to make it 100 times better

In order of impact.

### 1. One command from nothing to a working bot

- **Build:** `replyline init`, or one Compose file using the published image. It creates the encryption key, waits for Postgres, picks a free port, migrates, creates the first business and loads an example that works without an AI key. It ends with a link to a test chat and the next command. Add `replyline doctor` to check Node, database, key, model, public address and Chatwoot, with a fix for each failure. Publish the npm package and image that the README already names.
- **Why:** nobody will discover the good parts after six failures.
- **It worked if:** a clean Ubuntu, Mac and Windows machine reaches the first reply with one command and no file edits, checked in CI by running the README itself.

### 2. Answer the first message, in the customer's language

- **Build:** when the opening message contains a question or matches an option, act on it and offer the menu afterwards. A plain "hi" still shows the menu. Add default texts per language, clean greetings without a name, and opening hours. Existing businesses keep today's behavior.
- **Why:** it affects every conversation, and it is the first thing a business owner will try.
- **It worked if:** customers stop repeating their first question, and fewer leave after the first reply.

### 3. A safe trial on a real inbox

- **Build:** a shadow mode, where the bot writes its proposed reply as a private note and the team keeps answering. A report then compares both. Going live is per inbox and by share of conversations, with one command to switch it off. `connect` must list the inboxes and require choosing them, and refuse a `localhost` address.
- **Why:** it answers "can I trust it?" with the business's own conversations, and creates the first real evals. No business should begin by handing over every inbox.
- **It worked if:** one real business runs it in shadow, goes live, and allows its numbers to be published. Start with one of the founder's own.

### 4. Tell the operator when something is wrong

- **Build:** `replyline status` and the same data at a protected address: waiting turns, oldest wait, failures, response time, model and Chatwoot state, spending. Add alerts to a webhook, email or Chatwoot for "model failing", "customers waiting", "handoffs above normal" and "budget at 80%". Include a Prometheus endpoint and a tested backup and restore guide.
- **Why:** at this volume, an hour without noticing is hundreds of customers.
- **It worked if:** cutting the model or stopping the server sends an alert before a customer complains, in an automated test.

### 5. A place to read conversations and fix the bot

- **Build:** a panel page with searchable conversations. Each bot reply shows the documents, tool calls, flow step and cost behind it. Two buttons: "this was wrong, here is the right answer", which updates the knowledge and adds an eval, and "try again with the current setup".
- **Why:** bots improve by review. Today a wrong answer cannot be traced to its cause.
- **It worked if:** a non-technical person finds and corrects a wrong answer without the CLI, and the eval keeps it fixed.

### 6. Make agents first-class users

- **Build:** `--json` on every command, stable error codes with a suggested fix, setup commands that are safe to repeat, correct exit codes, an OpenAPI description, `llms.txt` and a short guide for coding agents. Then an **MCP server** over the same functions, limited to one business, read-only by default and asking before publishing or deleting.
- **Why:** this can set Replyline apart. The flow validator already shows the right quality. `llms.txt` only matches the rest, since n8n, Dify, Typebot, Botpress and Chatwoot have one. The MCP server comes second because an agent with a terminal can already use a good CLI.
- **It worked if:** several coding agents, given only "add a support bot to this app" and the docs link, finish without human help. Run it on every release and publish the success rate.

### 7. Deploys nobody notices

- **Build:** on shutdown, stop accepting messages, finish every answer in progress, and release what is left at once. After starting, look in Chatwoot for conversations the bot missed and offer to take them back. Document two instances behind a proxy as the production setup.
- **Why:** updates are frequent, and each one now affects customers. Until it is fixed, the README should not claim otherwise.
- **It worked if:** a test deploys ten times under constant traffic with no refused message and no added wait.

### 8. Finish the story for apps without Chatwoot

- **Build:** a small web chat to paste into any site, callbacks for handoffs and late replies, endpoints to read conversations, grouping of quick messages, and handoff by email or Slack. For teams that need an inbox, an optional Compose file with Chatwoot included.
- **Why:** "any app" is half of the pitch, and today it ends at the handoff.
- **It worked if:** persona B goes from nothing to a customer talking to a person without building an inbox.

### 9. Respect personal data

- **Build:** expiry for messages per business, export and deletion by phone or email, tenant deletion, optional hiding of card and ID numbers before calling the model, and a log of who did what. Explain which data reaches which provider.
- **Why:** it is a legal duty, and larger clients will ask before buying.
- **It worked if:** a deletion request takes one command, and a test finds nothing left in any table.

### 10. Count and reduce the WhatsApp bill

- **Build:** join consecutive messages into one, warn in `flow validate` about steps that send several, count delivered messages next to tokens, and show cost per resolved conversation. Let budgets include both.
- **Why:** outside the cheapest countries, this is the largest cost, and few competitors will show it clearly.
- **It worked if:** the example flow sends fewer messages for the same result, and the estimate matches Meta's invoice.

### 11. Publish changes without fear

- **Build:** on top of `config apply`, keep every published version, show the differences, return to the previous one with one command, and run evals before publishing. Later, send a share of conversations to a second version and compare.
- **Why:** PR #8 already gives files and review. Rollback is the missing half.
- **It worked if:** a bad flow is reversed in one command and no conversation in progress breaks.

### 12. Handle campaigns and provider outages

- **Build:** do not hold a database connection while the model thinks, and do not count waiting as a failed attempt. Add a second model for when the first fails, and raise capacity from measured limits.
- **Why:** a campaign can bring 150 replies at once, and waiting 100 seconds loses sales.
- **It worked if:** the 150-conversation test keeps 95% under 20 seconds, and a model outage moves to the second model with no handoffs.

### 13. Ready-made bots by type of business

- **Build:** complete, tested setups for a gym, a dental clinic, a shop and a restaurant, in English, Spanish and Portuguese, with menu, instructions, evals and example tools.
- **Why:** a business buys "a bot for my clinic", not an engine. They also give agencies something to show on the first day.
- **It worked if:** most new installations start from one of them.

### A visual flow editor?

**Not an editor.** Typebot is years ahead, and a canvas would split the source of truth between screen and files. Build a read-only diagram of each flow, with a test chat beside it, and let non-technical people edit texts, options and opening hours in simple forms. Reconsider if businesses in production ask for it.

### A hosted version?

**Not as a public service yet.** It would mean billing, support, abuse control and responsibility for other people's data, before there is proof of demand. Offer a one-click template for Coolify and similar platforms, and run it as a managed service for a few of the founder's own clients. Open it to the public only when they pay, stay and need little help.

## 6. What to stop doing or cut

- **Promises the tests contradict.** Remove "5 minutes", "never leaves a customer hanging" and "nothing is lost". Say exactly what happens in a crash, a deploy and an outage.
- **Post-quantum encryption as a headline.** Buyers do not choose a bot for it, and it is the reason for requiring Node 26, which breaks every command on older versions. AES-256 with the key kept outside the database already protects a stolen copy, and is not the part quantum computers threaten. Make it optional, or at least load it only when needed.
- **Image size and startup time as arguments.** They are good engineering. Keep them in the docs and use the space for the license, the handoff and a real case.
- **More engine features.** Pause direct WhatsApp and Telegram channels, scanned documents and tools that change data until one business is in production. Chatwoot already covers the channels.
- **Automatic FAQ proposals at high volume.** Each resolved conversation makes a model call and can add FAQs, without joining repeated ones. At this volume the queue would be impossible to review. Turn it off by default for new businesses, or propose grouped questions once a day.
- **Two ways to set up everything.** There are over 60 commands. Make `config apply` the main path, and keep the rest for inspection and quick fixes.
- **"For any channel, for anyone".** Choose agencies and developers on Chatwoot first. The architecture can stay open while the message becomes specific.

## The next decision

Put one real inbox in shadow mode before adding anything else to the engine. If the team would have sent most of the bot's replies, items 4 to 7 are worth building. If not, the problem is answer quality, and no amount of installation work will fix it.
