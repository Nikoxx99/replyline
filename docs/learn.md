# Turn corrections into tested answers

Open **Learn** in the private panel. **Patterns** groups similar mistakes by words they share and lists missed goals by reason. Open **Propose** to inspect up to five similar cases. The count is the number of cases in the group. Similar wording can hide different problems, so check the examples before choosing one answer.

Patterns with a proposal show its latest status. Select the status to open the proposal or the pattern title to review the cases and suggest a different correction. The count includes cases your team has reviewed.

1. Use a general test question. Edit the suggested answer so it works for any customer. For a missed goal, supply both fields. A cancellation or a missed appointment alone cannot tell you what the agent should have said.
2. Choose a short **Required phrase** that carries the important fact, such as `Monday`. By default Learn suggests the first sentence, up to 160 characters. Check permission, accuracy and privacy before saving the draft.
3. Select **Run check**. Read the test reply. If the agent hands off, misses the phrase or gives an incomplete reply, edit the draft and run the check again. Editing clears the previous result. **Reject** closes a proposal without changing the agent.
4. Approve the reply and select **Publish**. This adds one knowledge document and one regression case together. A question already used as an active document title or test question requires a different question or a manual update to the existing entry.
5. Run **Evals** to check that retrieval finds the document and that the bot still answers correctly after future changes.

The preview uses the configured model, business instructions, current knowledge and proposed document. It always includes the draft in context. It does not exercise retrieval of the new document, tools, channels or conversation history. Model and embedding calls count toward the workspace's AI budget. Saving a draft never calls the model. Publication requires a passing check and explicit approval.

## Sources and privacy

- **[Feedback](feedback.md)** supplies up to 500 recent rated cases. Learn uses rewrites and, in a comparison with a rejected reply, the preferred reply. A rejected comparison without a replacement can still supply a question. For bot feedback, enable reply review first. Learn uses the correction alone, so write a fictional question. The counter for missing rewrites links back to the reviewed replies.
- **Review rounds** take precedence over the original rating. Learn considers up to 500 approved cases using the selected specialist's ratings and prepared examples. Open and excluded cases do not contribute their original rating. Repeated approvals for a case count once.
- **Outcomes** supplies up to 100 groups from the last 30 days. Follow a Learn link from Outcomes to work with the report's selected period. The group gives the goal, reason and count.
- Learn does not read customer transcripts, reviewer names or notes. It filters common identifiers and skips masked fields. Names and sensitive facts can still escape automatic detection. Use fictional comparisons and de-identified review material. Never include personal details in a correction, goal or proposal.
- Proposals and check results stay in the workspace. Published documents and eval cases follow the usual configuration export rules. Nothing is submitted for training.

## CLI

Run `replyline db migrate` after upgrading. Use the pattern ID from the first command and the proposal ID returned by the second.

```sh
replyline -t shop learn patterns --json
replyline -t shop learn propose <pattern> --question "When does shipping start?" --answer "Shipping starts on Monday." --include Monday --reviewed
replyline -t shop learn check <id>
replyline -t shop learn show <id> --json
replyline -t shop learn publish <id> --approve --revision 2
replyline -t shop eval run
```

`--reviewed` confirms that a person checked privacy, permission and accuracy. `--approve` confirms the test reply. Use the latest revision from `show` to guard against concurrent edits. Identical proposals return the existing record, including its decision. Repeated publication leaves the original document and test intact.

```sh
replyline -t shop learn list
replyline -t shop learn edit <id> --answer "Shipping starts every Monday." --include Monday --reviewed
replyline -t shop learn reject <id>
```

Every command accepts `--json`. A failed check returns its reasons and exits with status 1.
