# Rate replies in the panel

Open **Feedback** in the private panel. Select **Good** for a reply you would send, **Bad** for one you would reject or **Rewrite** to suggest better wording. **Save and continue** moves to the next case. **Skip** keeps the case pending. Use **Reviewed** to change a rating. Saving does not send messages, update knowledge, train a model or approve [examples](examples.md).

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

Reimporting a pair in either order keeps the original review. Replyline assigns A and B randomly once per case. Rate both replies independently. Their labels appear in **Reviewed**. You can accept or reject both.

## Export for review

```sh
replyline -t shop feedback export comparisons -o comparisons-reviewed.json
replyline -t shop feedback export bot -o bot-reviewed.json
```

Choose a new file in a private folder. Each record includes the question, the rated replies and a `preferences` array. A rewrite is preferred to its original. A good reply is preferred to a bad one. Equal ratings and equivalent texts yield no pair. Older inferred context, missing questions and shortened messages also yield no pair.

Replyline masks common identifiers such as email addresses, phone numbers and links. Names and sensitive details may remain. Keep corrections free of personal information and verify permission, accuracy and de-identification before reuse. Keep evaluation cases separate from training.

## Review rounds

Open **Feedback → Review rounds** in the organizer's panel. Create a round for one group of specialists. Everyone invited to the round can review all open cases in it, including cases added later. Use separate rounds for different specialties or smaller batches.

1. Select **Bot replies** for previously rated messages, or **Comparisons** for imported pairs. Review the text and select up to 20 cases per page. Supply any missing context and remove personal details from the copies. Verify permission before sharing. Add more pages as needed. Repeating a selection keeps the existing snapshot.
2. Open **Reviewers** and create a link for each person. Check their identity and qualifications separately. Send each link privately. Replyline never sends invitations. Anyone holding the link can vote under that name. Never send the full panel link.
3. Each reviewer sees just the prepared question, replies and their own feedback. Model names and other people's votes stay hidden. **Not sure** records uncertainty. **Flag risk** requires an explanation and blocks approval. Either action replaces that person's ratings for the case. Reviewers can edit their votes in **Reviewed** while a case is open.
4. Open **Cases** to compare votes, read comments and filter for flags, doubts and disagreements. Wait for the appropriate specialists. **Approve review** chooses one person's complete assessment. **Exclude case** leaves the case out. Both decisions are final and stop voting. If a flagged case needs a different answer, prepare a revised copy in a new round.

The private link is displayed once, expires after 30 days and requires JavaScript to sign in. Use HTTPS. **New link** replaces the previous link immediately, including existing sessions. **Revoke** ends access and retains the person's votes. Signing out clears only that browser's session. Shared snapshots remain separate from the original messages and votes. Turning off bot reply review stops new selections from that source. Revoke links to stop access to existing rounds.

After closing a case, expand **Export approved reviews** for the round's command.

```sh
replyline -t shop feedback export approved --round <round-id> -o reviews.json
```

Only explicitly selected reviews appear in this export. It omits reviewer names and notes. The usual preference rules apply to the prepared text. A single good or bad rating has no alternative reply to pair with it. Review the exported material before use. No votes automatically change a deployed model or start training.
