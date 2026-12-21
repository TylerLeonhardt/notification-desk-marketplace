# Notification desk

Triage your GitHub notification inbox with rules you control, then finish the job in a canvas:

- **Swipe:** a deck of threads triage proposes to mark Done. Swipe right for Done, left for Keep, then send the decisions back to Copilot. Nothing is deleted until you send them.
- **CODENOTIFY:** for repositories whose bot posts CODENOTIFY ownership comments, an area-by-area digest of pull requests touching code you own, with **Mark caught up** and per-PR Done.
- **Rule Suggestions:** rules triage proposes from what you keep marking Done. **Add rule** adopts one; nothing changes without that click.
- **Run triage now:** starts the optional scheduled automation.

## What's in the plugin

| Part | Path |
| --- | --- |
| Notifications desk canvas (`notification-desk`) | [com.github.copilot/extensions/notification-desk](com.github.copilot/extensions/notification-desk/) |
| `notification-triage` skill | [skills/notification-triage](skills/notification-triage/) |
| Starter rules | [skills/notification-triage/RULES.template.md](skills/notification-triage/RULES.template.md) |
| Opt-in automation template | [skills/notification-triage/references/automation-template.md](skills/notification-triage/references/automation-template.md) |

## Requirements

- [GitHub CLI](https://cli.github.com/) signed in (`gh auth status`) with access to your notifications
- `python3` 3.10 or newer, and `jq`

## Get started

1. Install the plugin from the [marketplace](../../README.md#install).
2. In a chat, ask **"triage my notifications"**. The first run creates your data directory and copies the starter rules into it.
3. Open the **Notifications** canvas in a session you keep pinned, and work through the deck.
4. Optional: ask **"set up scheduled notification triage"** to create the `GH Notification Triager` automation from the [template](skills/notification-triage/references/automation-template.md). It is never created for you.

## Your rules and data

Your rules and history live outside the plugin, so updates never replace them:

| What | Where |
| --- | --- |
| `RULES.md`, the triage cache, and the Done ledger | `$NOTIFICATION_TRIAGE_DIR`, default `~/.copilot/notification-triage` |
| Swipe decisions, digests, and desk state | `~/.copilot/extension-data/` |

The starter rules are conservative. Triage marks a thread Done without asking only for a closed, unmerged pull request with nothing addressed to you (`AUTO-002`), or for the CODENOTIFY actions you take on the desk. Everything else is a candidate you confirm, or is kept. Add rules from the **Rule Suggestions** tab, or edit `RULES.md` and increment its `Rules version`.

| Setting | Default | Purpose |
| --- | --- | --- |
| `NOTIFICATION_TRIAGE_DIR` | `~/.copilot/notification-triage` | Where `RULES.md` and `cache/` live |
| `NOTIFICATION_TRIAGE_CODENOTIFY_BOT` | `vs-code-engineering[bot]` | The bot whose comments carry CODENOTIFY `### @<login>` sections |

## Moving from a local copy

If you already run the desk from `~/.copilot/extensions/notification-desk` with the skill in `~/.agents/skills/notification-triage`:

1. Remove or rename the local `~/.copilot/extensions/notification-desk` folder, so the plugin's canvas is the only one with the `notification-desk` ID.
2. Keep your rules and history: either copy `RULES.md` and `cache/` into `~/.copilot/notification-triage`, or set `NOTIFICATION_TRIAGE_DIR` to the old skill folder.
3. Remove the old skill folders, so only the plugin's `notification-triage` skill loads.

Swipe decisions and digests in `~/.copilot/extension-data/` carry over unchanged.
