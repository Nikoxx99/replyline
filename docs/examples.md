# Review examples

Use **Examples** in the tenant panel to build two independent sets of customer messages and ideal replies. Nothing runs automatically. Approval never calls a model, starts training, changes an agent's answers or publishes an FAQ.

## Choose a source

- **New example** lets a reviewer write a fictional or de-identified exchange, including a case from a channel outside Replyline.
- **Find examples** checks the latest 2,000 messages already stored for this tenant. Only collect material the tenant is allowed to process. A customer message must be immediately followed by a human reply in the same conversation within 24 hours. The minimum lengths are 10 and 20 characters respectively. Both need text and may contain up to 2,000 characters. Short messages, fragmented exchanges and voice-only conversations may require manual review outside the queue.
- For Chatwoot history, use a personal access token from **Profile settings** with access to the selected conversations. Pass the tenant's Chatwoot server explicitly with `--url` and supply the token on standard input or through `CHATWOOT_API_TOKEN` for this command only. The token is never stored. The same options work with `faq learn --from-chatwoot`. Without `--url`, only the configured bot credential is used, which standard Chatwoot installations reject for history. Repeat `--chatwoot` for up to 100 conversations. This reads the message page returned by Chatwoot, which may only include recent messages. It skips notes and activity. Bots, unknown authors, failed messages and attachments interrupt a pair. Nothing is sent back to Chatwoot.
- To import from other channels, prepare a UTF-8 JSON array of up to 1,000 pairs. Use a stable anonymous thread reference, unique across imports within this tenant, to keep related exchanges together. Leave out contact IDs and original transcripts.

```json
[
  {
    "thread": "sample-a",
    "question": "Can I move my appointment to Friday?",
    "answer": "Which time on Friday works for you? I can send a request to reception."
  }
]
```

Run a dry run first to see counts without saving any pairs. Remove `--dry-run` to queue them.

```sh
replyline -t demo examples collect --dry-run --json
replyline -t demo examples collect --url https://chat.example.com --chatwoot 42 --chatwoot 57 --dry-run
replyline -t demo examples import pairs.json --dry-run
```

## Review and export

Open **To review**. Search for a phrase and edit both sides to remove identifying details, correct errors and make the exchange understandable without previous messages. Verify permission and accuracy before approval. Choose **Use for evaluation** for independent test cases, **Use for training** for teaching examples or **Reject** to discard the text. Reject advertising, unsupported claims and replies that depend on private records. Have the appropriate expert review sensitive topics.

Common links, email addresses and long numbers are masked locally. This is partial protection. Names, medical details and other identifying information can remain. Pending and approved text is stored in the tenant database and visible to people with the panel link. Restrict database, panel, backup and export access. Rejection clears the example text and retains a fingerprint to prevent reimport. It leaves the original conversation untouched.

The first approval fixes the set for subsequent examples with the same thread reference. Normalized duplicate pairs are skipped, and an approved question cannot appear twice. Check for paraphrases and related conversations across sources before using either set. Anonymous imports without a thread cannot be grouped.

```sh
replyline -t demo examples list --status pending --search Friday --json
replyline -t demo examples review <id> evaluation --checked
replyline -t demo examples review <id> rejected
replyline -t demo examples export training -o training.json
replyline -t demo examples export evaluation -o evaluation.json
```

Each export contains only approved question and answer text. Output files must be new. Without `-o`, the CLI writes to standard output. Keep exports out of logs and source control. These independent reference pairs are separate from automated eval cases with assertions.
