# Scheduled triage automation (opt-in)

The Notifications desk works without an automation: ask "triage my notifications" in any chat. A scheduled automation keeps the desk fresh and makes the desk's **Run triage now** button work. Nothing is scheduled until the user asks for it.

## Create it

Only when the user asks for scheduled triage:

1. Call `listAutomations`. If an automation named `GH Notification Triager` already exists, show it and offer to update it instead of creating a second one.
2. Confirm the schedule with the user. Suggest daily at 08:00 local time.
3. Call `configureAutomation` with the values below. The name must be exactly `GH Notification Triager`: the desk's **Run triage now** button looks it up by name.

| Field | Value |
| --- | --- |
| `name` | `GH Notification Triager` |
| `schedule` | `{ "interval": "daily", "scheduleHour": 8, "scheduleMinute": 0 }`, or what the user chose |
| `target` | `{ "kind": "quickChat" }` on the local Agent Host, so each run starts in a fresh chat that is not tied to a repository |
| `prompt` | The prompt below, unchanged |

The run needs `gh` and `python3`, and must be able to run them without stopping for approval, because nobody watches a scheduled run. Pick an approval mode with the user, for example by setting `sessionTemplate.config` to auto-approve. The run deletes only `auto_done` matches; every other Done still waits for the user on the desk.

## Prompt

```text
Run the /notification-triage skill with --all. Follow the skill's complete workflow, including cache reuse and its standing auto-Done policy, through step 10.

This run feeds the Notifications desk, a canvas the user keeps open in a separate pinned session. Publish the swipe deck and CODENOTIFY digest as the skill's "Publishing to the desk" section describes. Do not open any canvas, and do not wait for or ask for confirmation: the user confirms deletions from the desk. Delete nothing beyond the auto_done matches.

End with a short report: the run timestamp, the auto-Done list with links, counts of upheld candidates, reviewer overrides and kept threads, what was published to the desk (deck size, digest repos and new or updated PRs), any publishing failure, and a link to the rule suggestions.
```

## Turn it off

Disable or delete the automation from the Automations view, or ask the agent to call `configureAutomation` with `enabled: false`. The desk and the rules stay as they are.
