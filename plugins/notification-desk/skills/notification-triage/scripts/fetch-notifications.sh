#!/usr/bin/env bash
# Fetch GitHub notifications and enrich each thread with actionability signals.
#
# Usage: fetch-notifications.sh [--all]
#   --all   include already-read notifications (adds ?all=true). Default: unread only.
#
# Writes NDJSON to a temp file (one enriched notification per line) and prints:
#   - the authenticated user's login
#   - the output file path
#   - a summary tally
# The first line of the output file is a meta object: {"me": "...", "count": N}.
set -euo pipefail

ALL=""
if [[ "${1:-}" == "--all" ]]; then
	ALL="all=true&"
fi

ME="$(gh api user --jq .login)"
# The bot whose comments carry CODENOTIFY ownership notices (`### @<login>` sections).
CODENOTIFY_BOT="${NOTIFICATION_TRIAGE_CODENOTIFY_BOT:-vs-code-engineering[bot]}"

# gh --paginate merges array responses into a single JSON array.
notifs="$(gh api "notifications?${ALL}per_page=100" --paginate)"
total="$(jq 'length' <<<"$notifs")"

OUT="$(mktemp -t gh-notif-triage-XXXXXX)"
printf '{"me":"%s","count":%s}\n' "$ME" "$total" >"$OUT"

# Enrich a single notification (JSON on $1) -> one NDJSON line appended to $OUT.
# gh api calls are captured into variables so the ONLY stdout is the final jq line,
# keeping parallel appends atomic (each line stays well under PIPE_BUF).
enrich_one() {
	local n="$1"
	local subject_type subject_url latest_url comments_url review_comments_url reviews_url
	subject_type="$(jq -r '.subject.type' <<<"$n")"
	subject_url="$(jq -r '.subject.url // empty' <<<"$n")"
	latest_url="$(jq -r '.subject.latest_comment_url // empty' <<<"$n")"

	# Fetch the subject (PR/issue) and latest comment as raw JSON; default to null.
	# NOTE: gh api still writes the error body to stdout on non-2xx (e.g. 404 for a
	# deleted comment) before exiting non-zero, so "cmd || echo null" would append a
	# second JSON value and produce invalid concatenated JSON. Capture first, then
	# overwrite with "null" on failure so we never keep a partial/error payload.
	local subj="null" c="null"
	local comments="[]" comments_complete="false"
	local review_comments="[]" review_comments_complete="false"
	local reviews="[]" reviews_complete="false"
	if [[ "$subject_url" == https://api.github.com/* ]]; then
		subj="$(gh api "$subject_url" 2>/dev/null)" || subj="null"
		[[ -z "$subj" ]] && subj="null"
		# GitHub computes mergeability lazily and returns null until it finishes.
		local attempt
		for attempt in 1 2 3; do
			[[ "$(jq -r 'if type == "object" and .state == "open" and has("mergeable") and .mergeable == null then "retry" else "ok" end' <<<"$subj")" == "retry" ]] || break
			sleep $((attempt * 3))
			subj="$(gh api "$subject_url" 2>/dev/null)" || subj="null"
			[[ -z "$subj" ]] && subj="null"
		done
	fi
	if [[ "$latest_url" == https://api.github.com/* ]]; then
		c="$(gh api "$latest_url" 2>/dev/null)" || c="null"
		[[ -z "$c" ]] && c="null"
	fi
	comments_url="$(jq -r 'if type == "object" then .comments_url // empty else empty end' <<<"$subj")"
	if [[ "$comments_url" == https://api.github.com/* ]]; then
		if comments="$(gh api "${comments_url}?per_page=100" --paginate 2>/dev/null)"; then
			[[ -z "$comments" ]] && comments="[]"
			comments_complete="true"
		else
			comments="[]"
		fi
	fi
	if [[ "$subject_type" == "PullRequest" ]]; then
		review_comments_url="$(jq -r 'if type == "object" then .review_comments_url // empty else empty end' <<<"$subj")"
		reviews_url="${subject_url}/reviews"
		if [[ "$review_comments_url" == https://api.github.com/* ]]; then
			if review_comments="$(gh api "${review_comments_url}?per_page=100" --paginate 2>/dev/null)"; then
				[[ -z "$review_comments" ]] && review_comments="[]"
				review_comments_complete="true"
			else
				review_comments="[]"
			fi
		fi
		if [[ "$reviews_url" == https://api.github.com/* ]]; then
			if reviews="$(gh api "${reviews_url}?per_page=100" --paginate 2>/dev/null)"; then
				[[ -z "$reviews" ]] && reviews="[]"
				reviews_complete="true"
			else
				reviews="[]"
			fi
		fi
	fi

	# Pass large API responses through files to avoid the OS argument-size limit.
	local temp_dir status
	temp_dir="$(mktemp -d -t gh-notif-enrich-XXXXXX)"
	printf '%s\n' "$subj" >"$temp_dir/subj.json"
	printf '%s\n' "$c" >"$temp_dir/comment.json"
	printf '%s\n' "$comments" >"$temp_dir/comments.json"
	printf '%s\n' "$review_comments" >"$temp_dir/review-comments.json"
	printf '%s\n' "$reviews" >"$temp_dir/reviews.json"

	# Assemble the enriched record in one type-safe jq pass. has()/type guards keep
	# boolean false distinct from "field absent / not fetched" (both -> null).
	if jq -nc \
		--argjson n "$n" \
		--slurpfile subj_file "$temp_dir/subj.json" \
		--slurpfile c_file "$temp_dir/comment.json" \
		--slurpfile comments_file "$temp_dir/comments.json" \
		--argjson comments_complete "$comments_complete" \
		--slurpfile review_comments_file "$temp_dir/review-comments.json" \
		--argjson review_comments_complete "$review_comments_complete" \
		--slurpfile reviews_file "$temp_dir/reviews.json" \
		--argjson reviews_complete "$reviews_complete" \
		--arg me "$ME" \
		--arg codenotify_bot "$CODENOTIFY_BOT" \
		'
		($subj_file[0] // null) as $subj |
		($c_file[0] // null) as $c |
		($comments_file[0] // []) as $comments |
		($review_comments_file[0] // []) as $review_comments |
		($reviews_file[0] // []) as $reviews |
		(if ($subj | type) == "object" then $subj else {} end) as $s |
		(if ($c | type) == "object" then $c else {} end) as $cm |
		(if ($comments | type) == "array" then $comments else [] end) as $ics |
		(if ($review_comments | type) == "array" then $review_comments else [] end) as $rcs |
		(if ($reviews | type) == "array" then $reviews else [] end) as $rs |
		(($ics | sort_by(.created_at // "") | last) // {}) as $newest_ic |
		($cm.body // "") as $body |
		($s.body // "") as $subject_body |
		($newest_ic.body // "") as $newest_ic_body |
		{
			id: $n.id,
			reason: $n.reason,
			unread: $n.unread,
			type: $n.subject.type,
			title: $n.subject.title,
			repo: $n.repository.full_name,
			updated_at: $n.updated_at,
			subject_author: ($s.user.login // null),
			state: ($s.state // null),
			merged: (if ($s | has("merged")) then $s.merged else null end),
			draft: (if ($s | has("draft")) then $s.draft else null end),
			mergeable: (if ($s | has("mergeable")) then $s.mergeable else null end),
			mergeable_state: ($s.mergeable_state // null),
			auto_merge: ($s.auto_merge != null),
			state_reason: ($s.state_reason // null),
			labels: [$s.labels[]?.name],
			latest_comment_author: ($cm.user.login // null),
			latest_comment_author_type: ($cm.user.type // null),
			latest_comment_mentions_me: (($body | ascii_downcase) | contains("@" + ($me | ascii_downcase))),
			code_notify: (($body | ascii_downcase) | contains("codenotify")),
			subject_body_mentions_me: (($subject_body | ascii_downcase) | contains("@" + ($me | ascii_downcase))),
			subject_body_code_notify: (($subject_body | ascii_downcase) | contains("codenotify")),
			issue_comments_complete: $comments_complete,
			issue_comment_count: (if $comments_complete then ($ics | length) else null end),
			newest_issue_comment_author: ($newest_ic.user.login // null),
			newest_issue_comment_author_type: ($newest_ic.user.type // null),
			newest_issue_comment_mentions_me: (($newest_ic_body | ascii_downcase) | contains("@" + ($me | ascii_downcase))),
			newest_issue_comment_code_notify: (($newest_ic_body | ascii_downcase) | contains("codenotify")),
			newest_issue_comment_is_duplicate_close: ($newest_ic_body | contains("We figured it'\''s covering the same as another one we already have")),
			newest_issue_comment_is_info_needed_close: ($newest_ic_body | contains("has been closed as it has been labeled with `info-needed`")),
			review_comments_complete: (if $n.subject.type == "PullRequest" then $review_comments_complete else null end),
			review_comment_count: (if $review_comments_complete then ($rcs | length) else null end),
			reviews_complete: (if $n.subject.type == "PullRequest" then $reviews_complete else null end),
			nonempty_review_body_count: (if $reviews_complete then ([$rs[]? | select(((.body // "") | length) > 0)] | length) else null end),
			review_bodies_mention_me: (if $reviews_complete then any($rs[]?; (((.body // "") | ascii_downcase) | contains("@" + ($me | ascii_downcase)))) else null end),
			review_bodies_code_notify: (if $reviews_complete then any($rs[]?; (((.body // "") | ascii_downcase) | contains("codenotify"))) else null end),
			code_notify_history: (
				if ($comments_complete and ($n.subject.type != "PullRequest" or ($review_comments_complete and $reviews_complete)))
				then any(($ics + $rcs + $rs)[]?; (((.body // "") | ascii_downcase) | contains("codenotify")))
				else null
				end
			),
			code_notify_history_complete: ($comments_complete and ($n.subject.type != "PullRequest" or ($review_comments_complete and $reviews_complete))),
			code_notify_me: (
				if $comments_complete
				then any($ics[]?; (.user.login == $codenotify_bot) and (((.body // "") | ascii_downcase) | contains("codenotify")) and ((.body // "") | test("(^|\\n)###[ \\t]+@" + $me + "[ \\t]*(\\r?\\n|$)"; "i")))
				else null
				end
			),
			code_notify_me_complete: $comments_complete,
			human_mentions_me: (
				if ($comments_complete and ($n.subject.type != "PullRequest" or ($review_comments_complete and $reviews_complete)))
				then any(($ics + $rcs + $rs)[]?; (.user.type == "User") and (((.body // "") | ascii_downcase) | contains("@" + ($me | ascii_downcase))))
				else null
				end
			),
			code_notify_unparsed: (
				if ($comments_complete and ($n.subject.type != "PullRequest" or ($review_comments_complete and $reviews_complete)))
				then any(([$ics[]? | select(.user.login != $codenotify_bot)] + $rcs + $rs)[]?; (((.body // "") | ascii_downcase) | contains("codenotify")))
				else null
				end
			),
			latest_comment_snippet: ($body | gsub("[\\n\\r]+"; " ") | .[0:200]),
			number: ($s.number // null),
			html_url: ($s.html_url // null)
		}' >>"$OUT"; then
		status=0
	else
		status=$?
	fi

	rm "$temp_dir/subj.json" "$temp_dir/comment.json" "$temp_dir/comments.json" \
		"$temp_dir/review-comments.json" "$temp_dir/reviews.json"
	rmdir "$temp_dir"
	return "$status"
}

# Enrich in parallel batches to keep it fast on large inboxes.
max_jobs=8
i=0
while IFS= read -r n; do
	enrich_one "$n" &
	i=$((i + 1))
	if ((i % max_jobs == 0)); then
		wait
		printf 'enriched %s/%s\r' "$i" "$total" >&2
	fi
done < <(jq -c '.[]' <<<"$notifs")
wait

echo "me: $ME"
echo "notifications: $total"
echo "output: $OUT"
