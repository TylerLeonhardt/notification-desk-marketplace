"""Shared readers and writers for the notification-triage cache."""

import json
import os
import re
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path


SKILL_DIR = Path(__file__).resolve().parents[1]
RULES_TEMPLATE = SKILL_DIR / "RULES.template.md"
# RULES.md and the cache live outside the plugin so plugin updates never replace them.
DATA_DIR = Path(
    os.environ.get("NOTIFICATION_TRIAGE_DIR")
    or Path(os.environ.get("COPILOT_HOME") or Path.home() / ".copilot") / "notification-triage"
).expanduser()
CACHE_DIR = DATA_DIR / "cache"
RULES_PATH = DATA_DIR / "RULES.md"
LEDGER_PATH = CACHE_DIR / "actioned-done-ids.tsv"
LEDGER_HEADER = "id\tactioned_at\tmethod\treason"


def ensure_data_dir() -> Path:
    """Creates the data directory and seeds RULES.md from the bundled starter rules on first use."""
    CACHE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not RULES_PATH.exists():
        shutil.copyfile(RULES_TEMPLATE, RULES_PATH)
    return DATA_DIR


def current_rules_version() -> int:
    if not RULES_PATH.exists():
        raise RuntimeError(f"{RULES_PATH} does not exist; run `python3 {Path(__file__).resolve()} where` to create it from the starter rules")
    match = re.search(r"Rules version: `(\d+)`", RULES_PATH.read_text())
    if not match:
        raise RuntimeError(f"Could not read the rules version from {RULES_PATH}")
    return int(match.group(1))


def normalized_rules_version(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def parse_timestamp(value: str) -> datetime:
    for pattern in ("%Y-%m-%dT%H:%M:%SZ", "%Y%m%dT%H%M%SZ"):
        try:
            return datetime.strptime(value, pattern)
        except ValueError:
            continue
    raise ValueError(f"Unsupported timestamp: {value}")


def format_timestamp(value: datetime) -> str:
    return value.strftime("%Y-%m-%dT%H:%M:%SZ")


def utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def resolve_run(requested_timestamp: str | None) -> str:
    return requested_timestamp or (
        CACHE_DIR / "latest-classified-pointer.txt"
    ).read_text().strip()


def load_snapshot(timestamp: str) -> tuple[dict[str, object] | None, list[dict[str, object]]]:
    """Load a classified snapshot and reject it unless it matches the current rules."""
    snapshot_path = CACHE_DIR / f"classified-{timestamp}.ndjson"
    parsed_lines = [
        json.loads(line) for line in snapshot_path.read_text().splitlines() if line.strip()
    ]
    if not parsed_lines:
        raise RuntimeError(f"Classified snapshot is empty: {snapshot_path}")
    first = parsed_lines[0]
    if "id" in first:
        metadata = None
        records = parsed_lines
    elif "me" in first and "count" in first:
        metadata = first
        records = parsed_lines[1:]
    else:
        raise RuntimeError(f"Run {timestamp} has an unrecognized classified cache format")
    if not records:
        raise RuntimeError(f"Run {timestamp} has no classified records")

    rules_version = current_rules_version()
    if metadata is not None:
        snapshot_rules_version = normalized_rules_version(metadata.get("rules_version"))
        if snapshot_rules_version != rules_version:
            raise RuntimeError(
                f"Run {timestamp} uses rules v{metadata.get('rules_version')}, but current "
                f"rules are v{rules_version}. Run notification triage again."
            )

    record_versions = {
        normalized_rules_version(record.get("rules_version")) for record in records
    }
    if record_versions != {rules_version}:
        printable_versions = sorted(
            "missing" if version is None else str(version) for version in record_versions
        )
        raise RuntimeError(
            f"Run {timestamp} contains record rules versions "
            f"{', '.join(printable_versions)}, but current rules are v{rules_version}. "
            "Run notification triage again."
        )
    return metadata, records


def load_pending_ids(timestamp: str) -> set[str]:
    pending_path = CACHE_DIR / f"pending-done-ids-{timestamp}.txt"
    if not pending_path.exists():
        raise RuntimeError(f"Run {timestamp} has no pending candidate file")
    return set(pending_path.read_text().split())


def load_actioned_times() -> dict[str, datetime]:
    if not LEDGER_PATH.exists():
        return {}

    actioned: dict[str, datetime] = {}
    lines = LEDGER_PATH.read_text().splitlines()
    for line in lines[1:]:
        columns = line.split("\t", 3)
        if len(columns) < 2:
            continue
        notification_id, raw_time = columns[:2]
        actioned_time = parse_timestamp(raw_time)
        if actioned_time > actioned.get(notification_id, datetime.min):
            actioned[notification_id] = actioned_time
    return actioned


def format_ledger_row(notification_id: str, actioned_at: datetime, method: str, reason: str) -> str:
    clean_reason = re.sub(r"[\t\r\n]+", " ", reason).strip()
    return f"{notification_id}\t{format_timestamp(actioned_at)}\t{method}\t{clean_reason}\n"


def append_ledger_row(notification_id: str, actioned_at: datetime, method: str, reason: str) -> None:
    is_new = not LEDGER_PATH.exists()
    with LEDGER_PATH.open("a") as ledger:
        if is_new:
            ledger.write(LEDGER_HEADER + "\n")
        ledger.write(format_ledger_row(notification_id, actioned_at, method, reason))


CODENOTIFY_CANVAS_ID = "codenotify-area-digest"


def codenotify_data_dir() -> Path:
    import os

    home = os.environ.get("COPILOT_HOME") or str(Path.home() / ".copilot")
    return Path(home) / "extension-data" / CODENOTIFY_CANVAS_ID


def load_codenotify_digest(repo: str) -> tuple[dict, dict]:
    """Load the CODENOTIFY digest canvas's digest and state for a repo, validating format markers."""
    if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9._-]+", repo or ""):
        raise RuntimeError(f"Invalid repo {repo!r}")
    key = repo.replace("/", "__") + ".json"
    base = codenotify_data_dir()
    digest_path = base / "digests" / key
    state_path = base / "state" / key
    try:
        digest = json.loads(digest_path.read_text())
    except FileNotFoundError:
        raise RuntimeError(f"No CODENOTIFY digest for {repo} at {digest_path}") from None
    if digest.get("format") != "codenotify-area-digest" or digest.get("version") != 2 or digest.get("repo") != repo:
        raise RuntimeError(f"{digest_path} is not a v2 codenotify-area-digest for {repo}")
    if not isinstance(digest.get("prs"), dict):
        raise RuntimeError(f"{digest_path} has no prs map")
    try:
        state = json.loads(state_path.read_text())
    except FileNotFoundError:
        state = {"format": "codenotify-area-digest-state", "version": 2, "repo": repo, "caughtUp": {}, "skipped": {}}
    if state.get("format") != "codenotify-area-digest-state" or state.get("version") not in (1, 2) or state.get("repo") != repo:
        raise RuntimeError(f"{state_path} is not codenotify-area-digest state for {repo}")
    state.setdefault("skipped", {})
    return digest, state


if __name__ == "__main__":
    if sys.argv[1:] != ["where"]:
        sys.exit("usage: triage_cache.py where")
    ensure_data_dir()
    print(json.dumps({"data": str(DATA_DIR), "rules": str(RULES_PATH), "cache": str(CACHE_DIR), "scripts": str(Path(__file__).resolve().parent)}, indent=2))
