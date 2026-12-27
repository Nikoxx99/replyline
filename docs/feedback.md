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
