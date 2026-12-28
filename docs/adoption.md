# Measuring adoption

Registry downloads include automated traffic. Count completed runs, returning workspaces and confirmed outcomes separately. Replyline has no default collection endpoint and sends no usage reports in the background.

## Local tools

Set `REPLYLINE_ACTIVITY_FILE` to a writable path outside the repository before using Check or Studio. Each completed Check run (including a failed assertion), Studio start or headless export appends a UTC date and command name. The journal contains no arguments, test content, pass/fail results or URLs. Unset the variable to stop recording. You manage retention of the file.

```sh
export REPLYLINE_ACTIVITY_FILE="$HOME/.replyline-activity"
replyline studio ./help --headless --out draft.json
replyline adoption report
```

## Connected agents

```sh
replyline adoption report --tenant shop
```

The report covers today and the preceding 27 UTC dates. Local tool totals and the selected tenant's activity are separate. Pass the tenant explicitly to include it. The workspace ID is a stable pseudonym derived from its database UUID. The report includes the CLI version, window, distinct conversations with a reply or handoff, active calendar weeks starting on Mondays, current successful goal records updated during the window, and feedback entries reviewed in it. A workspace active during two distinct weeks is a returning workspace. A single operator may own many workspaces and test traffic counts too.

## Optional sharing

```sh
replyline adoption share --tenant shop
export REPLYLINE_ADOPTION_URL=https://metrics.example.org/replyline
replyline adoption share --tenant shop --send
```

The first command previews the JSON. The last prints a fresh report and POSTs those bytes once to the HTTPS receiver you configure. Reports have no customer text, business names or credentials. Your receiver can see the sender's IP and link reports for the same workspace. Use a trusted endpoint and store one snapshot per workspace and window, since successive reports overlap. Keep internal and demo installations separate when measuring external use.
