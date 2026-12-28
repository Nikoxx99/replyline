# Outcomes

Track what happened after a conversation. A booking can be pending today, then count as a success when the customer attends. A resolved chat alone never marks a business goal as successful.

## Set up a goal

Open **Outcomes → New goal** or use the CLI.

```sh
replyline -t shop outcomes goal attended --name "Appointment attended"
replyline -t shop outcomes goal paid --name "Order paid"
replyline -t shop outcomes goal resolved --name "Complaint resolved"
```

Choose a reusable name without customer details. A goal code starts with a lowercase letter and accepts lowercase letters, hyphens and underscores, up to 48 characters. Reuse a code to rename the goal. Use a fresh code when its meaning changes.

Open a conversation in **Inbox**, choose **Record outcome**, then select the goal. Enter the total human minutes for that goal and choose **Pending**, **Success** or **Failure**. For a failure, choose the closest reason. Saving updates the result for this conversation and goal. It never sends a message, changes the conversation's owner, closes the chat or trains the agent.

Use an opaque conversation ID from your app. Inbox and Outcomes mask common phone numbers and email addresses and add a local chat number to distinguish masked references. Use the original ID when calling the API.

## Record from an app

Send updates from your server with the tenant's API key. Use the positive JSON number for a Chatwoot conversation or the original JSON string from the HTTP messages API, even if the string contains only digits. The conversation must already have messages in this workspace.

```sh
curl -X POST "$REPLYLINE_URL/v1/tenants/shop/outcomes" \
  -H "Authorization: Bearer $REPLYLINE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"id":"booking-71-v2","goal":"attended","conversation_id":"chat-71","status":"failure","reason":"no_show","human_minutes":6}'
```

| Field | Meaning |
| --- | --- |
| `id` | Stable event ID unique within the tenant. Use 1–190 letters, digits, periods, colons, underscores or hyphens. |
| `goal` | An active goal code. |
| `conversation_id` | Chatwoot number or app string. Internal negative IDs are private to Replyline. |
| `status` | `pending`, `success` or `failure`. |
| `reason` | Required for failures only. Use one of the codes below. |
| `human_minutes` | Total whole minutes of human work on this goal, from 0 to 525,600. Use 0 for a fully automated result. |

Failure codes are `no_reply`, `no_show`, `cancelled`, `price`, `unavailable`, `payment_failed`, `wrong_answer`, `missing_info`, `slow_response`, `unresolved` and `other`. Free-text reasons and extra fields are rejected. Keep names, contact details and secrets out of event IDs and goal codes.

The first write returns `200 {"result":"recorded"}`. Retry the same payload with the same ID after a timeout or `503`. A replay returns `200 {"result":"duplicate"}` even after a newer correction. Reusing the ID with different data returns `409`. Receipts store hashes of the ID and request. Invalid input returns `400`, wrong credentials return `401`, and an unknown conversation or inactive goal returns `404`.

Send distinct updates in order, each with a fresh ID. The last accepted change wins. A new result replaces the previous minutes and reason. Repeating an unchanged result leaves its reporting date alone.

## Record and report from the CLI

```sh
replyline -t shop outcomes record paid pending --chatwoot 42 --minutes 2 --id order-42-v1
replyline -t shop outcomes record paid success --chatwoot 42 --minutes 5 --id order-42-v2
replyline -t shop outcomes record attended failure --conversation chat-71 --reason no_show --minutes 6 --id booking-71-v2
replyline -t shop outcomes report --days 30 --json
```

Each goal has one current result per conversation. The report includes results last changed in the selected period, defaulting to 30 days.

- **Close rate** is successes divided by successes plus failures. Pending cases stay visible and do not affect the rate.
- **Closes per human hour** is 60 times successes divided by all human minutes for that goal, including pending cases and failures. Allocate time across goals to avoid counting the same work twice.
- Missing denominators appear as `—` in the panel and `null` in JSON. A rate of `0` means there was activity with no successes.
- The report groups the 20 most frequent failures by goal and reason. Select **Learn** on a group to draft a correction for review. The link carries only a goal code, a reason code and the selected period.

## Configuration

`config export` includes goal definitions only. For example, add this top-level property to a configuration file.

```json
{
  "goals": [
    { "goal": "paid", "name": "Order paid", "active": true }
  ]
}
```

Omit `goals` to leave existing definitions untouched. With `goals` present, `config apply --prune` retires omitted goals and keeps their results. To retire a single goal, use `replyline -t shop outcomes goal paid --name "Order paid" --retire`. Save the same goal again without `--retire` to resume recording.
