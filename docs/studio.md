# Replyline Studio

Turn a public page or a folder of support documents into a working menu. Edit the answers, ask questions and download a configuration you can apply to Replyline. Studio runs on Node.js 26+ without Postgres, Chatwoot or model keys.

```sh
pnpm dlx replyline@0.18.0 studio https://example.com
pnpm dlx replyline@0.18.0 studio ./help --openapi ./api.yaml
```

From a checkout, try the bike shop example.

```sh
pnpm replyline studio examples/studio/bikes.md --openapi examples/studio/openapi.json
```

Open the private URL printed in the terminal. Keep the process running while you edit. **Config** downloads `replyline.json` and **Tests** downloads `replyline.check.json`. Save edits before downloading. Changes live in memory until you stop Studio with Ctrl+C. Your original documents stay untouched.

## Try a conversation

Use Markdown headings for menu options and write each answer below its heading. Studio keeps follow-up questions inside those answers. In a plain FAQ, use `Q:` and `A:` to distinguish questions from replies that also end in a question mark.

Choose **Bike rentals**, ask “Does that include a helmet?” and try **Talk to a person**. Expand the trace under a reply to see the route it took and edit its source. An edited answer updates the menu, knowledge and checks together.

- The first six answers become menu options. **Show first in the menu** moves an answer to the top. The rest remain searchable. Customers open the exported menu with `menu` or `0`.
- The menu runs on Replyline’s flow engine. Studio starts each preview at the menu, displays the answer once and keeps the choices available. A handoff shows the message a customer would see. It never contacts anyone.
- Free text uses local word matching. If there is no clear match, the preview hands off. The displayed cost is the cost of model calls in Studio, always $0. In a connected tenant, the configured model handles free text using the instructions and knowledge. Its replies and cost can differ.
- Under **Agent**, review the business name, tenant slug, instructions, greeting and handoff. Set the language of the fixed menu text here and in **Answers**. The generated slug ends in `-studio` to help keep experiments separate.

## Run the checks

With Studio running, use the full **Check endpoint** printed in the terminal, including the private path and `/chat`. Run this from the folder with your downloaded tests, replacing the sample URL.

```sh
pnpm dlx replyline@0.18.0 check replyline.check.json --url http://127.0.0.1:PORT/PRIVATE_PATH/chat
```

Each scenario opens the menu and checks a numbered choice. The suite covers the customer-facing answers and handoff text. The configuration also includes separate agent evals that check sources and handoff behavior after deployment. See [Check](check.md).

For another HTTP client, POST `{"message":"1"}` as `application/json` to that same endpoint. The response includes `reply`, `kind`, `handoff`, `tools`, `trace`, `cost_usd` and, when available, `source`. The endpoint is stateless. Keep the URL private, because anyone with local access and the link can read the draft.

## Export from the terminal

```sh
pnpm dlx replyline@0.18.0 studio ./help --json
pnpm dlx replyline@0.18.0 studio ./help --openapi api.json --out replyline.json --tests replyline.check.json
```

`--json` writes the configuration directly to standard output. `--headless` does the same unless `--out` specifies a file. Each of these options skips the server. `--tests` alone writes the initial suite and starts Studio. File exports require new paths. Use `--port 4100` to choose a port for interactive mode. Otherwise Studio uses a free port on `127.0.0.1`.

## What Studio reads

- A single public HTTP or HTTPS page on a standard port, including HTML, Markdown, plain text or PDF. Studio checks the destination at each redirect and skips linked pages. Queries and fragments stay out of source labels. JavaScript on the page does not run.
- Local Markdown, text, HTML, PDF or DOCX files. Folders include subfolders and skip hidden entries, symlinks and `node_modules`. Use a dedicated folder of customer-safe documents. Studio accepts up to 100 files, 8 MiB each, 32 MiB total, and 300 answer sections. Headings and `Q:` / `A:` pairs work best. Long answers split into parts.
- An optional local OpenAPI 3 JSON or YAML file. Studio proposes up to 100 disabled GET and POST tools with simple path, GET query or JSON body parameters. It reads local schema references and skips external references, headers, examples, defaults and nested parameters. Use YAML without aliases. Review the URL, permissions and parameters before enabling any tool. An absent or unsuitable server becomes `https://api.example.invalid`. Studio never calls the proposed APIs.

Review all imported text for secrets, private information and untrusted instructions before sharing a file or applying it. Answer sources use relative file names or the page URL followed by a section number.

## Apply to a test tenant

On a configured Replyline installation, choose an unused tenant slug and inspect the changes first. Applying to an existing tenant can change its settings and connections. Importing knowledge may use your embedding provider.

```sh
replyline --tenant harbor-sandbox config apply replyline.json --dry-run
replyline --tenant harbor-sandbox config apply replyline.json
```

Use the tenant’s regular channel to send `menu`. The exported flow answers menu selections directly. Review the tools before enabling them and run the checks again against a staging endpoint.
