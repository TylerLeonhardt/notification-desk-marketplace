# Automatic rule suggester

Run this stage after adversarial candidate review and before presenting the report.

## Purpose

Look for recurring notification patterns that could become safe `auto_done` rules, and show the user where the remaining swipe work comes from. Produce proposals only. Never edit `RULES.md` in the data directory (see [SKILL.md](SKILL.md#data-directory)), delete notifications, or activate a proposal without the user's explicit approval.

## Inputs

Give an independent agent:

- `RULES.md` in the data directory (see [SKILL.md](SKILL.md#data-directory))
- [REVIEW.md](REVIEW.md)
- The current enriched and reviewed classifications
- The current adversarial review results
- Recent classified caches and `actioned-done-ids.tsv` when useful

## Coverage

Account for every upheld candidate. Group the run's upheld candidates by `rule_id`, then split every group of five or more into its recurring patterns (lifecycle state, `state_reason`, `reason`, labels, the latest actor and its type, and who authored the subject). Every pattern with three or more current matches must appear as a proposal with one of these statuses:

- `ready`: meets every requirement below, with no reviewer override matching. The user can approve it as written.
- `needs-evidence`: plausible, but missing a field, a live check, enough examples, or a safe way to exclude a counterexample. Say exactly what would promote it.
- `rejected`: unsafe or not deterministic. Say why in the summary, so the next run does not reconsider it without new evidence.

Re-measure carried proposals from the previous report against this run and keep their IDs.

## Proposal requirements

Each proposal must include:

- A short name and proposed `AUTO` rule ID
- Exact match conditions using GitHub API fields
- Explicit Keep exceptions and evaluation precedence
- Current-run match count
- At least three linked examples when available
- Whether any reviewer override would have matched
- False-positive risks and missing evidence
- A recommendation: `propose`, `needs more evidence`, or `reject`

Prefer deterministic lifecycle and actor signals. Do not suggest a rule that depends only on vague language judgment. Do not propose any pattern that matches a CODENOTIFY notice, a directed human follow-up, an unanswered request, incomplete data, or an adversarial override.

## Output

Write two files for the run:

1. `rule-suggestions-<ts>.md`: the full Markdown report with the evidence above.
2. `rule-suggestions-<ts>.json`: the same proposals in the structure the Notifications desk renders. Validate it with `node ~/.copilot/extensions/notification-desk/cli.mjs check-suggestions <file>` and fix every reported problem.

```json
{
  "format": "notification-rule-suggestions", "version": 1,
  "run": "<ts>", "rulesVersion": 19,
  "summary": "One or two plain sentences: how much of the swipe pile the ready proposals would clear, and what blocks the rest.",
  "candidates": { "total": 219, "byRule": { "CANDIDATE-004": 141, "CANDIDATE-001": 73 } },
  "proposals": [{
    "id": "AUTO-044", "title": "Short plain name", "status": "ready", "origin": "new",
    "summary": "What it clears and why that is safe, in one or two sentences a person can skim.",
    "matches": { "current": 2, "overrides": 0 },
    "buckets": { "CANDIDATE-004": 2 },
    "conditions": ["Exact match conditions using GitHub API fields"],
    "exceptions": ["Keep exceptions"],
    "risks": ["False-positive risks"],
    "evidenceNeeded": ["For needs-evidence: what would promote it. Empty otherwise."],
    "examples": [{ "label": "repo#123", "url": "https://github.com/owner/repo/issues/123", "note": "Why it matches" }]
  }]
}
```

`buckets` counts the current upheld candidates the proposal would clear, by candidate rule. A `ready` proposal must match no reviewer override. Put precedence in `conditions`. When nothing meets the bar, `ready` is simply empty; the other statuses still describe the pile.
