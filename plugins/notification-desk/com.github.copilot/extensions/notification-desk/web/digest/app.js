let data;
let dataJson;
let selected;
let busy = false;

const statusEl = document.getElementById("status");
const mainEl = document.getElementById("main");
const areasEl = document.getElementById("areas");

function el(tag, props = {}, ...children) {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (value === undefined || value === null || value === false) continue;
		if (key === "class") node.className = value;
		else if (key === "text") node.textContent = value;
		else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
		else node.setAttribute(key, value === true ? "" : String(value));
	}
	for (const child of children.flat(Infinity)) if (child !== null && child !== undefined && child !== false) node.append(child);
	return node;
}

const say = (message) => { statusEl.textContent = message; };
const fmtDate = (iso) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const prsOf = (areaId, state) => Object.values(data.digest.prs).filter((p) => p.state === state && p.areas.includes(areaId));
const resultOf = (pr) => data.state.results[pr.notificationId];
const ledgerDone = (pr) => {
	const entry = data.ledger?.[pr.notificationId];
	return entry && entry.at >= pr.notificationUpdatedAt ? entry : undefined;
};
const isDone = (pr) => ["done", "skip"].includes(resultOf(pr)?.status) || !!ledgerDone(pr);
const link = (pr, text) => el("a", { href: pr.url, target: "_blank", rel: "noopener noreferrer", text: text ?? `#${pr.number}` });

async function load() {
	const res = await fetch("data");
	if (res.status === 404) {
		mainEl.replaceChildren(el("p", { class: "empty", text: "No digest yet. The next triage run publishes one." }));
		return;
	}
	if (!res.ok) throw new Error(await res.text());
	const text = await res.text();
	// Background refreshes must not replace DOM mid-click unless something changed.
	if (text === dataJson) return;
	dataJson = text;
	data = JSON.parse(text);
	const fromHash = decodeURIComponent(location.hash.slice(1));
	const ids = visibleAreas().map((a) => a.id);
	selected = ids.includes(fromHash) ? fromHash : (selected && ids.includes(selected) ? selected : ids[0]);
	render();
}

async function post(pathname, body, working) {
	if (busy) return;
	busy = true;
	say(working);
	render();
	try {
		const res = await fetch(pathname, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
		if (!res.ok) throw new Error(await res.text());
		data.state = await res.json();
		dataJson = JSON.stringify(data);
		return true;
	} catch (error) {
		say(`Something went wrong: ${error.message}`);
		return false;
	} finally {
		busy = false;
		render();
	}
}

async function markCaughtUp(area, caughtUp) {
	const ok = await post("caught-up", { area: area.id, caughtUp }, caughtUp ? `Marking ${area.name} caught up and clearing its merged PRs… this can take a minute.` : `Unmarking ${area.name}…`);
	if (!ok) return;
	if (!caughtUp) return say(`${area.name} is no longer marked caught up. PRs already marked Done stay Done.`);
	const merged = prsOf(area.id, "merged");
	const done = merged.filter(isDone).length;
	const kept = merged.length - done;
	say(`${area.name}: ${done} merged PR${done === 1 ? "" : "s"} marked Done${kept ? `, ${kept} kept in your inbox (see the reasons below)` : ""}.`);
}

const remainingMerged = (area) => prsOf(area.id, "merged").filter((p) => !isDone(p));
/** Merged PRs the digest gained after the area was last marked caught up. Only catching up again covers them. */
const uncoveredMerged = (area) => {
	const caught = data.state.caughtUp[area.id];
	return caught ? remainingMerged(area).filter((p) => !caught.prs.includes(p.number)) : [];
};
const catchUpLabel = (count) => `Mark caught up · Done ${count} merged PR${count === 1 ? "" : "s"}`;
/** A merged PR that only its mention keeps in the inbox: its areas are caught up and cover it. */
const canDismiss = (pr) => pr.mentionsMe && !isDone(pr) && pr.areas.every((a) => data.state.caughtUp[a]?.prs.includes(pr.number));

async function dismiss(pr) {
	const ok = await post("dismiss", { pr: pr.number }, `Marking #${pr.number} Done…`);
	if (!ok) return;
	const result = resultOf(pr);
	if (!isDone(pr)) return say(`#${pr.number} was kept: ${result?.detail || "see its row"}.`);
	say(result?.status === "skip" && result.detail ? `#${pr.number} cleared: ${result.detail}.` : `#${pr.number} marked Done. New activity brings it back.`);
}
const remainingOpen = (area) => prsOf(area.id, "open").filter((p) => !isDone(p))
	.sort((a, b) => Number(!!data.state.skipped[a.number]) - Number(!!data.state.skipped[b.number]) || b.number - a.number);
const visibleAreas = () => data.digest.areas.filter((a) => remainingMerged(a).length || remainingOpen(a).length);

const selectedOpen = () => Object.keys(data.state.skipped)
	.map((n) => data.digest.prs[n])
	.filter((p) => p && p.state === "open" && !isDone(p));

async function toggleSkip(pr, skip) {
	try {
		const res = await fetch("skip", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pr: pr.number, skip }) });
		if (!res.ok) throw new Error(await res.text());
		data.state = await res.json();
		dataJson = JSON.stringify(data);
	} catch (error) {
		say(`Could not save: ${error.message}`);
	}
	render();
}

async function applySkipped() {
	const picked = selectedOpen();
	if (!picked.length) return;
	const ok = await post("apply-skipped", {}, `Marking ${picked.length} open PR${picked.length === 1 ? "" : "s"} Done…`);
	if (!ok) return;
	const kept = picked.filter((p) => !isDone(p));
	say(`${picked.length - kept.length} marked Done${kept.length ? `; ${kept.length} kept (reason shown on each)` : ""}. New activity brings them back.`);
}

function renderNav() {
	areasEl.replaceChildren(...visibleAreas().map((area) => {
		const merged = remainingMerged(area);
		const open = remainingOpen(area).filter((p) => !data.state.skipped[p.number]);
		const uncovered = uncoveredMerged(area).length;
		const kept = data.state.caughtUp[area.id] ? merged.length - uncovered : 0;
		const parts = [
			open.length ? `${open.length} open to decide` : "",
			merged.length - kept ? `${merged.length - kept} merged` : "",
			kept ? `${kept} merged kept` : "",
		].filter(Boolean);
		return el("li", {}, el("button", {
			type: "button",
			"aria-current": selected === area.id ? "true" : "false",
			onclick: () => select(area.id),
		}, el("span", { class: "name", text: area.name }), el("span", { class: "count", text: "" }),
		el("span", { class: "sub", text: parts.join(" · ") || "Nothing left" })));
	}));
}

function badges(pr) {
	return [
		pr.assignedMe ? el("span", { class: "badge warn", text: "assigned to you" }) : null,
		pr.reviewRequestedMe ? el("span", { class: "badge warn", text: "review requested" }) : null,
		pr.mentionsMe ? el("span", { class: "badge warn", text: "mentions you" }) : null,
	];
}

function resultBadge(pr) {
	const r = resultOf(pr);
	const fromLedger = ledgerDone(pr);
	if (fromLedger && !["done", "skip"].includes(r?.status)) {
		return el("span", { class: "badge ok", text: fromLedger.rule === "AUTO-029" ? "Done · merge conflicts" : `Done · ${fromLedger.rule}` });
	}
	if (!r) return null;
	if (isDone(pr)) return el("span", { class: "badge ok", text: "Done" });
	return el("span", { class: "badge warn", title: r.detail, text: `kept: ${r.detail || r.status}` });
}

function mergedRow(pr) {
	return el("li", {},
		link(pr),
		el("span", {}, pr.title, " ", badges(pr), resultBadge(pr)),
		el("span", { class: "meta" }, `${pr.author} · merged ${fmtDate(pr.mergedAt)}`,
			canDismiss(pr) ? el("button", { type: "button", class: "secondary row-done", disabled: busy, "aria-label": `Mark #${pr.number} Done`, title: "Mark this PR Done even though it mentions you", onclick: () => dismiss(pr) }, "Done") : null));
}

function openCard(pr) {
	const ticked = !!data.state.skipped[pr.number];
	const done = isDone(pr);
	const id = `skip-${pr.number}`;
	return el("li", { class: `open-pr${ticked ? " skipped" : ""}` },
		el("div", { class: "open-head" },
			el("input", { type: "checkbox", id, checked: ticked, disabled: busy || done, onchange: (e) => toggleSkip(pr, e.target.checked) }),
			link(pr),
			el("label", { for: id, class: "t-title", text: pr.title }),
			el("span", { class: "meta", text: `${pr.author} · ${pr.open.size}` })),
		el("p", { text: pr.open.what }),
		el("p", { class: "signal" }, el("span", { class: "muted", text: "Signal: " }), pr.open.signal, " ", badges(pr), resultBadge(pr)));
}

function renderArea(area) {
	const caught = data.state.caughtUp[area.id];
	const merged = remainingMerged(area);
	const open = remainingOpen(area);
	const uncovered = uncoveredMerged(area);
	const pending = merged.filter((p) => !uncovered.includes(p) && (!resultOf(p) || ["failed", "still_listed"].includes(resultOf(p).status)));
	const kept = merged.length - pending.length - uncovered.length;

	const actions = !merged.length ? null : caught
		? el("div", { class: "area-actions" },
			el("span", { class: "ok-text", text: `✓ Caught up ${fmtDate(caught.at)}${kept ? ` · ${kept} kept in your inbox (reason on each)` : ""}` }),
			uncovered.length ? el("span", { class: "muted", text: `${uncovered.length} merged since then` }) : null,
			uncovered.length ? el("button", { type: "button", disabled: busy, onclick: () => markCaughtUp(area, true) }, catchUpLabel(uncovered.length)) : null,
			pending.length ? el("button", { type: "button", disabled: busy, onclick: () => post("retry", {}, "Marking the remaining merged PRs Done…").then((ok) => ok && say("Done. Anything kept shows its reason below.")) }, `Mark ${pending.length} remaining Done`) : null,
			el("button", { type: "button", class: "secondary", disabled: busy, onclick: () => markCaughtUp(area, false) }, "Mark not caught up"))
		: el("div", { class: "area-actions" },
			el("button", { type: "button", disabled: busy, onclick: () => markCaughtUp(area, true) }, catchUpLabel(merged.length)),
			el("span", { class: "muted", text: "PRs with activity after this digest, or that mention you, stay in your inbox." }));

	const shown = new Set([...merged, ...open].map((p) => p.number));
	const watchItems = area.watch.filter((w) => !w.prs.length || w.prs.some((n) => shown.has(n)));
	const watch = watchItems.length ? el("section", { class: "watch", "aria-label": "Worth a look" },
		el("h3", { text: "Worth a look" }),
		el("ul", {}, watchItems.map((w) => el("li", {}, w.text, " ", w.prs.filter((n) => shown.has(n)).map((n) => [link(data.digest.prs[n]), " "]))))) : null;

	const themes = area.themes
		.map((theme) => ({ theme, prs: theme.prs.map((n) => data.digest.prs[n]).filter((p) => shown.has(p.number)) }))
		.filter((t) => t.prs.length)
		.map(({ theme, prs }, index) => el("details", { class: "theme", open: index < 2 },
			el("summary", {},
				el("span", { class: `kind ${theme.kind}`, text: theme.kind }),
				el("span", { class: "t-title", text: theme.title }),
				el("span", { class: "t-meta", text: `${prs.length} PR${prs.length === 1 ? "" : "s"}` })),
			el("div", { class: "body" },
				el("p", { text: theme.summary }),
				theme.files.length ? el("ul", { class: "files", "aria-label": "Key files" }, theme.files.map((f) => el("li", {}, el("code", { text: f })))) : null,
				el("ul", { class: "prs" }, prs.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt)).map(mergedRow)))));

	// replaceChildren would print an absent section as the text "null".
	mainEl.replaceChildren(...[
		el("h2", { text: area.name }),
		area.paths.length ? el("p", { class: "paths muted" }, area.paths.map((p) => el("code", { text: p }))) : null,
		el("p", { class: "headline", text: area.headline }),
		el("p", { class: "summary", text: area.summary }),
		open.length ? el("section", { "aria-labelledby": "open-h" },
			el("h3", { id: "open-h", class: "section", text: `Open PRs to decide (${open.length}) · tick the ones not worth engaging` }),
			el("ul", { class: "open-list" }, open.map(openCard))) : null,
		merged.length ? el("h3", { class: "section", text: `What changed · merged (${merged.length})` }) : null,
		actions,
		watch,
		...themes,
	].filter(Boolean));
}

function render() {
	if (!data) return;
	const { digest } = data;
	document.getElementById("title").textContent = `CODENOTIFY digest · ${digest.repo}`;
	document.getElementById("subtitle").textContent =
		`${Object.keys(digest.prs).length} PRs that notified you as a code owner, ${fmtDate(digest.period.from)} to ${fmtDate(digest.period.to)} · built ${new Date(digest.generatedAt).toLocaleString()}`;
	const picked = selectedOpen().length;
	const batch = document.getElementById("batch");
	batch.textContent = picked ? `Done ${picked} selected open PR${picked === 1 ? "" : "s"}` : "No open PRs selected";
	batch.disabled = busy || !picked;
	const areas = visibleAreas();
	if (!areas.some((a) => a.id === selected)) selected = areas[0]?.id;
	renderNav();
	if (!selected) {
		mainEl.replaceChildren(el("p", { class: "empty", text: "All caught up. Everything in this digest is Done; anything with new activity is back in your inbox." }));
		return;
	}
	renderArea(digest.areas.find((a) => a.id === selected));
}

function select(id) {
	selected = id;
	history.replaceState(null, "", `#${encodeURIComponent(id)}`);
	render();
	mainEl.focus();
}

document.getElementById("batch").addEventListener("click", applySkipped);
const refresh = () => { if (!document.hidden && !busy) load().catch(() => {}); };
document.addEventListener("visibilitychange", refresh);
// The automation republishes the digest; pick it up without a reload.
setInterval(refresh, 30_000);
load().catch((error) => {
	mainEl.replaceChildren(el("p", { class: "empty", text: `Could not load the digest: ${error.message}` }));
});
