/**
 * Renders the Rule Suggestions tab. Every string comes from agent-written files, so nothing is
 * parsed as HTML: text becomes text nodes, `code` spans become <code>, and only GitHub links become links.
 */

const INLINE = /`(?<code>[^`\n]+)`|\*\*(?<bold>[^*\n]+)\*\*|\[(?<label>[^\]\n]+)\]\((?<url>https:\/\/github\.com\/[^)\s\\]+)\)/g;

function el(tag, props = {}, ...children) {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (value === undefined || value === null || value === false) continue;
		if (key === "class") node.className = value;
		else if (key === "text") node.textContent = value;
		else node.setAttribute(key, value === true ? "" : String(value));
	}
	for (const child of children.flat(Infinity)) if (child !== null && child !== undefined && child !== false) node.append(child);
	return node;
}

const githubLink = (label, url) => el("a", { href: url, target: "_blank", rel: "noopener noreferrer", text: label });

/** Inline text with `code` spans and GitHub links; everything else stays plain text. */
function inline(text) {
	const parts = [];
	let offset = 0;
	for (const match of text.matchAll(INLINE)) {
		parts.push(text.slice(offset, match.index));
		const { code, bold, label, url } = match.groups;
		parts.push(code ? el("code", { text: code }) : bold ? el("strong", {}, inline(bold)) : githubLink(label, url));
		offset = match.index + match[0].length;
	}
	parts.push(text.slice(offset));
	return parts;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Plain names for the swipe pile's candidate rules (see RULES.md); unknown rules keep their ID. */
const BUCKETS = {
	"CANDIDATE-001": ["merged PR", "merged PRs"],
	"CANDIDATE-003": ["PR pending auto-merge", "PRs pending auto-merge"],
	"CANDIDATE-004": ["closed issue", "closed issues"],
	"CANDIDATE-005": ["bot-commented thread", "bot-commented threads"],
	"CANDIDATE-006": ["status-only notification", "status-only notifications"],
	"CANDIDATE-007": ["closed unmerged PR", "closed unmerged PRs"],
};
const bucketText = (rule, n) => (BUCKETS[rule] ? `${n} ${BUCKETS[rule][n === 1 ? 0 : 1]}` : `${rule} · ${n}`);

function list(title, items) {
	if (!items?.length) return null;
	return [el("h5", { text: title }), el("ul", {}, items.map((item) => el("li", {}, inline(item))))];
}

/** What a ready card says about its approval, keyed by the server's phase. */
const APPROVAL_TEXT = {
	sent: () => "Adding to RULES.md…",
	added: (a) => (a.rulesVersion ? `Added in rules v${a.rulesVersion}` : "Added"),
	failed: (a) => `Not added: ${a.detail ?? "no reason given"}`,
	unanswered: () => "The session hasn't answered yet",
};

function approvalControls(proposal, approval, onApprove) {
	const phase = approval?.phase;
	const note = phase ? el("span", { class: "approval", "data-phase": phase, role: "status", text: APPROVAL_TEXT[phase](approval) }) : null;
	if (phase === "sent" || phase === "added") return el("div", { class: "card-actions" }, note);
	const button = el("button", { type: "button", class: "primary", text: phase ? "Try again" : "Add rule", "aria-label": `${phase ? "Try again to add" : "Add"} ${proposal.id}: ${proposal.title}` });
	button.addEventListener("click", () => onApprove([proposal.id], button));
	return el("div", { class: "card-actions" }, button, note);
}

function card(proposal, approvals = {}, onApprove) {
	const buckets = Object.entries(proposal.buckets).filter(([, n]) => n > 0);
	const details = [
		list("Matches when", proposal.conditions),
		list("Keeps the thread when", proposal.exceptions),
		list("Risks", proposal.risks),
		proposal.examples.length ? [el("h5", { text: "Examples" }), el("ul", {}, proposal.examples.map((e) => el("li", {}, githubLink(e.label, e.url), e.note ? [" · ", inline(e.note)] : null)))] : null,
	].filter(Boolean);
	const approval = approvals[proposal.id];
	return el("li", { class: "card", "data-status": proposal.status, "data-approval": approval?.phase },
		el("div", { class: "card-head" },
			el("h4", { class: "card-title" }, inline(proposal.title)),
			el("span", { class: "matches", text: plural(proposal.matches.current, "card") })),
		el("div", { class: "chips" },
			el("code", { class: "chip id", text: proposal.id }),
			el("span", { class: "chip", text: proposal.origin === "new" ? "New" : "Carried over" }),
			buckets.map(([rule, n]) => el("span", { class: "chip", title: rule, text: bucketText(rule, n) })),
			proposal.matches.overrides ? el("span", { class: "chip warn", text: `${plural(proposal.matches.overrides, "reviewer override")} match` }) : null),
		el("p", { class: "card-summary" }, inline(proposal.summary)),
		proposal.status === "needs-evidence" && proposal.evidenceNeeded.length
			? el("div", { class: "promote" }, el("h5", { text: "What would make it ready" }), el("ul", {}, proposal.evidenceNeeded.map((item) => el("li", {}, inline(item)))))
			: null,
		details.length ? el("details", { class: "card-details" }, el("summary", { text: "How it matches" }), details) : null,
		proposal.status === "ready" && onApprove ? approvalControls(proposal, approval, onApprove) : null);
}

function section({ id, title, hint, action, proposals, empty, approvals, onApprove }) {
	return el("section", { class: "rule-section", "aria-labelledby": id },
		el("div", { class: "section-head" },
			el("h3", { id }, title, " ", el("span", { class: "count", text: String(proposals.length) })),
			action),
		hint ? el("p", { class: "muted hint" }, inline(hint)) : null,
		proposals.length ? el("ul", { class: "cards" }, proposals.map((p) => card(p, approvals, onApprove))) : el("p", { class: "muted empty", text: empty }));
}

function addAll(proposals, onApprove) {
	const cards = proposals.reduce((sum, p) => sum + p.matches.current, 0);
	const button = el("button", { type: "button", class: "primary", text: `Add all ${proposals.length}`, title: `Add ${proposals.map((p) => p.id).join(", ")} (up to ${plural(cards, "card")})` });
	button.addEventListener("click", () => onApprove(proposals.map((p) => p.id), button));
	return button;
}

/** Markdown report as headings and paragraphs, for runs without structured suggestions. */
function reportBlocks(report) {
	return report.split(/\r?\n\r?\n/).flatMap((paragraph) => {
		const heading = /^#{1,6} (?<title>[^\r\n]+)(?:\r?\n(?<body>[\s\S]*))?$/.exec(paragraph);
		if (!heading) return [el("p", { class: "report-block" }, inline(paragraph))];
		const { title, body } = heading.groups;
		return [el("h4", {}, inline(title)), body ? el("p", { class: "report-block" }, inline(body)) : null];
	});
}

/**
 * The tab body for one /api/rule-suggestions response. `onApprove(ruleIds, button)` sends the
 * user's click as approval of exactly those rules.
 */
export function renderRules(data, onApprove) {
	if (!data) return [el("p", { class: "muted", text: "No triage run yet." })];
	const { suggestions, report, error } = data;
	const nodes = [];
	if (error) nodes.push(el("p", { class: "warn-text", text: error }));
	if (!suggestions) {
		const waiting = el("p", { class: "muted empty-state", text: "Rule cards for this run aren't ready yet. The triage run writes them after its review stage, and this tab updates on its own." });
		if (!report) return [...nodes, waiting];
		return [...nodes, waiting, el("details", { class: "rule-section" }, el("summary", { text: "Read the text report meanwhile" }), el("div", { class: "report" }, reportBlocks(report)))];
	}

	const byStatus = (status) => suggestions.proposals.filter((p) => p.status === status).sort((a, b) => b.matches.current - a.matches.current);
	const ready = byStatus("ready");
	const pending = byStatus("needs-evidence");
	const rejected = byStatus("rejected");
	const approvals = data.approvals ?? {};
	const settled = (p) => ["sent", "added"].includes(approvals[p.id]?.phase);
	const addable = ready.filter((p) => !settled(p));
	const clearable = Math.min(suggestions.candidates.total, ready.reduce((sum, p) => sum + p.matches.current, 0));
	const share = suggestions.candidates.total ? clearable / suggestions.candidates.total : 0;

	const fill = el("span");
	fill.style.width = `${Math.round(share * 100)}%`;

	nodes.push(
		el("p", { class: "rules-summary" }, inline(suggestions.summary)),
		el("div", { class: "coverage" },
			el("p", {}, "Ready rules cover up to ", el("strong", { text: `${clearable} of ${suggestions.candidates.total}` }), " swipe cards"),
			el("div", { class: "bar", "aria-hidden": "true" }, fill),
			el("p", { class: "muted" }, "The pile: ", Object.entries(suggestions.candidates.byRule).map(([rule, n], i) => [i ? " · " : "", el("span", { title: rule, text: bucketText(rule, n) })]))),
		section({
			id: "rules-ready", title: "Ready to approve", proposals: ready, approvals, onApprove,
			hint: ready.length ? "Adding a rule writes it into RULES.md, then re-runs triage so the cards it covers leave the Swipe tab. Swipes on threads that haven't changed carry over." : null,
			action: addable.length > 1 ? addAll(addable, onApprove) : null,
			empty: "Nothing meets the bar in this run.",
		}),
		section({ id: "rules-pending", title: "Needs more evidence", proposals: pending, empty: "No candidates are waiting on evidence." }));
	if (rejected.length) {
		nodes.push(el("details", { class: "rule-section rejected" },
			el("summary", {}, el("h3", { class: "inline-heading" }, "Not proposed ", el("span", { class: "count", text: String(rejected.length) }))),
			el("ul", { class: "cards" }, rejected.map((p) => card(p)))));
	}
	if (report) nodes.push(el("details", { class: "rule-section" }, el("summary", { text: "Full report" }), el("div", { class: "report" }, reportBlocks(report))));
	return nodes;
}
