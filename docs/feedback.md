# Score replies in the panel

Open **Feedback** in the private panel. Each case shows the conversation so far, the customer's message and one or two replies. Saving does not send messages, update knowledge, train a model or approve [examples](examples.md).

## What each review records

| Per reply | Scale |
|---|---|
| Overall | 1 harmful, 2 would not send, 3 needs edits, 4 good, 5 send as is |
| Accuracy, helpfulness, clarity, tone, safety | 1 to 5, or N/A when you can't tell |
| What went wrong | One or more problems. Required for an overall 1 or 2, unless you explain why or write a better reply |

| Per case | Values |
|---|---|
| Which reply is better? | Seven steps, from A much better to B much better. Only with two replies |
| What should happen here? | Reply, ask for a missing detail, hand off or no reply needed |
| Best reply, why | Optional text. Start from A, B or your team's own reply |

Scores keep a scale because a verdict can be derived from them later, while a verdict cannot be turned back into scores. Replyline derives it for you: 4 and 5 count as good, 1 and 2 as bad, and a best reply counts as a rewrite. The review also keeps the seconds spent and whether you read your team's reply before saving.

On a keyboard, `1` to `5` scores the highlighted row and moves to the next, `0` is N/A, `Backspace` goes back and `Ctrl+Enter` saves. In the comparison row, `1` to `7` go from left to right.

**Skip** keeps the case pending. **Reviewed** lets you change a review. **Without scores** lists reviews saved before scores existed: they keep their verdict and rewrite, and you can add scores. **Results** shows average scores per model, the most frequent problems and how many preference pairs you have.

## Observe a channel without answering

In observe mode Replyline reads each customer message, writes the reply it would have given and queues it under **Drafts**. It sends nothing: no replies, notes, labels, assignments or status changes.

```sh
replyline tenant create shop-watch --name "My Shop"
replyline chatwoot connect shop-watch --observe --url https://chat.example.com --account 1 --inboxes 16
```

The command reads an administrator's token from `CHATWOOT_API_TOKEN` or stdin, uses it once to create an account webhook and does not store it. It never puts a bot on the inbox, so conversations keep opening as usual. Messages from other inboxes are discarded without being stored. For any other channel, turn it on with `replyline tenant edit shop-watch --observe on` and send the messages through the HTTP API: the response has no replies and `result` is `observed`.

- A draft is written even when a person is handling the conversation. It reads only what had been said when the customer wrote.
- Each message gets two drafts in random order, so one review also gives a direct comparison. Both come from the same model unless you choose another with `--observe-model <name>`. Equal drafts are kept once. This doubles the model calls, so consider a monthly cap with `replyline budget shop-watch --monthly-usd <amount>`.
- Your team's real reply appears behind **See what your team replied**. Score first, then open it.
- Tools that read (`GET`) run as usual. Tools that change data (`POST`) do not run: the model is told they worked.
- Menu flows do not run. Drafts always come from the AI agent.
- One conversation in five is held out for evaluation. The split depends on the conversation, so its messages never end up on both sides.

Turning observe mode on opens Feedback to everyone with the panel link. Check that they may read these conversations, and that your AI provider may process them. `--observe off` stops it. Messages that arrived before that still become drafts.

## Bot replies

Only enable access for a workspace whose panel users may read its customer conversations. Use `replyline tenant edit shop --review-replies on` to show existing and future replies. Use `off` to hide them and disable their export. This setting travels with the tenant configuration. Ratings stay in the tenant's database.

Each new reply links to the customer messages handled together. For older replies, **Previous customer message** shows the preceding message when it came from the customer. It may be incomplete. If you lack context, skip the case.

## Comparisons

Prepare one JSON array with up to 1,000 test questions. Use fictional or de-identified material. Each question needs exactly two replies with distinct source labels of up to 80 characters. Questions and replies each allow 2,000 characters.

```json
[
  {
    "question": "Can I change my appointment?",
    "candidates": [
      { "label": "Baseline", "text": "Which day would work better?" },
      { "label": "Trial", "text": "Your appointment has been changed." }
    ]
  }
]
```

```sh
replyline -t shop feedback import comparisons.json --dry-run
replyline -t shop feedback import comparisons.json
```

Reimporting a pair in either order keeps the original review. Replyline assigns A and B randomly once per case. Score both replies. Their labels appear in **Reviewed** and **Results**.

## Export for review

```sh
replyline -t shop feedback export comparisons -o comparisons-reviewed.json
replyline -t shop feedback export bot -o bot-reviewed.json
replyline -t shop feedback export drafts --prompts -o drafts-reviewed.json
```

Choose a new file in a private folder. Each record includes the earlier conversation, the question, the scored replies, the case assessment and a `preferences` array. In `assessment.preference`, 3 means the first reply is much better and -3 the second.

Each preference has a `basis` and, except for reviews saved before scores existed, a `strength` from 1 (slight) to 3 (strong).

| Basis | Pair | Strength |
|---|---|---|
| `rewrite` | The best reply over every reply in the case | 5 minus the overall score of the other reply |
| `preference` | The better reply over the other | Your answer to which reply is better |
| `rating` | A good reply over a bad one, from earlier reviews | None |

Ties and equivalent texts yield no pair. Older inferred context, missing questions and shortened messages also yield no pair. Draft records add `split` (`training` or `evaluation`), the team's reply in `staff` and the provenance of the draft. `--prompts` adds the exact system prompt the model read, which holds your instructions and knowledge unmasked.

Replyline masks common identifiers such as email addresses, phone numbers and links. Names and sensitive details may remain. Keep corrections free of personal information and verify permission, accuracy and de-identification before reuse. Keep evaluation cases separate from training.

## Review rounds

Open **Feedback → Review rounds** in the organizer's panel. Create a round for one group of specialists. Everyone invited to the round can review all open cases in it, including cases added later. Use separate rounds for different specialties or smaller batches.

1. Select **Bot replies** for previously scored messages, **Drafts** for observed ones, or **Comparisons** for imported pairs. Review the text and select up to 20 cases per page. Supply any missing context and remove personal details from the copies. Verify permission before sharing. Add more pages as needed. Repeating a selection keeps the existing snapshot.
2. Open **Reviewers** and create a link for each person. Check their identity and qualifications separately. Send each link privately. Replyline never sends invitations. Anyone holding the link can vote under that name. Never send the full panel link.
3. Each reviewer sees just the prepared question, replies and their own feedback. Model names and other people's votes stay hidden. **Not sure** records uncertainty. **Flag risk** requires an explanation and blocks approval. Either action replaces that person's ratings for the case. Reviewers can edit their votes in **Reviewed** while a case is open.
4. Open **Cases** to compare votes, read comments and filter for flags, doubts and disagreements. Votes disagree when their overall scores are two or more points apart or they prefer opposite replies. Wait for the appropriate specialists. **Approve review** chooses one person's complete assessment. **Exclude case** leaves the case out. Both decisions are final and stop voting. If a flagged case needs a different answer, prepare a revised copy in a new round.

The private link is displayed once, expires after 30 days and requires JavaScript to sign in. Use HTTPS. **New link** replaces the previous link immediately, including existing sessions. **Revoke** ends access and retains the person's votes. Signing out clears only that browser's session. Shared snapshots remain separate from the original messages and votes. Turning off bot reply review stops new selections from that source. Revoke links to stop access to existing rounds.

After closing a case, expand **Export approved reviews** for the round's command.

```sh
replyline -t shop feedback export approved --round <round-id> -o reviews.json
```

Only explicitly selected reviews appear in this export. It omits reviewer names and notes. The usual preference rules apply to the prepared text. A single scored reply has no alternative to pair with unless there is a best reply. Review the exported material before use. No votes automatically change a deployed model or start training.
