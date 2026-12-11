# usage-stats

A Claude Code mod that opens a "Usage stats" pane on every new session, showing
a block of local usage stats read from your own Claude Code session logs:
Sessions, Messages, Total tokens, Active days, Peak hour, Favorite model, and
a small activity heatmap for the last 70 days. The first load does a one-time
background scan of `~/.claude/projects/*.jsonl`; later sessions only read the
bytes appended since, so they open instantly. Reopen the pane any time with
`/usage-stats`. All data stays local: nothing is sent anywhere.

## Install

At the prompt of a terminal session:

```
/plugin install usage-stats --marketplace kittycat8126/usage-stats
```

From a shell:

```
claude plugin install usage-stats --marketplace kittycat8126/usage-stats
```

In the desktop app: click + next to the prompt box, then Plugins, Add
marketplace with `kittycat8126/usage-stats`, then Add plugin.
