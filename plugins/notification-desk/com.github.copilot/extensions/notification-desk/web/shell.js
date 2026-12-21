import { renderRules } from "/rules.js";

const runEl = document.getElementById("run");
const requestEl = document.getElementById("request");
const runButton = document.getElementById("run-now");
const tabsEl = document.getElementById("tabs");
const panelEl = document.getElementById("panel");
const placeholderEl = document.getElementById("placeholder");
const buildButton = document.getElementById("build");
const frameEl = document.getElementById("frame");
const rulesEl = document.getElementById("rules");
const rulesStatusEl = document.getElementById("rules-status");
const rulesBodyEl = document.getElementById("rules-body");

const POLL_MS = 20_000;

let status;
let active = decodeURIComponent(location.hash.slice(1)) || "swipe";
let busy = false;
let renderedTabs;
let renderedReport;
let rulesRequest;

const fmtTime = (iso) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const digestKey = (repo) => `digest:${repo}`;

const runStart = (r) => fmtTime(r.runStartedAt ?? r.requestedAt);
/** What the header says for each phase of the last run request; the server decides the phase. */
const REQUEST_TEXT = {
	starting: () => "Starting triage…",
	running: (r) => `Triage running since ${runStart(r)}`,
	published: () => "",
	unanswered: () => "The session has not answered the last run request",
	overdue: (r) => `No results from the triage started ${runStart(r)}`,
	failed: (r) => `Couldn't start triage: ${r.detail ?? "no reason given"}`,
};
const IN_FLIGHT = new Set(["starting", "running"]);

async function call(pathname, method = "GET", body = {}) {
	const res = await fetch(pathname, method === "GET" ? {} : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
	if (!res.ok) throw new Error(await res.text());
	return res.json();
}

function tabs() {
	const list = [];
	const swipe = status.swipe;
	list.push({ id: "swipe", label: "Swipe", count: swipe?.built ? `${swipe.total - swipe.decided} left` : "" });
	for (const d of status.digests) {
		list.push({
			id: digestKey(d.repo),
			label: `CODENOTIFY · ${d.repo}`,
			count: d.error ? "unreadable" : `${d.remaining} left`,
			stale: d.outdated ? "rules changed" : "",
		});
	}
	const rules = status.rules;
	const ruleCount = !rules || rules.ready === null ? "" : rules.adding ? `adding ${rules.adding}` : `${rules.ready} ready`;
	list.push({ id: "rules", label: "Rule Suggestions", count: ruleCount });
	return list;
}

function renderHeader() {
	const t = status.triage;
	if (!t) runEl.textContent = "No triage run yet.";
	else if (t.error) runEl.textContent = `Last triage ${fmtTime(t.run.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"))}: ${t.error}`;
	else runEl.textContent = `Last triage ${fmtTime(t.at)} · ${t.autoDone} auto-Done · ${t.toSwipe} to swipe · ${t.overrides} reviewer overrides · ${t.kept} kept (${t.codenotify} CODENOTIFY)`;

	const r = status.runRequest;
	let text = r ? REQUEST_TEXT[r.phase](r) : "";
	const runVersion = t?.rulesVersion;
	if (!IN_FLIGHT.has(r?.phase) && Number.isInteger(runVersion) && status.currentRulesVersion > runVersion) {
		text = `Rules changed since this run (v${runVersion} → v${status.currentRulesVersion}). Run triage to apply them; swipes can't be sent until then.`;
	}
	// Rewriting unchanged text on every poll would make screen readers announce it again.
	if (requestEl.textContent !== text) requestEl.textContent = text;
	requestEl.dataset.phase = r?.phase ?? "";
	requestEl.title = text && r.detail && r.phase !== "failed" ? r.detail : text;
	const inFlight = IN_FLIGHT.has(r?.phase);
	runButton.disabled = busy || inFlight;
	runButton.title = inFlight ? "A triage run is in progress" : "";
}

function renderTabs() {
	const list = tabs();
	if (!list.some((t) => t.id === active)) active = list[0].id;
	// Rebuilding unchanged tabs on every poll would drop keyboard focus.
	const key = JSON.stringify([active, list]);
	if (key === renderedTabs) return;
	renderedTabs = key;
	const hadFocus = tabsEl.contains(document.activeElement);
	tabsEl.replaceChildren(...list.map((t) => {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "tab";
		button.id = `tab-${t.id}`;
		button.setAttribute("role", "tab");
		button.setAttribute("aria-controls", "panel");
		button.setAttribute("aria-selected", String(t.id === active));
		button.tabIndex = t.id === active ? 0 : -1;
		button.append(t.label);
		for (const [cls, text] of [["count", t.count], ["stale", t.stale]]) {
			if (!text) continue;
			const span = document.createElement("span");
			span.className = cls;
			span.textContent = text;
			button.append(" ");
			button.append(span);
		}
		button.addEventListener("click", () => select(t.id));
		return button;
	}));
	panelEl.setAttribute("aria-labelledby", `tab-${active}`);
	if (hadFocus) document.getElementById(`tab-${active}`)?.focus();
}

function show({ src, message, build }) {
	placeholderEl.hidden = !message;
	placeholderEl.textContent = message ?? "";
	buildButton.hidden = !build;
	buildButton.disabled = busy || !!status.swipe?.building;
	frameEl.hidden = !src;
	// Only navigate when the view changes, so polling never resets a deck or digest mid-use.
	if (src && frameEl.getAttribute("src") !== src) frameEl.setAttribute("src", src);
	if (!src && frameEl.hasAttribute("src")) frameEl.removeAttribute("src");
}

function renderPanel() {
	rulesEl.hidden = active !== "rules";
	if (active === "rules") return show({});
	if (active.startsWith("digest:")) {
		const [owner, name] = active.slice("digest:".length).split("/");
		return show({ src: `/digest/${owner}__${name}/` });
	}
	const swipe = status.swipe;
	if (!swipe) return show({ message: "No triage run yet. Run triage to fill the swipe deck." });
	if (!swipe.built) {
		return show({
			message: swipe.building
				? `Building the swipe deck for run ${swipe.run}… this fetches recent comments from GitHub and can take a minute.`
				: `The swipe deck for run ${swipe.run} has not been built yet. The automation builds it; you can also build it now.`,
			build: true,
		});
	}
	if (!swipe.total) return show({ message: `Nothing to swipe in run ${swipe.run}.` });
	return show({ src: `/swipe/${swipe.run}/` });
}

async function refreshRules() {
	if (active !== "rules" || rulesRequest) return;
	rulesRequest = call("/api/rule-suggestions");
	let message;
	let data;
	try {
		data = await rulesRequest;
		message = data ? `Triage run ${fmtTime(data.at)}` : "";
	} catch (error) {
		message = `Could not load rule suggestions: ${error.message}`;
	} finally {
		rulesRequest = undefined;
	}
	if (rulesStatusEl.textContent !== message) rulesStatusEl.textContent = message;
	// Re-rendering unchanged suggestions on every poll would close open details and drop focus.
	const key = JSON.stringify(data ?? null);
	if (key === renderedReport) return;
	renderedReport = key;
	if (rulesBodyEl.contains(document.activeElement)) rulesEl.focus();
	rulesBodyEl.replaceChildren(...renderRules(data, approveRules));
}

/** Sends a click on Add rule; the session adds the rules and the desk then re-runs triage. */
async function approveRules(ruleIds, button) {
	if (busy || !renderedReport) return;
	const { run } = JSON.parse(renderedReport);
	busy = true;
	button.disabled = true;
	const previous = button.textContent;
	button.textContent = "Sending…";
	try {
		await call("/api/rule-suggestions/approve", "POST", { run, ruleIds });
		rulesStatusEl.textContent = `Sent ${ruleIds.join(", ")} to the desk chat to add.`;
	} catch (error) {
		rulesStatusEl.textContent = `Could not add ${ruleIds.join(", ")}: ${error.message}`;
		button.disabled = false;
		button.textContent = previous;
	} finally {
		busy = false;
	}
	await refresh();
}

function render() {
	if (!status) return;
	renderHeader();
	renderTabs();
	renderPanel();
	frameEl.title = tabs().find((t) => t.id === active)?.label ?? "Notification view";
	void refreshRules();
}

function select(id) {
	active = id;
	history.replaceState(null, "", `#${encodeURIComponent(id)}`);
	render();
	document.getElementById(`tab-${id}`)?.focus();
}

async function refresh() {
	try {
		status = await call("/api/status");
		render();
	} catch (error) {
		runEl.textContent = `Could not read the notification store: ${error.message}`;
	}
}

async function act(pathname) {
	if (busy) return;
	busy = true;
	render();
	try {
		status = await call(pathname, "POST");
	} catch (error) {
		requestEl.textContent = error.message;
	} finally {
		busy = false;
		render();
	}
}

tabsEl.addEventListener("keydown", (event) => {
	const ids = tabs().map((t) => t.id);
	const index = ids.indexOf(active);
	const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: ids.length - 1 }[event.key];
	if (next === undefined) return;
	event.preventDefault();
	select(ids[(next + ids.length) % ids.length]);
});
runButton.addEventListener("click", () => act("/api/run"));
buildButton.addEventListener("click", () => {
	// Show progress right away; the build call returns when the deck is ready.
	if (status.swipe) status.swipe.building = true;
	act("/api/build-deck");
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
setInterval(() => { if (!document.hidden && !busy) refresh(); }, POLL_MS);
refresh();
