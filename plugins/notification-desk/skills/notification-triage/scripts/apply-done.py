#!/usr/bin/env python3
"""Mark notification threads Done with every pre-delete check the triage workflow requires.

Usage:
  apply-done.py --method auto      [--run <ts>] [--dry-run] <id> [<id> ...]
  apply-done.py --method confirmed [--run <ts>] [--dry-run] <id> [<id> ...]
  apply-done.py --method caught-up --repo <owner/name> [--dry-run] <id> [<id> ...]
  apply-done.py --method skipped   --repo <owner/name> [--dry-run] <id> [<id> ...]
  apply-done.py --method dismissed --repo <owner/name> [--dry-run] <id> [<id> ...]

For each requested ID this script:
  1. Loads the evidence for the method. `auto` and `confirmed` load the run's classified snapshot
     and reject it if its rules version is not current. `caught-up`, `skipped`, and `dismissed`
     load the CODENOTIFY digest canvas's digest and state for the repo and reject a digest built
     under other rules.
  2. Checks eligibility for the method:
       auto       -> the record's action is auto_done
       confirmed  -> the record is an upheld, reviewed candidate listed in the run's pending file
       caught-up  -> AUTO-025: a merged PR in areas the user marked caught up, with no mention
       skipped    -> AUTO-026: an open PR the user marked Not worth engaging
       dismissed  -> AUTO-025M: a caught-up merged PR the user marked Done on its own row
  3. Skips IDs already in the ledger with no activity after their actioned_at time.
  4. Fetches the live notification thread and blocks it if GitHub reports activity newer than
     the snapshot, or if the fetch fails. A thread GitHub no longer has (404) is reported as
     already gone, and nothing is deleted or written to the ledger. Comparing the issue's updated_at value is wrong because locks, labels, and
     milestones change it without notifying anyone.
  5. Sends DELETE /notifications/threads/{id} and appends each success to the ledger right away.
  6. Confirms that no deleted ID still appears in the default unread inbox listing. A Done thread
     still appears in all=true listings and still resolves at GET /notifications/threads/{id},
     so those cannot prove the deletion.

Exit status: 0 when every ID is deleted, was already Done, or no longer exists; 1 when any ID is blocked, fails, or
remains listed; 2 when the run cannot be loaded.
"""

import argparse
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

from triage_cache import (
    append_ledger_row,
    current_rules_version,
    load_actioned_times,
    load_codenotify_digest,
    load_pending_ids,
    load_snapshot,
    parse_timestamp,
    resolve_run,
    utc_now,
)



@dataclass(frozen=True)
class Decision:
    notification_id: str
    status: str  # "eligible", "skip", or "blocked"
    detail: str


def check_eligibility(
    notification_id: str,
    record: dict[str, object] | None,
    method: str,
    pending_ids: set[str],
    actioned_at: object,
) -> Decision:
    """Apply the snapshot, review, and ledger checks that need no network access."""
    if record is None:
        return Decision(notification_id, "blocked", "not in this run's classified snapshot")

    if method in DIGEST_METHODS:
        if record.get("action") != "auto_done":
            return Decision(notification_id, "blocked", str(record.get("why")))
    elif method == "auto":
        if record.get("action") != "auto_done":
            return Decision(
                notification_id, "blocked", f"action is {record.get('action')!r}, not 'auto_done'"
            )
    else:
        if record.get("action") != "candidate":
            return Decision(
                notification_id, "blocked", f"action is {record.get('action')!r}, not 'candidate'"
            )
        if record.get("reviewed") is not True or record.get("review_verdict") != "uphold":
            return Decision(
                notification_id,
                "blocked",
                f"not an upheld review (reviewed={record.get('reviewed')!r}, "
                f"review_verdict={record.get('review_verdict')!r})",
            )
        if notification_id not in pending_ids:
            return Decision(notification_id, "blocked", "not listed in the run's pending file")

    if actioned_at is not None:
        updated_at = parse_timestamp(str(record.get("updated_at")))
        if updated_at <= actioned_at:
            return Decision(notification_id, "skip", "already Done in the ledger with no newer activity")
        return Decision(notification_id, "eligible", "resurfaced after its ledger entry because of newer activity")
    return Decision(notification_id, "eligible", "")


def check_live_activity(
    snapshot_updated_at: str, live_thread: dict[str, object] | None, fetch_error: str = ""
) -> str | None:
    """Return a blocking reason when the live thread has changed since the snapshot."""
    if live_thread is None:
        return f"could not fetch the live notification thread ({fetch_error or 'unknown error'})"
    live_updated_at = str(live_thread.get("updated_at") or "")
    if not live_updated_at:
        return "live notification thread has no updated_at"
    if parse_timestamp(live_updated_at) > parse_timestamp(snapshot_updated_at):
        return (
            f"new activity since the snapshot (snapshot {snapshot_updated_at}, live "
            f"{live_updated_at}); triage it again"
        )
    return None


def settle_live(
    decision: Decision, snapshot_updated_at: str, live_thread: dict[str, object] | None, fetch_error: str
) -> Decision:
    """Re-judge an eligible ID against its live thread."""
    nid = decision.notification_id
    if live_thread is None and "(HTTP 404)" in fetch_error:
        # GitHub drops old notifications, so there is nothing left to delete or to miss.
        return Decision(nid, "skip", "the notification no longer exists on GitHub")
    blocked = check_live_activity(snapshot_updated_at, live_thread, fetch_error)
    return Decision(nid, "blocked", blocked) if blocked else decision


def gh_api(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["gh", "api", *args], capture_output=True, text=True)


def fetch_thread(notification_id: str) -> tuple[dict[str, object] | None, str]:
    result = gh_api(f"/notifications/threads/{notification_id}")
    if result.returncode != 0:
        error_lines = (result.stderr or result.stdout).strip().splitlines()
        return None, error_lines[0] if error_lines else f"gh exited {result.returncode}"
    try:
        return json.loads(result.stdout), ""
    except json.JSONDecodeError:
        return None, "invalid JSON from GitHub"


def delete_thread(notification_id: str) -> bool:
    return gh_api("-X", "DELETE", f"/notifications/threads/{notification_id}").returncode == 0


def list_unread_ids() -> set[str] | None:
    result = gh_api("notifications?per_page=100", "--paginate", "--jq", ".[].id")
    if result.returncode != 0:
        return None
    return set(result.stdout.split())


def ledger_reason(record: dict[str, object]) -> str:
    return f"{record.get('rule_id')}: {record.get('why')}"


def caught_up_gap(pr: dict, state: dict) -> str | None:
    """Why a PR is not a merged PR in areas the user has caught up on, or None when it is."""
    areas = pr.get("areas") or []
    if pr.get("state") != "merged":
        return f"PR is {pr.get('state')}, not merged"
    if not pr.get("myFiles") or not areas:
        return "digest lists no owned files or areas for this PR"
    caught_up = state.get("caughtUp", {})
    missing = [a for a in areas if pr["number"] not in (caught_up.get(a) or {}).get("prs", [])]
    if missing:
        return f"area(s) not caught up for this PR: {', '.join(missing)}"
    return None


def caught_up_rule(pr: dict, state: dict) -> tuple[str, str | None, str]:
    keep = caught_up_gap(pr, state)
    if keep is None and pr.get("mentionsMe") is not False:
        keep = "a human mentions you on this PR, or that is unproved"
    return "AUTO-025", keep, f"merged; caught up on {', '.join(pr.get('areas') or [])} in the CODENOTIFY digest"


def skipped_rule(pr: dict, state: dict) -> tuple[str, str | None, str]:
    keep = None
    if pr.get("state") != "open":
        keep = f"PR is {pr.get('state')}, not open"
    elif str(pr["number"]) not in state.get("skipped", {}):
        keep = "not marked Not worth engaging in the canvas"
    return "AUTO-026", keep, "open; you chose Not worth engaging in the CODENOTIFY digest"


def dismissed_rule(pr: dict, state: dict) -> tuple[str, str | None, str]:
    keep = caught_up_gap(pr, state)
    if keep is None:
        dismissed_at = state.get("dismissed", {}).get(str(pr["number"]))
        if not dismissed_at:
            keep = "not marked Done on its own row in the canvas"
        elif parse_timestamp(dismissed_at) < parse_timestamp(pr["notificationUpdatedAt"]):
            # The user decided before the activity the digest now shows.
            keep = "marked Done before its latest activity; decide again"
    return "AUTO-025M", keep, "merged; you marked it Done on its own row in the CODENOTIFY digest"


# Each returns (rule ID, reason to keep or None, reason it is Done).
DIGEST_RULES = {"caught-up": caught_up_rule, "skipped": skipped_rule, "dismissed": dismissed_rule}
DIGEST_METHODS = tuple(DIGEST_RULES)


def digest_records(repo: str, method: str) -> list[dict[str, object]]:
    """Builds per-notification records for AUTO-025/AUTO-026/AUTO-025M from the canvas digest and state."""
    digest, state = load_codenotify_digest(repo)
    if digest.get("rulesVersion") != current_rules_version():
        raise RuntimeError(
            f"The {repo} digest was built under rules v{digest.get('rulesVersion')}, but current rules "
            f"are v{current_rules_version()}. Rebuild the digest."
        )
    records = []
    for pr in digest["prs"].values():
        rule_id, keep, why = DIGEST_RULES[method](pr, state)
        records.append({
            "id": pr["notificationId"],
            "repo": repo,
            "number": pr["number"],
            "updated_at": pr["notificationUpdatedAt"],
            "rule_id": rule_id,
            "action": "keep" if keep else "auto_done",
            "why": keep or why,
        })
    return records


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--method", choices=("auto", "confirmed", *DIGEST_METHODS), required=True)
    parser.add_argument("--run", help="Run timestamp; defaults to latest-classified-pointer.txt")
    parser.add_argument("--repo", help="owner/name of the CODENOTIFY digest (caught-up, skipped, and dismissed only)")
    parser.add_argument("--dry-run", action="store_true", help="Run every check without deleting")
    parser.add_argument("--json", action="store_true", help="Also print one JSON result line per ID")
    parser.add_argument("ids", nargs="+", help="Notification thread IDs")
    args = parser.parse_args()
    if (args.method in DIGEST_METHODS) != bool(args.repo):
        parser.error("--repo is required for caught-up, skipped, and dismissed, and only valid for them")
    if args.method in DIGEST_METHODS and args.run:
        parser.error("--run does not apply to caught-up, skipped, or dismissed")
    return args


def main() -> int:
    args = parse_args()
    requested = list(dict.fromkeys(args.ids))
    try:
        if args.method in DIGEST_METHODS:
            timestamp = f"digest:{args.repo}"
            records = digest_records(args.repo, args.method)
        else:
            timestamp = resolve_run(args.run)
            _, records = load_snapshot(timestamp)
        pending_ids = load_pending_ids(timestamp) if args.method == "confirmed" else set()
    except (OSError, RuntimeError, ValueError, KeyError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 2

    by_id = {str(record["id"]): record for record in records}
    actioned_times = load_actioned_times()
    decisions = [
        check_eligibility(nid, by_id.get(nid), args.method, pending_ids, actioned_times.get(nid))
        for nid in requested
    ]

    eligible = [decision for decision in decisions if decision.status == "eligible"]
    with ThreadPoolExecutor(max_workers=8) as pool:
        live_threads = dict(zip(
            (decision.notification_id for decision in eligible),
            pool.map(fetch_thread, (decision.notification_id for decision in eligible)),
        ))
    final: dict[str, Decision] = {decision.notification_id: decision for decision in decisions}
    for decision in eligible:
        nid = decision.notification_id
        final[nid] = settle_live(decision, str(by_id[nid].get("updated_at")), *live_threads[nid])

    print(f"run: {timestamp}  method: {args.method}{'  (dry run)' if args.dry_run else ''}")
    ledger_method = "auto" if args.method in DIGEST_METHODS else args.method
    results: dict[str, dict[str, str]] = {}
    deleted: list[str] = []
    failed: list[str] = []
    for nid in requested:
        decision = final[nid]
        record = by_id.get(nid) or {}
        label = f"{record.get('repo', '?')}#{record.get('number', '?')}"
        if decision.status != "eligible":
            print(f"{decision.status}: {nid} {label} — {decision.detail}")
            results[nid] = {"status": decision.status, "detail": decision.detail}
            continue
        if args.dry_run:
            print(f"would delete: {nid} {label}{' — ' + decision.detail if decision.detail else ''}")
            results[nid] = {"status": "would_delete", "detail": decision.detail}
            continue
        if delete_thread(nid):
            append_ledger_row(nid, utc_now(), ledger_method, ledger_reason(record))
            deleted.append(nid)
            print(f"done: {nid} {label}")
            results[nid] = {"status": "done", "detail": ""}
        else:
            failed.append(nid)
            print(f"FAILED: {nid} {label} — DELETE request failed")
            results[nid] = {"status": "failed", "detail": "DELETE request failed"}

    still_listed: list[str] = []
    verify_note = "skipped"
    if deleted:
        unread = list_unread_ids()
        if unread is None:
            verify_note = "could not list the unread inbox"
        else:
            still_listed = sorted(set(deleted) & unread)
            verify_note = "ok" if not still_listed else f"still listed: {' '.join(still_listed)}"
            for nid in still_listed:
                results[nid] = {"status": "still_listed", "detail": "still in the unread inbox after DELETE"}

    counts = {status: sum(1 for d in final.values() if d.status == status) for status in ("skip", "blocked")}
    summary = {
        "run": timestamp,
        "method": args.method,
        "dry_run": args.dry_run,
        "requested": len(requested),
        "deleted": len(deleted),
        "already_done": counts["skip"],
        "blocked": counts["blocked"],
        "failed": len(failed),
        "unread_verification": verify_note,
    }
    print("---")
    print("summary: " + json.dumps(summary))
    if args.json:
        print("results: " + json.dumps(results))
    healthy = not failed and not counts["blocked"] and not still_listed and verify_note != "could not list the unread inbox"
    return 0 if healthy else 1


if __name__ == "__main__":
    sys.exit(main())
