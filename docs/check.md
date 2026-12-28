# Replyline Check

Replay a conversation against a bot's HTTP endpoint. Check the reply, the information the bot kept, the tools it used and the moment it passed the conversation to a person. A failed check exits with a nonzero code so CI can block a merge.

Check needs Node.js 26 or newer. It runs locally without a database, model or Replyline server. Use a test endpoint with synthetic data and sandbox tools. The target receives real requests and can incur costs or change data.

## Run a conversation

Save this as `replyline.check.yaml`. The second message only makes sense if the bot remembers the first one.

```yaml
scenarios:
  - name: Order tracking
    turns:
      - user: Track my order
        expect:
          contains: order number
      - user: "4521"
        expect:
          contains: TRK-4521
```

Replace the URL with the endpoint that accepts a customer message.

```sh
pnpm dlx replyline@0.18.0 check --url https://bot.example.com/chat
```

With the CLI installed, run `replyline check [file] --url <endpoint>`. From this repository use `pnpm replyline check` with the same arguments. Without a file, Check looks for `replyline.check.yaml`, `replyline.check.yml` and `replyline.check.json` in that order. [Studio](studio.md) exports a ready-to-run JSON file. Try it against the private **Check endpoint** printed by Studio while the simulator is running.

For an authenticated bot, use the `REPLYLINE_CHECK_TOKEN` environment variable or name an existing variable with `--token-env`. Check sends the value as a bearer token. For example, with a test tenant's key in `REPLYLINE_API_KEY`:

```sh
replyline check examples/check/booking.yaml \
  --url https://bot.example.com/v1/tenants/sandbox/messages \
  --token-env REPLYLINE_API_KEY
```

Use HTTPS for remote targets. The suite cannot set the URL or read environment variables. Check never follows redirects.

## Choose what to check

Each scenario starts a fresh conversation. Check runs up to four scenarios at once and reports them in file order. Use `--concurrency 1` for a shared test account or a rate-limited endpoint. The range is 1 to 32. Turns within each conversation always run in order.

You can omit `expect` on setup turns. Include at least one expectation per scenario. A turn passes when all its assertions pass.

| Assertion | Example | What passes |
| --- | --- | --- |
| `contains` | `[tracking, TRK-4521]` | All phrases occur in the reply. A single string works too. |
| `notContains` | `"order cancelled"` | None of the given phrases occur. |
| `handoff` | `true` | The bot reports a handoff to a person. Use `false` for a bot that should keep answering. |
| `context` | `{ order.id: "4521" }` | Each named field in the returned context matches its JSON value, including its type. |
| `tools` | `[track_order]` | The bot reports every listed tool on this turn. Use `[]` to require zero calls. |
| `notTools` | `[cancel_order]` | The reported calls exclude every listed tool. |

Text matching ignores case, accents and extra whitespace. Quote numeric messages in YAML. Tool names are case-sensitive. Missing tool or handoff data fails an assertion about it, even a negative one. To test memory on a bot that exposes only text, ask a follow-up and check that the answer uses a detail from an earlier turn.

The [booking example](../examples/check/booking.yaml) checks that a Spanish-speaking customer can ask why a field is needed and return to booking the same day. The [shipping example](../examples/check/support.json) checks a tool call, a stored order number and a handoff.

## Connect a bot

For Replyline's `/v1/tenants/<slug>/messages` endpoint, Check sends a unique `message.id` with each `message.text` and keeps the same `conversation_id` throughout the scenario. It joins `replies[].text`, reads `handoff`, `status` and `tools`, and uses attributes emitted in this turn's `actions` as context when no `context` field is present.

Other endpoints receive a JSON POST like this one on the second turn:

```json
{
  "conversation_id": "0b63b468-02b3-4461-84a6-82717a9ea249",
  "message": "4521",
  "history": [
    { "role": "user", "content": "Track my order" },
    { "role": "assistant", "content": "What is your order number?" }
  ]
}
```

Return a plain string with `Content-Type: text/plain` or a JSON response such as:

```json
{
  "reply": "Order 4521 is in transit. Tracking code TRK-4521.",
  "handoff": false,
  "context": { "order": { "id": "4521" } },
  "tools": ["track_order"]
}
```

Check also recognizes `text`, `answer`, `message`, `choices.0.message.content` and `tool_calls`. A tool can be a name or an object with `name` or `function.name`. A handoff can be a boolean or an object with handoff details.

For a different JSON API, add `request` and/or `response` alongside `scenarios`:

```yaml
request:
  session: $conversation_id
  prompt: $user
  previous: $history
response:
  text: result.messages.0.content
  handoff: result.escalated
  tools: result.calls
  context: result.state
```

Request placeholders replace entire JSON values, including inside nested objects. `$history` contains only previous messages. Use `$messages` for the full array including the current user message, for example `request: { model: demo, messages: $messages, stream: false }`. Response paths start at the JSON root and use zero-based array indexes.

## Read a failure

```text
FAIL Order tracking
  Turn 2: 4521
  Bot: Order 4521 is in transit.
  - Missing text: "TRK-4521"
0/1 scenarios passed.
```

Use `--json` to write a report to stdout with scenario counts (`total`, `passed`, `failed`) and `scenarios[].turns[]` containing the transcript, timing, observed handoff and tools when available, and failures. Treat reports as conversation data.

| Exit code | Meaning |
| --- | --- |
| 0 | Every scenario passed. |
| 1 | An assertion failed or an HTTP request did not yield a usable response. |
| 2 | Invalid arguments, credentials missing from an explicitly named variable, or an unreadable or invalid suite. With `--json`, the error goes to stderr. |

An assertion failure leaves later turns running. A network or response error skips the remaining turns in that scenario and continues with the next one. Check sends each request once. The default timeout is 30 seconds per turn. Set `--timeout 5000` for five seconds. Responses are limited to 1 MiB.

## GitHub Actions

Copy the [workflow](../examples/check/github-actions.yml) into `.github/workflows/check.yml` and put your suite in `tests/booking.yaml`. In the `test-bot` environment set the variable `TEST_BOT_URL` and, for a private bot, the secret `TEST_BOT_TOKEN`. The [action](../action.yml) accepts `file`, `url`, `token`, `timeout` and `concurrency`. Omit `file` to use the same discovery order as the CLI, including Studio's `replyline.check.json` at the repository root. JSON suites run directly on Node.js. For YAML suites the action also loads the pinned YAML parser.

The example runs on pull requests from the same repository and on demand. Use an isolated test bot with no production access. Keep the URL in trusted workflow configuration, pin actions to reviewed commit SHAs and keep secrets out of untrusted pull requests.
