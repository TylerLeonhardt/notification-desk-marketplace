#!/usr/bin/env python3

import argparse
import html
import json
import re
import secrets
import subprocess
import sys
from collections import defaultdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, urlsplit

from triage_cache import (
    CACHE_DIR,
    current_rules_version,
    load_actioned_times,
    load_pending_ids,
    load_snapshot,
    parse_timestamp,
    resolve_run,
)


def compact_body(value: object, limit: int = 900) -> str:
    body = str(value or "")
    body = re.sub(r"<!--.*?-->", " ", body, flags=re.DOTALL)
    body = re.sub(r"\s+", " ", body).strip()
    return body if len(body) <= limit else f"{body[:limit].rstrip()}..."


def extract_recent_activity(node: dict[str, object]) -> list[dict[str, object]]:
    events: list[dict[str, object]] = []
    comments = node.get("comments") or {}
    for comment in comments.get("nodes", []):
        events.append(
            {
                "kind": "Comment",
                "author": (comment.get("author") or {}).get("login"),
                "body": compact_body(comment.get("body")),
                "created_at": comment.get("createdAt"),
                "url": comment.get("url"),
            }
        )

    reviews = node.get("reviews") or {}
    for review in reviews.get("nodes", []):
        state = str(review.get("state") or "review").replace("_", " ").title()
        events.append(
            {
                "kind": f"Review: {state}",
                "author": (review.get("author") or {}).get("login"),
                "body": compact_body(review.get("body")) or "No written review body.",
                "created_at": review.get("submittedAt"),
                "url": review.get("url"),
            }
        )

    review_threads = node.get("reviewThreads") or {}
    for thread in review_threads.get("nodes", []):
        status = "resolved" if thread.get("isResolved") else "unresolved"
        thread_comments = thread.get("comments") or {}
        for comment in thread_comments.get("nodes", []):
            events.append(
                {
                    "kind": f"Review thread: {status}",
                    "author": (comment.get("author") or {}).get("login"),
                    "body": compact_body(comment.get("body")),
                    "created_at": comment.get("createdAt"),
                    "url": comment.get("url"),
                }
            )

    unique_events: dict[tuple[object, ...], dict[str, object]] = {}
    for event in events:
        key = (
            event.get("author"),
            event.get("body"),
            event.get("created_at"),
            event.get("url"),
        )
        unique_events[key] = event
    return sorted(
        unique_events.values(),
        key=lambda event: str(event.get("created_at") or ""),
        reverse=True,
    )[:5]


def fetch_activity_batch(
    repo: str, candidates: list[dict[str, object]]
) -> dict[str, list[dict[str, object]]]:
    owner, name = repo.split("/", 1)
    query = [
        "query NotificationSwipeContext {",
        f"repository(owner:{json.dumps(owner)},name:{json.dumps(name)}) {{",
    ]
    aliases: dict[str, str] = {}
    for index, candidate in enumerate(candidates):
        alias = f"n{index}"
        aliases[alias] = str(candidate["id"])
        query.extend(
            [
                f"{alias}:issueOrPullRequest(number:{candidate['number']}){{",
                "... on Issue {comments(last:3){nodes{author{login} body createdAt url}}}",
                "... on PullRequest {",
                "comments(last:3){nodes{author{login} body createdAt url}}",
                "reviews(last:3){nodes{author{login} body state submittedAt url}}",
                "reviewThreads(last:3){nodes{isResolved comments(last:2){nodes{author{login} body createdAt url}}}}",
                "}",
                "}",
            ]
        )
    query.extend(["}", "}"])

    result = subprocess.run(
        ["gh", "api", "graphql", "-f", f"query={''.join(query)}"],
        check=False,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise RuntimeError(
            f"GitHub context enrichment failed for {repo}: {result.stderr.strip()}"
        )

    response = json.loads(result.stdout)
    if response.get("errors"):
        messages = "; ".join(
            str(error.get("message", error)) for error in response["errors"]
        )
        raise RuntimeError(f"GitHub context enrichment failed for {repo}: {messages}")
    repository = (response.get("data") or {}).get("repository")
    if not isinstance(repository, dict):
        raise RuntimeError(f"GitHub did not return repository data for {repo}")

    return {
        notification_id: extract_recent_activity(repository.get(alias) or {})
        for alias, notification_id in aliases.items()
    }


def fetch_recent_activity(
    candidates: list[dict[str, object]],
) -> dict[str, list[dict[str, object]]]:
    candidates_by_repo: dict[str, list[dict[str, object]]] = defaultdict(list)
    for candidate in candidates:
        if candidate.get("type") not in ("Issue", "PullRequest"):
            continue
        if not isinstance(candidate.get("number"), int):
            continue
        candidates_by_repo[str(candidate["repo"])].append(candidate)

    activity: dict[str, list[dict[str, object]]] = {}
    for repo, repo_candidates in candidates_by_repo.items():
        for start in range(0, len(repo_candidates), 50):
            activity.update(fetch_activity_batch(repo, repo_candidates[start : start + 50]))
    return activity


def load_candidates(
    requested_timestamp: str | None,
) -> tuple[str, int, list[dict[str, object]], int]:
    timestamp = resolve_run(requested_timestamp)
    _, records = load_snapshot(timestamp)
    rules_version = current_rules_version()

    candidates = [
        record
        for record in records
        if record.get("action") == "candidate"
        and record.get("reviewed") is True
        and record.get("review_verdict") == "uphold"
    ]
    pending_ids = load_pending_ids(timestamp)
    candidate_ids = {str(candidate["id"]) for candidate in candidates}
    if pending_ids != candidate_ids:
        raise RuntimeError(
            f"Run {timestamp} has inconsistent pending and reviewed candidate sets"
        )

    actioned_times = load_actioned_times()
    actionable_candidates = []
    already_actioned = 0
    for candidate in candidates:
        actioned_at = actioned_times.get(str(candidate["id"]))
        updated_at = parse_timestamp(str(candidate["updated_at"]))
        if actioned_at is not None and updated_at <= actioned_at:
            already_actioned += 1
            continue
        actionable_candidates.append(candidate)

    recent_activity = fetch_recent_activity(actionable_candidates)
    candidates = [
        {
            **candidate,
            "recent_activity": recent_activity.get(str(candidate.get("id")), []),
        }
        for candidate in actionable_candidates
    ]
    candidates.sort(
        key=lambda record: (
            not bool(record.get("unread")),
            str(record.get("updated_at", "")),
        ),
        reverse=False,
    )
    return timestamp, rules_version, candidates, already_actioned


def safe_json(value: object) -> str:
    return (
        json.dumps(value, ensure_ascii=True, separators=(",", ":"))
        .replace("</", "<\\/")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def build_manifest(
    timestamp: str, rules_version: int, candidates: list[dict[str, object]]
) -> dict[str, object]:
    return {
        "format": "notification-swipe-manifest",
        "version": 1,
        "run": timestamp,
        "rulesVersion": rules_version,
        "candidates": [
            {
                "id": str(candidate.get("id")),
                "repo": candidate.get("repo"),
                "number": candidate.get("number"),
                "title": candidate.get("title"),
                "url": candidate.get("html_url"),
                "rule_id": candidate.get("rule_id"),
                "updated_at": candidate.get("updated_at"),
            }
            for candidate in candidates
        ],
    }


def render_html(
    timestamp: str,
    rules_version: int,
    candidates: list[dict[str, object]],
    persistence: str = "local",
) -> str:
    data = safe_json(candidates)
    title = f"Notification Swipe - {len(candidates)} reviewed candidates"
    is_canvas = persistence == "server"
    if is_canvas:
        complete_lead = (
            "Nothing has touched GitHub yet. Send your calls straight to Copilot and it will "
            "re-check the reviewed records before applying your Done choices."
        )
        export_label = "Or paste this back into Copilot yourself"
        send_button = (
            '<button class="primary-button" id="sendButton" type="button">Send to Copilot</button>'
        )
        copy_class = "secondary-button"
    else:
        complete_lead = (
            "Nothing has touched GitHub yet. Copy the response below back into this chat; the "
            "triage workflow will verify the reviewed records are still current before applying "
            "your Done choices."
        )
        export_label = "Paste this back into Copilot"
        send_button = ""
        copy_class = "primary-button"
    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>{html.escape(title)}</title>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='15' fill='%231f6f5f'/%3E%3Cpath d='M19 32l9 9 18-20' fill='none' stroke='white' stroke-width='7' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E">
  <style>
    :root {{
      --bg: #edf3f1;
      --surface: #ffffff;
      --surface-raised: #fbfdfc;
      --surface-recessed: #e4ece9;
      --border: #c7d6d1;
      --border-strong: #9ab1aa;
      --text: #132a25;
      --text-dim: #587069;
      --accent: #176c5b;
      --accent-strong: #0f5144;
      --accent-dim: #d8ebe5;
      --done: #168458;
      --done-strong: #0e6441;
      --done-dim: #d8f2e5;
      --keep: #3569a8;
      --keep-strong: #285183;
      --keep-dim: #deebf9;
      --warning: #a66314;
      --warning-dim: #f8ead3;
      --shadow: 0 18px 55px rgba(19, 42, 37, 0.16);
      --font-body: "Avenir Next", "SF Pro Rounded", "Segoe UI", sans-serif;
      --font-mono: "SFMono-Regular", "Cascadia Code", "Liberation Mono", monospace;
    }}

    @media (prefers-color-scheme: dark) {{
      :root {{
        --bg: #0e1715;
        --surface: #16231f;
        --surface-raised: #1a2a25;
        --surface-recessed: #101d19;
        --border: #2b403a;
        --border-strong: #48655d;
        --text: #e6f1ed;
        --text-dim: #9bb1aa;
        --accent: #5bc4ad;
        --accent-strong: #7bd5c1;
        --accent-dim: #173d34;
        --done: #55c58f;
        --done-strong: #79d9aa;
        --done-dim: #173d2c;
        --keep: #79aef0;
        --keep-strong: #9ec7f8;
        --keep-dim: #1c3451;
        --warning: #e6aa59;
        --warning-dim: #422f17;
        --shadow: 0 22px 68px rgba(0, 0, 0, 0.42);
      }}
    }}

    * {{ box-sizing: border-box; }}

    html {{
      font-size: 16px;
      min-width: 320px;
      background: var(--bg);
    }}

    body {{
      min-height: 100vh;
      margin: 0;
      color: var(--text);
      background:
        radial-gradient(circle at 12% 4%, color-mix(in srgb, var(--accent-dim) 65%, transparent), transparent 32rem),
        radial-gradient(circle at 88% 92%, color-mix(in srgb, var(--keep-dim) 55%, transparent), transparent 34rem),
        var(--bg);
      font-family: var(--font-body);
      font-size: 0.9375rem;
      line-height: 1.5;
    }}

    button, a {{ -webkit-tap-highlight-color: transparent; }}

    button, textarea {{
      font: inherit;
    }}

    button:focus-visible,
    a:focus-visible,
    textarea:focus-visible {{
      outline: 3px solid color-mix(in srgb, var(--accent) 70%, transparent);
      outline-offset: 3px;
    }}

    .app {{
      width: min(1180px, 100%);
      min-height: 100vh;
      margin: 0 auto;
      padding: 1.25rem clamp(1rem, 3vw, 2rem) 2.5rem;
      display: grid;
      grid-template-rows: auto auto 1fr;
      gap: 1rem;
    }}

    .topbar {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
    }}

    .brand {{
      min-width: 0;
    }}

    .eyebrow {{
      margin: 0 0 0.2rem;
      color: var(--accent);
      font-family: var(--font-mono);
      font-size: 0.75rem;
      font-weight: 700;
      letter-spacing: 0.09em;
      text-transform: uppercase;
    }}

    h1 {{
      margin: 0;
      font-size: clamp(1.4rem, 3vw, 2rem);
      line-height: 1.05;
      letter-spacing: -0.035em;
      text-wrap: balance;
    }}

    .header-actions {{
      display: flex;
      gap: 0.5rem;
      flex-shrink: 0;
    }}

    .icon-button {{
      min-width: 2.75rem;
      min-height: 2.75rem;
      padding: 0.55rem 0.8rem;
      border: 1px solid var(--border);
      border-radius: 0.75rem;
      color: var(--text);
      background: color-mix(in srgb, var(--surface) 90%, transparent);
      cursor: pointer;
      transition: border-color 150ms ease, background 150ms ease, transform 150ms ease;
    }}

    .icon-button:hover:not(:disabled) {{
      border-color: var(--border-strong);
      background: var(--surface);
      transform: translateY(-1px);
    }}

    .icon-button:disabled {{
      opacity: 0.42;
      cursor: not-allowed;
    }}

    .progress-panel {{
      display: grid;
      grid-template-columns: 1fr auto;
      align-items: center;
      gap: 0.7rem 1rem;
      padding: 0.85rem 1rem;
      border: 1px solid var(--border);
      border-radius: 0.9rem;
      background: color-mix(in srgb, var(--surface) 92%, transparent);
      backdrop-filter: blur(12px);
    }}

    .progress-track {{
      height: 0.5rem;
      overflow: hidden;
      border-radius: 99px;
      background: var(--surface-recessed);
      box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.08);
    }}

    .progress-fill {{
      width: 0%;
      height: 100%;
      border-radius: inherit;
      background: linear-gradient(90deg, var(--accent), var(--done));
      transition: width 220ms ease;
    }}

    .progress-copy {{
      color: var(--text-dim);
      font-family: var(--font-mono);
      font-size: 0.75rem;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }}

    .scoreboard {{
      grid-column: 1 / -1;
      display: flex;
      gap: 1.1rem;
      color: var(--text-dim);
      font-size: 0.8125rem;
    }}

    .score {{
      display: inline-flex;
      align-items: center;
      gap: 0.38rem;
    }}

    .score-dot {{
      width: 0.62rem;
      height: 0.62rem;
      border-radius: 50%;
      background: currentColor;
    }}

    .score--done {{ color: var(--done); }}
    .score--keep {{ color: var(--keep); }}

    .game-layout {{
      min-height: 0;
      display: grid;
      grid-template-columns: minmax(0, 1fr) 18rem;
      gap: clamp(1rem, 3vw, 2rem);
      align-items: start;
    }}

    .stage {{
      min-width: 0;
      display: grid;
      place-items: center;
    }}

    .deck {{
      width: min(100%, 48rem);
      min-height: 39rem;
      position: relative;
    }}

    .deck::before,
    .deck::after {{
      content: "";
      position: absolute;
      inset: 0.75rem 1rem -0.75rem;
      z-index: 0;
      border: 1px solid var(--border);
      border-radius: 1.35rem;
      background: var(--surface-raised);
      box-shadow: 0 8px 24px rgba(19, 42, 37, 0.08);
    }}

    .deck::after {{
      inset: 1.3rem 2rem -1.3rem;
      z-index: -1;
      opacity: 0.62;
    }}

    .notification-card {{
      width: 100%;
      min-height: 39rem;
      position: relative;
      z-index: 2;
      overflow: hidden;
      border: 1px solid var(--border);
      border-radius: 1.35rem;
      background: var(--surface);
      box-shadow: var(--shadow);
      touch-action: pan-y;
      user-select: none;
      transform-origin: 50% 90%;
      will-change: transform, opacity;
    }}

    .notification-card.is-dragging {{
      cursor: grabbing;
      transition: none;
    }}

    .notification-card:not(.is-dragging) {{
      transition: transform 220ms cubic-bezier(.2,.75,.25,1), opacity 190ms ease;
    }}

    .swipe-stamp {{
      position: absolute;
      top: 4rem;
      z-index: 4;
      padding: 0.35rem 0.75rem;
      border: 0.22rem solid currentColor;
      border-radius: 0.55rem;
      opacity: 0;
      font-family: var(--font-mono);
      font-size: 1.25rem;
      font-weight: 800;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      pointer-events: none;
    }}

    .swipe-stamp--keep {{
      left: 1.25rem;
      color: var(--keep);
      transform: rotate(-9deg);
    }}

    .swipe-stamp--done {{
      right: 1.25rem;
      color: var(--done);
      transform: rotate(9deg);
    }}

    .card-accent {{
      height: 0.42rem;
      background: var(--accent);
    }}

    .card-scroll {{
      max-height: 39rem;
      overflow-y: auto;
      overscroll-behavior: contain;
      user-select: text;
      scrollbar-color: var(--border-strong) transparent;
    }}

    .card-main {{
      padding: clamp(1.15rem, 3vw, 1.65rem);
      display: grid;
      gap: 1.15rem;
    }}

    .card-heading {{
      display: grid;
      gap: 0.65rem;
    }}

    .repo-line {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem;
      color: var(--text-dim);
      font-family: var(--font-mono);
      font-size: 0.75rem;
    }}

    .repo-name {{
      color: var(--accent);
      font-weight: 700;
    }}

    .unread-dot {{
      width: 0.55rem;
      height: 0.55rem;
      border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 0 0.2rem var(--accent-dim);
    }}

    .card-title {{
      margin: 0;
      font-size: clamp(1.35rem, 3vw, 1.9rem);
      line-height: 1.15;
      letter-spacing: -0.025em;
      text-wrap: balance;
      overflow-wrap: anywhere;
    }}

    .chips {{
      display: flex;
      flex-wrap: wrap;
      gap: 0.45rem;
    }}

    .chip {{
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      min-height: 1.65rem;
      padding: 0.2rem 0.58rem;
      border: 1px solid var(--border);
      border-radius: 99px;
      color: var(--text-dim);
      background: var(--surface-raised);
      font-size: 0.75rem;
      font-weight: 650;
    }}

    .chip--state {{
      border-color: color-mix(in srgb, var(--done) 35%, var(--border));
      color: var(--done-strong);
      background: var(--done-dim);
    }}

    .chip--label {{
      font-family: var(--font-mono);
      font-size: 0.6875rem;
    }}

    .rationale-grid {{
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.65rem;
    }}

    .rationale {{
      min-width: 0;
      padding: 0.8rem 0.9rem;
      border: 1px solid var(--border);
      border-radius: 0.8rem;
      background: var(--surface-raised);
    }}

    .rationale--review {{
      border-color: color-mix(in srgb, var(--accent) 32%, var(--border));
      background: color-mix(in srgb, var(--accent-dim) 42%, var(--surface) 58%);
    }}

    .rationale-label {{
      margin: 0 0 0.3rem;
      color: var(--text-dim);
      font-family: var(--font-mono);
      font-size: 0.6875rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }}

    .rationale p {{
      margin: 0;
      font-size: 0.875rem;
      line-height: 1.42;
    }}

    .context {{
      padding: 0.8rem 1rem;
      border: 1px solid var(--border);
      background: var(--surface-recessed);
      border-radius: 0.72rem;
    }}

    .context summary {{
      color: var(--text-dim);
      font-family: var(--font-mono);
      font-size: 0.6875rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      cursor: pointer;
    }}

    .context[open] summary {{
      margin-bottom: 0.6rem;
    }}

    .context-text {{
      margin: 0;
      max-height: 7.6rem;
      overflow: auto;
      color: var(--text);
      font-size: 0.875rem;
      line-height: 1.5;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }}

    .activity-section {{
      display: grid;
      gap: 0.6rem;
    }}

    .section-heading {{
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 0.75rem;
    }}

    .section-heading h3 {{
      margin: 0;
      font-size: 0.95rem;
    }}

    .section-heading span {{
      color: var(--text-dim);
      font-family: var(--font-mono);
      font-size: 0.6875rem;
    }}

    .activity-list {{
      display: grid;
      gap: 0.55rem;
    }}

    .activity-item {{
      padding: 0.75rem 0.85rem;
      border: 1px solid var(--border);
      border-radius: 0.72rem;
      background: var(--surface-raised);
    }}

    .activity-item:first-child {{
      border-color: color-mix(in srgb, var(--accent) 38%, var(--border));
      background: color-mix(in srgb, var(--accent-dim) 32%, var(--surface) 68%);
    }}

    .activity-meta {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.35rem 0.6rem;
      margin-bottom: 0.35rem;
      color: var(--text-dim);
      font-family: var(--font-mono);
      font-size: 0.6875rem;
    }}

    .activity-kind {{
      color: var(--accent);
      font-weight: 750;
    }}

    .activity-author {{
      color: var(--text);
      font-weight: 700;
    }}

    .activity-body {{
      margin: 0;
      color: var(--text);
      font-size: 0.8375rem;
      line-height: 1.48;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }}

    .activity-link {{
      display: inline-block;
      margin-top: 0.35rem;
      color: var(--accent);
      font-size: 0.75rem;
      font-weight: 700;
      text-decoration: underline;
      text-underline-offset: 0.15em;
    }}

    .activity-empty {{
      margin: 0;
      padding: 0.8rem;
      border: 1px dashed var(--border-strong);
      border-radius: 0.72rem;
      color: var(--text-dim);
      font-size: 0.8125rem;
    }}

    .facts {{
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      border: 1px solid var(--border);
      border-radius: 0.8rem;
      overflow: hidden;
    }}

    .fact {{
      min-width: 0;
      padding: 0.72rem 0.8rem;
      border-right: 1px solid var(--border);
      border-bottom: 1px solid var(--border);
      background: var(--surface-raised);
    }}

    .fact:nth-child(4n) {{ border-right: 0; }}
    .fact:nth-last-child(-n + 4) {{ border-bottom: 0; }}

    .fact-label {{
      display: block;
      margin-bottom: 0.22rem;
      color: var(--text-dim);
      font-size: 0.6875rem;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }}

    .fact-value {{
      display: block;
      overflow: hidden;
      color: var(--text);
      font-family: var(--font-mono);
      font-size: 0.75rem;
      font-variant-numeric: tabular-nums;
      text-overflow: ellipsis;
      white-space: nowrap;
    }}

    .safety-line {{
      display: flex;
      flex-wrap: wrap;
      gap: 0.45rem 0.9rem;
      color: var(--text-dim);
      font-size: 0.75rem;
    }}

    .safety-item {{
      display: inline-flex;
      align-items: center;
      gap: 0.34rem;
    }}

    .safety-check {{
      color: var(--done);
      font-weight: 800;
    }}

    .card-footer {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      padding: 0 1.65rem 1.35rem;
    }}

    .github-link {{
      color: var(--accent);
      font-weight: 700;
      text-decoration: underline;
      text-underline-offset: 0.18em;
    }}

    .rule-id {{
      color: var(--text-dim);
      font-family: var(--font-mono);
      font-size: 0.6875rem;
    }}

    .decision-controls {{
      width: min(100%, 48rem);
      margin-top: 1.45rem;
      display: grid;
      grid-template-columns: 1fr auto 1fr;
      gap: 0.75rem;
      align-items: center;
    }}

    .decision-button {{
      min-height: 3.25rem;
      padding: 0.75rem 1rem;
      border: 1px solid currentColor;
      border-radius: 0.9rem;
      font-weight: 750;
      cursor: pointer;
      box-shadow: 0 6px 18px rgba(19, 42, 37, 0.09);
      transition: transform 150ms ease, box-shadow 150ms ease, background 150ms ease;
    }}

    .decision-button:hover {{
      transform: translateY(-2px);
      box-shadow: 0 10px 24px rgba(19, 42, 37, 0.14);
    }}

    .decision-button--keep {{
      justify-self: stretch;
      color: var(--keep-strong);
      background: var(--keep-dim);
    }}

    .decision-button--done {{
      justify-self: stretch;
      color: var(--done-strong);
      background: var(--done-dim);
    }}

    .drag-hint {{
      color: var(--text-dim);
      font-family: var(--font-mono);
      font-size: 0.6875rem;
      text-align: center;
      white-space: nowrap;
    }}

    .side-panel {{
      position: sticky;
      top: 1rem;
      display: grid;
      gap: 0.85rem;
    }}

    .side-card {{
      padding: 1rem;
      border: 1px solid var(--border);
      border-radius: 1rem;
      background: color-mix(in srgb, var(--surface) 94%, transparent);
      box-shadow: 0 8px 26px rgba(19, 42, 37, 0.07);
    }}

    .side-card h2 {{
      margin: 0 0 0.65rem;
      font-size: 0.92rem;
      letter-spacing: -0.01em;
    }}

    .shortcut-list,
    .recent-list {{
      margin: 0;
      padding: 0;
      list-style: none;
      display: grid;
      gap: 0.45rem;
      color: var(--text-dim);
      font-size: 0.78rem;
    }}

    .shortcut-list li {{
      display: grid;
      grid-template-columns: 2.5rem 1fr;
      gap: 0.45rem;
      align-items: center;
    }}

    kbd {{
      min-width: 2.1rem;
      padding: 0.12rem 0.35rem;
      border: 1px solid var(--border-strong);
      border-bottom-width: 0.18rem;
      border-radius: 0.35rem;
      background: var(--surface-raised);
      color: var(--text);
      font-family: var(--font-mono);
      font-size: 0.6875rem;
      text-align: center;
    }}

    .recent-empty {{
      color: var(--text-dim);
      font-size: 0.78rem;
    }}

    .recent-item {{
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 0.5rem;
      align-items: start;
    }}

    .recent-mark {{
      width: 0.55rem;
      height: 0.55rem;
      margin-top: 0.35rem;
      border-radius: 50%;
      background: var(--accent);
    }}

    .recent-mark--done {{ background: var(--done); }}
    .recent-mark--keep {{ background: var(--keep); }}

    .recent-title {{
      overflow: hidden;
      color: var(--text);
      text-overflow: ellipsis;
      white-space: nowrap;
    }}

    .recent-verdict {{
      color: var(--text-dim);
      font-family: var(--font-mono);
      font-size: 0.6875rem;
      text-transform: uppercase;
    }}

    .scope-note {{
      margin: 0;
      color: var(--text-dim);
      font-size: 0.75rem;
      line-height: 1.45;
    }}

    .complete-panel {{
      width: min(100%, 48rem);
      padding: clamp(1.25rem, 4vw, 2rem);
      border: 1px solid var(--border);
      border-radius: 1.35rem;
      background: var(--surface);
      box-shadow: var(--shadow);
    }}

    .complete-panel[hidden] {{ display: none; }}

    .complete-panel h2 {{
      margin: 0;
      font-size: clamp(1.65rem, 4vw, 2.4rem);
      line-height: 1.05;
      letter-spacing: -0.04em;
    }}

    .complete-lead {{
      margin: 0.6rem 0 1.25rem;
      max-width: 58ch;
      color: var(--text-dim);
    }}

    .result-grid {{
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.75rem;
      margin-bottom: 1.2rem;
    }}

    .result-stat {{
      padding: 1rem;
      border: 1px solid var(--border);
      border-radius: 0.9rem;
      background: var(--surface-raised);
    }}

    .result-stat strong {{
      display: block;
      font-size: 2rem;
      font-variant-numeric: tabular-nums;
    }}

    .result-stat--done strong {{ color: var(--done); }}
    .result-stat--keep strong {{ color: var(--keep); }}

    .export-label {{
      display: block;
      margin-bottom: 0.4rem;
      color: var(--text-dim);
      font-family: var(--font-mono);
      font-size: 0.6875rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }}

    .export-box {{
      width: 100%;
      min-height: 8rem;
      resize: vertical;
      padding: 0.8rem;
      border: 1px solid var(--border);
      border-radius: 0.75rem;
      color: var(--text);
      background: var(--surface-recessed);
      font-family: var(--font-mono);
      font-size: 0.75rem;
      line-height: 1.45;
    }}

    .complete-actions {{
      display: flex;
      flex-wrap: wrap;
      gap: 0.65rem;
      margin-top: 0.8rem;
    }}

    .primary-button,
    .secondary-button {{
      min-height: 2.8rem;
      padding: 0.65rem 0.95rem;
      border-radius: 0.72rem;
      font-weight: 750;
      cursor: pointer;
    }}

    .primary-button {{
      border: 1px solid var(--accent-strong);
      color: #ffffff;
      background: var(--accent-strong);
    }}

    .secondary-button {{
      border: 1px solid var(--border-strong);
      color: var(--text);
      background: var(--surface-raised);
    }}

    .toast {{
      position: fixed;
      left: 50%;
      bottom: 1.5rem;
      z-index: 20;
      max-width: calc(100vw - 2rem);
      padding: 0.7rem 1rem;
      border: 1px solid var(--border-strong);
      border-radius: 99px;
      color: var(--text);
      background: var(--surface);
      box-shadow: var(--shadow);
      font-size: 0.8125rem;
      transform: translate(-50%, 1rem);
      opacity: 0;
      pointer-events: none;
      transition: opacity 170ms ease, transform 170ms ease;
    }}

    .toast.is-visible {{
      opacity: 1;
      transform: translate(-50%, 0);
    }}

    @media (max-width: 900px) {{
      .game-layout {{ grid-template-columns: minmax(0, 1fr); }}
      .side-panel {{
        position: static;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        width: min(100%, 48rem);
        margin: 0 auto;
      }}
      .side-card--recent {{ display: none; }}
    }}

    @media (max-width: 620px) {{
      .app {{ padding: 0.9rem 0.75rem 1.5rem; }}
      .topbar {{ align-items: flex-start; }}
      .header-actions {{ gap: 0.35rem; }}
      .icon-button {{
        min-width: 2.45rem;
        min-height: 2.45rem;
        padding: 0.45rem 0.6rem;
      }}
      .progress-panel {{ padding: 0.7rem 0.8rem; }}
      .deck, .notification-card {{ min-height: 37rem; }}
      .card-scroll {{ max-height: 37rem; }}
      .rationale-grid, .result-grid {{ grid-template-columns: 1fr; }}
      .facts {{ grid-template-columns: repeat(2, minmax(0, 1fr)); }}
      .fact:nth-child(4n) {{ border-right: 1px solid var(--border); }}
      .fact:nth-child(2n) {{ border-right: 0; }}
      .fact:nth-last-child(-n + 4) {{ border-bottom: 1px solid var(--border); }}
      .fact:nth-last-child(-n + 2) {{ border-bottom: 0; }}
      .card-footer {{
        align-items: flex-start;
        padding: 0 1.15rem 1.1rem;
      }}
      .decision-controls {{ grid-template-columns: 1fr 1fr; }}
      .drag-hint {{
        grid-column: 1 / -1;
        grid-row: 2;
      }}
      .side-panel {{ grid-template-columns: 1fr; }}
      .side-card--scope {{ display: none; }}
    }}

    @media (prefers-reduced-motion: reduce) {{
      *, *::before, *::after {{
        scroll-behavior: auto !important;
        transition-duration: 0.01ms !important;
        animation-duration: 0.01ms !important;
        animation-iteration-count: 1 !important;
      }}
    }}
  </style>
</head>
<body>
  <main class="app">
    <header class="topbar">
      <div class="brand">
        <p class="eyebrow">Reviewed candidate pile</p>
        <h1>Notification Swipe</h1>
      </div>
      <div class="header-actions" aria-label="Game controls">
        <button class="icon-button" id="undoButton" type="button" title="Undo last decision (Z)" aria-label="Undo last decision">Undo</button>
        <button class="icon-button" id="resetButton" type="button" title="Reset all decisions" aria-label="Reset all decisions">Reset</button>
      </div>
    </header>

    <section class="progress-panel" aria-label="Progress">
      <div class="progress-track" aria-hidden="true">
        <div class="progress-fill" id="progressFill"></div>
      </div>
      <div class="progress-copy" id="progressCopy">0 / {len(candidates)}</div>
      <div class="scoreboard">
        <span class="score score--done"><span class="score-dot"></span><strong id="doneCount">0</strong> Done</span>
        <span class="score score--keep"><span class="score-dot"></span><strong id="keepCount">0</strong> Keep</span>
        <span class="score"><strong id="remainingCount">{len(candidates)}</strong> remaining</span>
      </div>
    </section>

    <div class="game-layout">
      <section class="stage" aria-live="polite">
        <div class="deck" id="deck">
          <article class="notification-card" id="notificationCard">
            <div class="swipe-stamp swipe-stamp--keep" id="keepStamp">Keep</div>
            <div class="swipe-stamp swipe-stamp--done" id="doneStamp">Done</div>
            <div class="card-accent"></div>
            <div class="card-scroll" id="cardScroll">
              <div class="card-main">
                <div class="card-heading">
                  <div class="repo-line">
                    <span class="unread-dot" id="unreadDot" title="Unread"></span>
                    <span class="repo-name" id="repoName"></span>
                    <span id="subjectNumber"></span>
                    <span aria-hidden="true">/</span>
                    <span id="updatedAt"></span>
                  </div>
                  <h2 class="card-title" id="cardTitle"></h2>
                  <div class="chips" id="chips"></div>
                </div>

                <div class="rationale-grid">
                  <section class="rationale">
                    <h3 class="rationale-label">Why triage suggested Done</h3>
                    <p id="triageWhy"></p>
                  </section>
                  <section class="rationale rationale--review">
                    <h3 class="rationale-label">Independent review</h3>
                    <p id="reviewWhy"></p>
                  </section>
                </div>

                <section class="activity-section">
                  <div class="section-heading">
                    <h3>Recent thread activity</h3>
                    <span>newest first</span>
                  </div>
                  <div class="activity-list" id="activityList"></div>
                </section>

                <details class="context">
                  <summary>Issue or pull request description excerpt</summary>
                  <p class="context-text" id="contextText"></p>
                </details>

                <div class="facts" id="facts"></div>
                <div class="safety-line" id="safetyLine"></div>
              </div>
              <footer class="card-footer">
                <a class="github-link" id="githubLink" href="#" target="_blank" rel="noreferrer">Open full thread on GitHub</a>
                <span class="rule-id" id="ruleId"></span>
              </footer>
            </div>
          </article>
        </div>

        <div class="decision-controls" id="decisionControls">
          <button class="decision-button decision-button--keep" id="keepButton" type="button">Keep <span aria-hidden="true">&larr;</span></button>
          <span class="drag-hint">drag or use arrow keys</span>
          <button class="decision-button decision-button--done" id="doneButton" type="button"><span aria-hidden="true">&rarr;</span> Done</button>
        </div>

        <section class="complete-panel" id="completePanel" hidden>
          <p class="eyebrow">Pile cleared</p>
          <h2>Your calls are ready</h2>
          <p class="complete-lead">{complete_lead}</p>
          <div class="result-grid">
            <div class="result-stat result-stat--done"><strong id="resultDone">0</strong>mark Done</div>
            <div class="result-stat result-stat--keep"><strong id="resultKeep">0</strong>keep</div>
          </div>
          <label class="export-label" for="exportBox">{export_label}</label>
          <textarea class="export-box" id="exportBox" readonly></textarea>
          <div class="complete-actions">
            {send_button}
            <button class="{copy_class}" id="copyButton" type="button">Copy decisions</button>
            <button class="secondary-button" id="downloadButton" type="button">Download JSON</button>
            <button class="secondary-button" id="reviewAgainButton" type="button">Review again</button>
          </div>
        </section>
      </section>

      <aside class="side-panel">
        <section class="side-card">
          <h2>Controls</h2>
          <ul class="shortcut-list">
            <li><kbd>&larr; K</kbd><span>Keep it</span></li>
            <li><kbd>&rarr; D</kbd><span>Mark Done</span></li>
            <li><kbd>O</kbd><span>Open on GitHub</span></li>
            <li><kbd>Z</kbd><span>Undo</span></li>
          </ul>
        </section>
        <section class="side-card side-card--recent">
          <h2>Recent calls</h2>
          <div class="recent-empty" id="recentEmpty">Your last five choices will appear here.</div>
          <ul class="recent-list" id="recentList"></ul>
        </section>
        <section class="side-card side-card--scope">
          <h2>Safe scope</h2>
          <p class="scope-note">This deck contains only the {len(candidates)} candidates upheld by the independent reviewer in rules v{rules_version}. Protected Keep items and automatic removals are excluded.</p>
        </section>
      </aside>
    </div>
  </main>

  <div class="toast" id="toast" role="status" aria-live="polite"></div>

  <script>
    "use strict";

    const RUN_TIMESTAMP = {json.dumps(timestamp)};
    const RULES_VERSION = {rules_version};
    const CANDIDATES = {data};
    // "local" = standalone page using localStorage; "server" = canvas host persisting via ./decisions.
    const PERSISTENCE = {json.dumps(persistence)};
    const STORAGE_KEY = `notification-swipe:${{RUN_TIMESTAMP}}:v${{RULES_VERSION}}`;
    const knownIds = new Set(CANDIDATES.map((item) => item.id));

    const elements = {{
      card: document.getElementById("notificationCard"),
      cardScroll: document.getElementById("cardScroll"),
      deck: document.getElementById("deck"),
      decisionControls: document.getElementById("decisionControls"),
      completePanel: document.getElementById("completePanel"),
      repoName: document.getElementById("repoName"),
      subjectNumber: document.getElementById("subjectNumber"),
      updatedAt: document.getElementById("updatedAt"),
      unreadDot: document.getElementById("unreadDot"),
      cardTitle: document.getElementById("cardTitle"),
      chips: document.getElementById("chips"),
      triageWhy: document.getElementById("triageWhy"),
      reviewWhy: document.getElementById("reviewWhy"),
      activityList: document.getElementById("activityList"),
      contextText: document.getElementById("contextText"),
      facts: document.getElementById("facts"),
      safetyLine: document.getElementById("safetyLine"),
      githubLink: document.getElementById("githubLink"),
      ruleId: document.getElementById("ruleId"),
      keepStamp: document.getElementById("keepStamp"),
      doneStamp: document.getElementById("doneStamp"),
      keepButton: document.getElementById("keepButton"),
      doneButton: document.getElementById("doneButton"),
      undoButton: document.getElementById("undoButton"),
      resetButton: document.getElementById("resetButton"),
      progressFill: document.getElementById("progressFill"),
      progressCopy: document.getElementById("progressCopy"),
      doneCount: document.getElementById("doneCount"),
      keepCount: document.getElementById("keepCount"),
      remainingCount: document.getElementById("remainingCount"),
      recentEmpty: document.getElementById("recentEmpty"),
      recentList: document.getElementById("recentList"),
      resultDone: document.getElementById("resultDone"),
      resultKeep: document.getElementById("resultKeep"),
      exportBox: document.getElementById("exportBox"),
      copyButton: document.getElementById("copyButton"),
      sendButton: document.getElementById("sendButton"),
      downloadButton: document.getElementById("downloadButton"),
      reviewAgainButton: document.getElementById("reviewAgainButton"),
      toast: document.getElementById("toast"),
    }};

    let decisions = PERSISTENCE === "server" ? [] : loadDecisions();
    let pointerStart = null;
    let currentOffset = 0;
    let toastTimer = null;
    let animating = false;
    let resetArmedUntil = 0;
    let saveChain = Promise.resolve();
    let sending = false;
    let sentSignature = null;

    function validDecisions(parsed) {{
      if (!Array.isArray(parsed)) return [];
      const seen = new Set();
      return parsed.filter((entry) => {{
        if (!entry || !knownIds.has(entry.id) || seen.has(entry.id)) return false;
        if (entry.verdict !== "done" && entry.verdict !== "keep") return false;
        seen.add(entry.id);
        return true;
      }});
    }}

    function loadDecisions() {{
      try {{
        return validDecisions(JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"));
      }} catch {{
        return [];
      }}
    }}

    function saveDecisions() {{
      if (PERSISTENCE !== "server") {{
        localStorage.setItem(STORAGE_KEY, JSON.stringify(decisions));
        return;
      }}
      const snapshot = JSON.stringify({{ decisions }});
      saveChain = saveChain.then(async () => {{
        try {{
          const response = await fetch("decisions", {{
            method: "PUT",
            headers: {{ "Content-Type": "application/json" }},
            body: snapshot,
          }});
          if (!response.ok) throw new Error(await response.text());
        }} catch (error) {{
          showToast(`Could not save: ${{error.message || error}}`);
        }}
      }});
    }}

    async function loadServerDecisions() {{
      try {{
        const response = await fetch("decisions", {{ cache: "no-store" }});
        if (!response.ok) throw new Error(await response.text());
        const payload = await response.json();
        decisions = validDecisions(payload.decisions);
      }} catch (error) {{
        showToast(`Could not load saved decisions: ${{error.message || error}}`);
      }}
    }}

    function pendingCandidates() {{
      const decidedIds = new Set(decisions.map((decision) => decision.id));
      return CANDIDATES.filter((candidate) => !decidedIds.has(candidate.id));
    }}

    function currentCandidate() {{
      return pendingCandidates()[0] || null;
    }}

    function text(value, fallback = "None") {{
      return value === null || value === undefined || value === "" ? fallback : String(value);
    }}

    function yesNo(value, unknown = "Not available") {{
      if (value === true) return "Yes";
      if (value === false) return "No";
      return unknown;
    }}

    function formatDate(value) {{
      if (!value) return "Unknown date";
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return String(value);
      return new Intl.DateTimeFormat(undefined, {{
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }}).format(date);
    }}

    function makeChip(label, className = "") {{
      const chip = document.createElement("span");
      chip.className = `chip ${{className}}`.trim();
      chip.textContent = label;
      return chip;
    }}

    function renderCandidate(candidate) {{
      elements.card.style.transform = "";
      elements.card.style.opacity = "";
      elements.keepStamp.style.opacity = "0";
      elements.doneStamp.style.opacity = "0";
      elements.cardScroll.scrollTop = 0;

      elements.repoName.textContent = candidate.repo;
      elements.subjectNumber.textContent = `#${{candidate.number}}`;
      elements.updatedAt.textContent = formatDate(candidate.updated_at);
      elements.unreadDot.hidden = !candidate.unread;
      elements.cardTitle.textContent = candidate.title;
      elements.chips.replaceChildren();

      const stateLabel = candidate.merged
        ? "Merged"
        : candidate.state_reason
          ? `${{candidate.state}}: ${{candidate.state_reason.replaceAll("_", " ")}}`
          : text(candidate.state);
      elements.chips.append(
        makeChip(candidate.type === "PullRequest" ? "Pull request" : candidate.type),
        makeChip(stateLabel, "chip--state"),
        makeChip(candidate.unread ? "Unread" : "Read")
      );
      for (const label of candidate.labels || []) {{
        elements.chips.append(makeChip(label, "chip--label"));
      }}

      elements.triageWhy.textContent = candidate.why;
      elements.reviewWhy.textContent = candidate.review_why;
      elements.contextText.textContent = candidate.latest_comment_snippet || "No description excerpt was available. Open GitHub for the full thread.";

      const recentActivity = candidate.recent_activity || [];
      if (recentActivity.length === 0) {{
        const empty = document.createElement("p");
        empty.className = "activity-empty";
        empty.textContent = "No recent comment or review body was returned. Use the GitHub link for the full thread.";
        elements.activityList.replaceChildren(empty);
      }} else {{
        elements.activityList.replaceChildren(...recentActivity.map((activity, index) => {{
          const item = document.createElement("article");
          item.className = "activity-item";
          const meta = document.createElement("div");
          meta.className = "activity-meta";
          const kind = document.createElement("span");
          kind.className = "activity-kind";
          kind.textContent = index === 0 ? `Latest / ${{activity.kind}}` : activity.kind;
          const author = document.createElement("span");
          author.className = "activity-author";
          author.textContent = `@${{activity.author || "ghost"}}`;
          const date = document.createElement("span");
          date.textContent = formatDate(activity.created_at);
          meta.append(kind, author, date);
          const body = document.createElement("p");
          body.className = "activity-body";
          body.textContent = activity.body || "No written body.";
          item.append(meta, body);
          if (activity.url) {{
            const link = document.createElement("a");
            link.className = "activity-link";
            link.href = activity.url;
            link.target = "_blank";
            link.rel = "noreferrer";
            link.textContent = "Open this activity";
            item.append(link);
          }}
          return item;
        }}));
      }}

      const facts = [
        ["Subject author", text(candidate.subject_author)],
        ["Latest actor", text(candidate.latest_comment_author, "No latest actor")],
        ["Notification", text(candidate.reason).replaceAll("_", " ")],
        ["Updated", formatDate(candidate.updated_at)],
        ["Issue comments", text(candidate.issue_comment_count, "N/A")],
        ["Review comments", text(candidate.review_comment_count, "N/A")],
        ["Review bodies", text(candidate.nonempty_review_body_count, "N/A")],
        ["Auto-merge", yesNo(candidate.auto_merge, "N/A")],
      ];
      elements.facts.replaceChildren(...facts.map(([label, value]) => {{
        const wrapper = document.createElement("div");
        wrapper.className = "fact";
        const labelNode = document.createElement("span");
        labelNode.className = "fact-label";
        labelNode.textContent = label;
        const valueNode = document.createElement("span");
        valueNode.className = "fact-value";
        valueNode.title = value;
        valueNode.textContent = value;
        wrapper.append(labelNode, valueNode);
        return wrapper;
      }}));

      const safetySignals = [
        ["No directed mention", candidate.latest_comment_mentions_me === false],
        ["CODENOTIFY clear", candidate.code_notify_history === false],
        ["History scan complete", candidate.code_notify_history_complete === true],
        ["Independent review upheld", candidate.review_verdict === "uphold"],
      ];
      elements.safetyLine.replaceChildren(...safetySignals.map(([label, safe]) => {{
        const item = document.createElement("span");
        item.className = "safety-item";
        const mark = document.createElement("span");
        mark.className = "safety-check";
        mark.textContent = safe ? "OK" : "?";
        item.append(mark, document.createTextNode(label));
        return item;
      }}));

      elements.githubLink.hidden = !candidate.html_url;
      elements.githubLink.href = candidate.html_url || "#";
      elements.ruleId.textContent = `${{candidate.rule_id}} / notification ${{candidate.id}}`;
    }}

    function renderProgress() {{
      const done = decisions.filter((decision) => decision.verdict === "done").length;
      const keep = decisions.length - done;
      const remaining = CANDIDATES.length - decisions.length;
      const percent = CANDIDATES.length === 0 ? 100 : (decisions.length / CANDIDATES.length) * 100;

      elements.progressFill.style.width = `${{percent}}%`;
      elements.progressCopy.textContent = `${{decisions.length}} / ${{CANDIDATES.length}}`;
      elements.doneCount.textContent = String(done);
      elements.keepCount.textContent = String(keep);
      elements.remainingCount.textContent = String(remaining);
      elements.undoButton.disabled = decisions.length === 0;
    }}

    function renderRecent() {{
      const recent = decisions.slice(-5).reverse();
      elements.recentEmpty.hidden = recent.length > 0;
      elements.recentList.replaceChildren(...recent.map((decision) => {{
        const candidate = CANDIDATES.find((item) => item.id === decision.id);
        const item = document.createElement("li");
        item.className = "recent-item";
        const mark = document.createElement("span");
        mark.className = `recent-mark recent-mark--${{decision.verdict}}`;
        const copy = document.createElement("div");
        const title = document.createElement("div");
        title.className = "recent-title";
        title.title = candidate?.title || decision.id;
        title.textContent = candidate?.title || decision.id;
        const verdict = document.createElement("div");
        verdict.className = "recent-verdict";
        verdict.textContent = decision.verdict;
        copy.append(title, verdict);
        item.append(mark, copy);
        return item;
      }}));
    }}

    function buildExportText() {{
      const doneIds = decisions
        .filter((decision) => decision.verdict === "done")
        .map((decision) => decision.id);
      const keptIds = decisions
        .filter((decision) => decision.verdict === "keep")
        .map((decision) => decision.id);
      return [
        `Notification triage decisions for run ${{RUN_TIMESTAMP}} (rules v${{RULES_VERSION}}).`,
        `Done these notification IDs: ${{doneIds.length ? doneIds.join(", ") : "none"}}.`,
        `Keep these notification IDs: ${{keptIds.length ? keptIds.join(", ") : "none"}}.`,
        "Please verify the reviewed records are still current, then apply only the Done list.",
      ].join("\\n");
    }}

    function decisionSignature() {{
      return decisions.map((decision) => `${{decision.id}}:${{decision.verdict}}`).join("|");
    }}

    function renderComplete() {{
      const done = decisions.filter((decision) => decision.verdict === "done").length;
      const keep = decisions.length - done;
      elements.resultDone.textContent = String(done);
      elements.resultKeep.textContent = String(keep);
      elements.exportBox.value = buildExportText();
      if (elements.sendButton && !sending) {{
        // Re-enable whenever the stored set differs from what was last sent.
        const alreadySent = sentSignature !== null && sentSignature === decisionSignature();
        elements.sendButton.disabled = alreadySent;
        elements.sendButton.textContent = alreadySent ? "Sent to Copilot" : "Send to Copilot";
      }}
      elements.deck.hidden = true;
      elements.decisionControls.hidden = true;
      elements.completePanel.hidden = false;
    }}

    function render() {{
      renderProgress();
      renderRecent();
      const candidate = currentCandidate();
      if (!candidate) {{
        renderComplete();
        return;
      }}
      elements.deck.hidden = false;
      elements.decisionControls.hidden = false;
      elements.completePanel.hidden = true;
      renderCandidate(candidate);
    }}

    function showToast(message) {{
      clearTimeout(toastTimer);
      elements.toast.textContent = message;
      elements.toast.classList.add("is-visible");
      toastTimer = setTimeout(() => elements.toast.classList.remove("is-visible"), 1700);
    }}

    function decide(verdict) {{
      if (animating) return;
      const candidate = currentCandidate();
      if (!candidate) return;
      animating = true;
      const direction = verdict === "done" ? 1 : -1;
      elements.card.style.transform = `translateX(${{direction * (window.innerWidth + 250)}}px) rotate(${{direction * 18}}deg)`;
      elements.card.style.opacity = "0";
      window.setTimeout(() => {{
        decisions.push({{ id: candidate.id, verdict, decidedAt: new Date().toISOString() }});
        saveDecisions();
        animating = false;
        render();
      }}, 190);
    }}

    function undo() {{
      if (animating || decisions.length === 0) return;
      const decision = decisions.pop();
      saveDecisions();
      render();
      showToast(`Restored ${{decision.id}}`);
    }}

    function reset() {{
      if (decisions.length === 0) return;
      if (PERSISTENCE === "server") {{
        // Embedded canvases may not allow modal dialogs, so require a second click instead.
        if (Date.now() > resetArmedUntil) {{
          resetArmedUntil = Date.now() + 4000;
          showToast("Click Reset again to clear every swipe");
          return;
        }}
        resetArmedUntil = 0;
      }} else if (!window.confirm("Reset every swipe in this deck?")) return;
      decisions = [];
      saveDecisions();
      render();
      showToast("All decisions reset");
    }}

    function updateDrag(offset) {{
      currentOffset = offset;
      const rotation = Math.max(-12, Math.min(12, offset / 22));
      elements.card.style.transform = `translateX(${{offset}}px) rotate(${{rotation}}deg)`;
      const intensity = Math.min(1, Math.abs(offset) / 130);
      elements.keepStamp.style.opacity = offset < 0 ? String(intensity) : "0";
      elements.doneStamp.style.opacity = offset > 0 ? String(intensity) : "0";
    }}

    elements.card.addEventListener("pointerdown", (event) => {{
      if (animating || event.button !== 0) return;
      if (event.target.closest("a") || event.target.closest(".card-scroll")?.scrollTop > 0) return;
      pointerStart = {{ x: event.clientX, y: event.clientY }};
      currentOffset = 0;
      elements.card.classList.add("is-dragging");
      elements.card.setPointerCapture(event.pointerId);
    }});

    elements.card.addEventListener("pointermove", (event) => {{
      if (!pointerStart) return;
      const dx = event.clientX - pointerStart.x;
      const dy = event.clientY - pointerStart.y;
      if (Math.abs(dy) > Math.abs(dx) * 1.4 && Math.abs(dy) > 10) return;
      updateDrag(dx);
    }});

    function finishPointer(event) {{
      if (!pointerStart) return;
      pointerStart = null;
      elements.card.classList.remove("is-dragging");
      if (elements.card.hasPointerCapture(event.pointerId)) {{
        elements.card.releasePointerCapture(event.pointerId);
      }}
      if (Math.abs(currentOffset) >= 110) {{
        decide(currentOffset > 0 ? "done" : "keep");
      }} else {{
        currentOffset = 0;
        elements.card.style.transform = "";
        elements.keepStamp.style.opacity = "0";
        elements.doneStamp.style.opacity = "0";
      }}
    }}

    elements.card.addEventListener("pointerup", finishPointer);
    elements.card.addEventListener("pointercancel", finishPointer);
    elements.keepButton.addEventListener("click", () => decide("keep"));
    elements.doneButton.addEventListener("click", () => decide("done"));
    elements.undoButton.addEventListener("click", undo);
    elements.resetButton.addEventListener("click", reset);

    elements.reviewAgainButton.addEventListener("click", () => {{
      const last = decisions.pop();
      if (!last) return;
      saveDecisions();
      render();
      showToast("Last card restored");
    }});

    elements.copyButton.addEventListener("click", async () => {{
      try {{
        await navigator.clipboard.writeText(elements.exportBox.value);
        showToast("Decisions copied");
      }} catch {{
        elements.exportBox.select();
        document.execCommand("copy");
        showToast("Decisions copied");
      }}
    }});

    if (elements.sendButton) {{
      elements.sendButton.addEventListener("click", async () => {{
        if (sending) return;
        sending = true;
        const label = elements.sendButton.textContent;
        elements.sendButton.disabled = true;
        elements.sendButton.textContent = "Sending...";
        try {{
          // Flush any queued swipe first; the agent is told what the server has stored.
          await saveChain;
          const response = await fetch("submit", {{ method: "POST" }});
          if (!response.ok) throw new Error((await response.text()) || response.statusText);
          const result = await response.json();
          sending = false;
          sentSignature = decisionSignature();
          elements.sendButton.disabled = true;
          elements.sendButton.textContent = "Sent to Copilot";
          showToast(`Sent ${{result.done}} Done and ${{result.keep}} Keep to Copilot`);
        }} catch (error) {{
          sending = false;
          elements.sendButton.disabled = false;
          elements.sendButton.textContent = label;
          showToast(`Could not send: ${{error.message || error}}`);
        }}
      }});
    }}

    elements.downloadButton.addEventListener("click", () => {{
      const payload = {{
        runTimestamp: RUN_TIMESTAMP,
        rulesVersion: RULES_VERSION,
        exportedAt: new Date().toISOString(),
        decisions: decisions.map((decision) => ({{
          ...decision,
          url: CANDIDATES.find((candidate) => candidate.id === decision.id)?.html_url,
        }})),
      }};
      const blob = new Blob([JSON.stringify(payload, null, 2)], {{ type: "application/json" }});
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `notification-decisions-${{RUN_TIMESTAMP}}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      showToast("JSON downloaded");
    }});

    document.addEventListener("keydown", (event) => {{
      if (event.target.matches("textarea, input")) return;
      if (event.key === "ArrowLeft" || event.key.toLowerCase() === "k") {{
        event.preventDefault();
        decide("keep");
      }} else if (event.key === "ArrowRight" || event.key.toLowerCase() === "d") {{
        event.preventDefault();
        decide("done");
      }} else if (event.key.toLowerCase() === "z") {{
        event.preventDefault();
        undo();
      }} else if (event.key.toLowerCase() === "o") {{
        event.preventDefault();
        const candidate = currentCandidate();
        if (candidate?.html_url) window.open(candidate.html_url, "_blank", "noopener,noreferrer");
      }}
    }});

    if (PERSISTENCE === "server") {{
      const exportLabel = document.querySelector('label[for="exportBox"]');
      if (exportLabel) exportLabel.textContent = "Saved automatically. Ask Copilot to \\"show my notification decisions\\", or paste this";
      loadServerDecisions().then(render);
    }} else {{
      render();
    }}
  </script>
</body>
</html>
"""


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate the reviewed GitHub notification swipe game."
    )
    parser.add_argument(
        "--run",
        dest="run_timestamp",
        help="Classified cache timestamp. Defaults to latest-classified-pointer.txt.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=CACHE_DIR / "notification-swipe-game.html",
        help="Generated HTML path.",
    )
    parser.add_argument(
        "--serve",
        action="store_true",
        help="Serve the generated game on loopback until the process stops.",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=0,
        help="Loopback port for --serve. Defaults to an available random port.",
    )
    parser.add_argument(
        "--canvas",
        action="store_true",
        help="Render for the notification canvas: decisions persist via a same-origin "
        "./decisions endpoint instead of browser local storage.",
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        help="Also write a JSON manifest of the deck's candidates to this path.",
    )
    args = parser.parse_args()
    if args.canvas and args.serve:
        parser.error("--canvas pages are served by the canvas extension, not --serve")
    return args


def make_game_handler(
    game_path: Path, route_token: str
) -> type[BaseHTTPRequestHandler]:
    route = f"/{route_token}/{quote(game_path.name)}"

    class GameHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def send_game(self, include_body: bool) -> None:
            path = urlsplit(self.path).path
            if path == route:
                payload = game_path.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header(
                    "Content-Security-Policy",
                    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; "
                    "script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
                )
            else:
                self.send_error(404)
                return

            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if include_body:
                self.wfile.write(payload)

        def do_GET(self) -> None:
            self.send_game(include_body=True)

        def do_HEAD(self) -> None:
            self.send_game(include_body=False)

    return GameHandler


def serve_game(game_path: Path, port: int) -> None:
    route_token = secrets.token_urlsafe(24)
    try:
        server = ThreadingHTTPServer(
            ("127.0.0.1", port),
            make_game_handler(game_path, route_token),
        )
    except OSError as error:
        raise RuntimeError(
            f"Could not start the swipe game on port {port}: {error}. "
            "Retry with --port 0."
        ) from error

    url = (
        f"http://127.0.0.1:{server.server_port}/"
        f"{route_token}/{quote(game_path.name)}"
    )
    print(f"url: {url}", flush=True)
    print("server: started", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def main() -> None:
    args = parse_args()
    timestamp, rules_version, candidates, already_actioned = load_candidates(
        args.run_timestamp
    )
    if not candidates:
        raise RuntimeError("No reviewed candidate notifications found")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        render_html(
            timestamp,
            rules_version,
            candidates,
            persistence="server" if args.canvas else "local",
        )
    )
    args.output.chmod(0o600)
    if args.manifest:
        args.manifest.parent.mkdir(parents=True, exist_ok=True)
        args.manifest.write_text(
            json.dumps(build_manifest(timestamp, rules_version, candidates))
        )
        args.manifest.chmod(0o600)
        print(f"manifest: {args.manifest}")
    print(f"output: {args.output}")
    print(f"candidates: {len(candidates)}")
    print(f"already actioned: {already_actioned}")
    print(f"run: {timestamp}")
    print(f"rules: {rules_version}", flush=True)
    if args.serve:
        serve_game(args.output, args.port)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError) as error:
        print(f"error: {error}", file=sys.stderr)
        raise SystemExit(1) from None
