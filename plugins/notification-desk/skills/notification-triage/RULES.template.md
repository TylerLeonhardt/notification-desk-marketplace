# Notification rules

This file is the source of truth for notification decisions. Each rule has a stable ID, an action, match conditions, and safety checks.

These are the starter rules bundled with the Notifications desk plugin. They are deliberately conservative: the only rules that mark threads Done without confirmation are `AUTO-002` and the CODENOTIFY rules. Grow them by approving proposals on the desk's **Rule Suggestions** tab, or edit this file by hand and increment `Rules version` with every change.

Rules version: `1`

## Actions

- `auto_done`: mark the thread Done without confirmation under the user's standing authorization.
- `candidate`: suggest marking the thread Done and wait for confirmation.
- `keep`: leave the thread in the inbox.

## CODENOTIFY

`KEEP-006`, `AUTO-025`, `AUTO-026`, `AUTO-025M`, and `AUTO-029` apply only to repositories where a bot posts CODENOTIFY ownership comments with a `### @<login>` section per owner. The enricher reads the bot named by `NOTIFICATION_TRIAGE_CODENOTIFY_BOT` (default `vs-code-engineering[bot]`). Without such a bot these rules never match.

## Evaluation

1. Suppress a thread recorded in `cache/actioned-done-ids.tsv` only when it has no activity newer than its `actioned_at` timestamp. Re-evaluate fresh activity on a previously actioned thread.
2. Evaluate `AUTO-029`, then protected rule `KEEP-006`. A `KEEP-006` match ends evaluation and blocks automatic removal by every rule except `AUTO-025`, `AUTO-026`, and `AUTO-025M`, which the CODENOTIFY digest canvas applies outside triage runs.
3. Evaluate any additional `AUTO` rules you have added. A rule matches only when every condition is proved.
4. Evaluate `KEEP-001` through `KEEP-004`. A match ends evaluation and blocks all later automatic and candidate rules.
5. Evaluate `AUTO-002`.
6. Evaluate the `CANDIDATE` rules.
7. If no rule matches, use `KEEP-005`.

Record `rules_version`, `rule_id`, `action`, and a short `why` for every classified thread. A thread may match several candidate rules; use the most specific rule ID and mention useful secondary signals in `why`.

## Automatic removal

### AUTO-002: closed unmerged pull request

Action: `auto_done`

Match when `type=PullRequest`, `state=closed`, `merged=false`, and no follow-up is addressed to the user. A directed follow-up or an unanswered request on the user's own pull request blocks this rule.

On a match, call `DELETE /notifications/threads/{thread_id}` through the deletion script. Append the thread to the ledger with method `auto`.


## Removal candidates

### CANDIDATE-001: merged pull request

Action: `candidate`

Match when `type=PullRequest`, `merged=true`, and the latest comment is not addressed to the user.

### CANDIDATE-003: pull request pending automatic merge

Action: `candidate`

Match when `type=PullRequest`, `state=open`, `auto_merge=true`, and no follow-up is addressed to the user.

### CANDIDATE-004: closed issue

Action: `candidate`

Match when `type=Issue`, `state=closed`, and no follow-up is addressed to the user.

### CANDIDATE-005: bot-only latest comment

Action: `candidate`

Match when `latest_comment_author_type=Bot` and the comment asks nothing of the user.

### CANDIDATE-006: status-only notification

Action: `candidate`

Match `reason=ci_activity`, `type=CheckSuite`, or a subscribed `Release` notification with no mention.

### CANDIDATE-007: closed unmerged pull request with a request the close made moot

Action: `candidate`

`AUTO-002` leaves a closed unmerged pull request in the inbox when a follow-up is addressed to the user. When that follow-up was written before the pull request closed, there is nothing left to answer it on.

Match when all of the following hold:

1. `type=PullRequest`, `state=closed`, `merged=false`, and `subject_author` is not the authenticated user.
2. `AUTO-002` did not match because a follow-up is addressed to the user.
3. The live timeline has a `closed` event, and no `reopened` event follows the newest one.
4. Every comment, review body, and review comment that mentions the user or asks them for something was created before that close. The pull request body counts as before the close.
5. Nothing after the close is addressed to the user.

Record who closed the pull request and when in `why`. A CODENOTIFY notice does not block this rule, because `KEEP-006` excludes closed unmerged pull requests.

The user's own pull request, anything addressed to the user after the close, a closing note that moves the request elsewhere, a close that cannot be dated, an incomplete page, or an API error keeps the thread under `KEEP-005`.


Evaluate this rule with the other candidate rules, after `AUTO-002`.
## Keep rules

### KEEP-006: CODENOTIFY ownership notice

Action: `keep`

Match when any of the following holds, except when `type=PullRequest`, `state=closed`, and `merged=false`:

1. `code_notify_me=true`: an issue comment from the CODENOTIFY bot with a `CODENOTIFY` heading has a `### @<authenticated user>` section.
2. `code_notify_unparsed=true`: `CODENOTIFY` appears somewhere other than an issue comment from the CODENOTIFY bot, such as a human comment, review body, or review comment.
3. `code_notify_history` or `code_notify` is true, and `code_notify_me_complete` is not `true`.

Never treat an incomplete history scan as proof that CODENOTIFY is absent or names only other people.

This is a protected Keep rule for open and merged pull requests. It records that someone touched code owned by the user. Triage never marks a matching thread Done and never proposes it as a removal candidate. The user clears these through the CODENOTIFY digest canvas, which applies `AUTO-025`, `AUTO-026`, and `AUTO-025M`. `AUTO-002` takes precedence when the pull request closes without merging.

A thread whose CODENOTIFY notices name only other people (`code_notify_me=false`, `code_notify_unparsed=false`, `code_notify_me_complete=true`) does not match. It continues to `KEEP-001` through `KEEP-004` and the candidate rules, because the user was subscribed for another reason. The `AUTO-*` rules that require `code_notify_history=false` still fail for it, so it can only become a confirmed candidate.

### AUTO-025: merged pull request in a caught-up CODENOTIFY area

Action: `auto_done`. Applied only by the CODENOTIFY digest canvas through `apply-done.py --method caught-up`, never during a triage run.

The user read the digest summary for an area they own and marked it caught up. Merged changes in that area need no further attention unless new activity arrives.

Match only when all conditions are proved:

1. The canvas digest for the repository has `rulesVersion` equal to the current rules version.
2. The digest lists the pull request as merged, maps this notification ID to it, and lists at least one owned file for it.
3. Every area the pull request maps to is marked caught up in the canvas state, and each of those entries lists this pull request.
4. The digest records `mentionsMe=false`: no human-authored issue comment, review, review comment, or pull request body mentions the authenticated user.
5. The live notification thread's `updated_at` is not newer than the digest's recorded `notificationUpdatedAt`. Activity after the digest was built means the user has not seen it.

A missing, corrupt, or outdated digest or state file, a fetch error, or any unproved condition fails this rule. Append matches to the ledger with method `auto`. A later comment or commit makes the thread newer than `actioned_at`, so evaluation step 1 returns it to triage, where `KEEP-006` keeps it.

### AUTO-026: open pull request the user chose not to engage with

Action: `auto_done`. Applied only by the CODENOTIFY digest canvas through `apply-done.py --method skipped`, never during a triage run.

The user read the canvas summary of an open pull request in an area they own and chose **Not worth engaging**.

Match only when all conditions are proved:

1. The canvas digest for the repository has `rulesVersion` equal to the current rules version.
2. The digest lists the pull request as open and maps this notification ID to it.
3. The canvas state records this pull request as skipped.
4. The live notification thread's `updated_at` is not newer than the digest's recorded `notificationUpdatedAt`.

This rule intentionally overrides `KEEP-001` through `KEEP-004` and `KEEP-006`, because the user made an explicit, per-item decision after reading the summary. The canvas shows review-request, assignment, and mention badges before the user decides. Append matches to the ledger with method `auto`. New activity returns the thread to triage.

### AUTO-025M: merged pull request the user marked Done despite a mention

Action: `auto_done`. Applied only by the CODENOTIFY digest canvas through `apply-done.py --method dismissed`, never during a triage run.

`AUTO-025` leaves a merged pull request in the inbox when a human mentions the user, because marking an area caught up is a bulk action. Here the user saw that pull request's own row, with its "mentions you" badge, and chose **Done** on it.

Match only when all conditions are proved:

1. The canvas digest for the repository has `rulesVersion` equal to the current rules version.
2. The digest lists the pull request as merged, maps this notification ID to it, and lists at least one owned file for it.
3. Every area the pull request maps to is marked caught up in the canvas state, and each of those entries lists this pull request.
4. The canvas state records this pull request as dismissed, at a time not earlier than the digest's recorded `notificationUpdatedAt`. A dismissal older than the activity the digest now shows does not count; the user decides again.
5. The live notification thread's `updated_at` is not newer than the digest's recorded `notificationUpdatedAt`.

This rule intentionally overrides `KEEP-002` and `KEEP-006`, because the user made an explicit, per-item decision with the mention badge showing. A missing, corrupt, or outdated digest or state file, a fetch error, or any unproved condition fails this rule. Append matches to the ledger with method `auto`. New activity returns the thread to triage.

### AUTO-029: CODENOTIFY pull request blocked by merge conflicts

Action: `auto_done`

Someone else's open pull request touches code the user owns, but it cannot merge until its author resolves conflicts. Resolving them requires a push, and a push updates the notification thread, so it returns to the inbox when it can actually change something.

Match only when all conditions are proved:

1. `type=PullRequest`, `state=open`, and `subject_author` is not the authenticated user.
2. `mergeable=false` and `mergeable_state=dirty`. A `null` or other value, such as one GitHub is still computing, fails this rule.
3. `code_notify_me=true`, `code_notify_unparsed=false`, and `code_notify_me_complete=true`.
4. `issue_comments_complete=true`, `review_comments_complete=true`, and `reviews_complete=true`.
5. No human mentions the user anywhere: `human_mentions_me=false` (no `User`-authored issue comment, review comment, or review body contains `@<me>`), `subject_body_mentions_me=false`, and `latest_comment_mentions_me=false`. The CODENOTIFY bot's `### @<me>` heading is not a mention.

Evaluate this rule before `KEEP-006`; it intentionally overrides `KEEP-006` and `KEEP-001`. A review request or assignment on a conflicted pull request waits for the author's fix. Any mention, unproved field, incomplete page, or API error fails this rule and falls through to `KEEP-006`. Append matches to the ledger with method `auto`. The author's conflict-resolving push is newer than `actioned_at`, so evaluation step 1 returns the thread to triage.

### KEEP-001: review or assignment requested

Action: `keep`

Match an open item when `reason=review_requested` or `reason=assign`. A stale request reason does not keep an item after it closes or merges.

### KEEP-002: direct mention or reply

Action: `keep`

Match an open item when `latest_comment_mentions_me=true`, or when the latest comment is clearly addressed to or replying to the user.

### KEEP-003: human asks for action

Action: `keep`

Match an open pull request or issue when the latest human comment asks a question or requests work.

### KEEP-004: response needed on my item

Action: `keep`

Match when all of the following are true:

1. `subject_author` is the authenticated user.
2. The latest comment is from another human.
3. The latest comment asks the user a question or requests work.

If the latest comment is from the authenticated user, the request has already received a response and this rule does not match. Do not infer that every human comment on an authored item needs a response.

### KEEP-005: ambiguous or unmatched

Action: `keep`

Match when evidence is incomplete, the result is ambiguous, or no other rule matches. State why the thread is borderline when applicable.
