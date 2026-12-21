# Adversarial candidate review

Every `candidate` decision requires a second review before it can be presented for confirmation.

## Reviewer contract

Use an independent agent context. Give it `RULES.md` in the data directory (see [SKILL.md](SKILL.md#data-directory)), the enriched notification records, and the first-pass classifications. The reviewer must inspect every candidate and try to disprove the removal decision.

For each candidate, record:

- `review_verdict`: `uphold` or `override_keep`
- `review_why`: a short, specific reason

The reviewer may only uphold the candidate or override it to Keep. It may never turn a candidate into `auto_done`, change an existing Keep, or delete a thread.

Override to Keep when:

- The candidate rule does not match the record.
- A Keep rule or safety exception was missed.
- A pull request's comment history contains a CODENOTIFY notice that names the authenticated user, CODENOTIFY text outside a notice from the CODENOTIFY bot, or a CODENOTIFY scan that is incomplete, even when the latest-comment `code_notify` field is false. A complete history whose notices name only other people does not by itself justify an override.
- The available fields suggest a human request, directed follow-up, ownership notice, or unresolved action.
- Evidence is incomplete or ambiguous.

`CANDIDATE-007` is the exception to two of these. A request or mention made before the pull request closed is what the rule expects, and a CODENOTIFY notice on a closed unmerged pull request is not an ownership notice to keep (`KEEP-006` excludes it), so neither justifies an override by itself. Override a `CANDIDATE-007` when anything after the close is addressed to the user, when the closing note moves the request elsewhere, when the pull request was reopened, or when the close cannot be dated.

After review, set `reviewed=true`. For an override, also set `initial_action="candidate"`, change `action` to `"keep"`, and retain the original candidate `rule_id`. Only upheld candidates enter `pending-done-ids-<ts>.txt`.

If the reviewer fails, omits any candidate, or returns an invalid result, treat the affected candidates as Keep. Report reviewer overrides separately from first-pass Keeps.
