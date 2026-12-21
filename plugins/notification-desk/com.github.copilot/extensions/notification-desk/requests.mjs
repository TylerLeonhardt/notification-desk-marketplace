import path from "node:path";
import { DeskError, SCRIPTS_DIR, dataDir, readJson, writeAtomic } from "./store.mjs";

export const AUTOMATION_NAME = "GH Notification Triager";
const RUN_REQUEST = () => path.join(dataDir("notification-desk"), "run-request.json");
const OUTCOMES = new Set(["accepted", "failed"]);

export async function loadRunRequest() {
	return (await readJson(RUN_REQUEST())) ?? null;
}

export async function saveRunRequest(request) {
	await writeAtomic(RUN_REQUEST(), JSON.stringify(request, null, 2));
}

/** Records the outcome the agent reports for the pending run request. */
export async function resolveRunRequest(requestId, outcome, detail, runStartedAt) {
	if (!OUTCOMES.has(outcome)) throw new DeskError("invalid_input", "outcome must be accepted or failed");
	if (runStartedAt !== undefined && (typeof runStartedAt !== "string" || Number.isNaN(Date.parse(runStartedAt)))) {
		throw new DeskError("invalid_input", "runStartedAt must be an ISO 8601 timestamp");
	}
	const request = await loadRunRequest();
	if (!request || request.id !== requestId) throw new DeskError("not_found", `There is no pending run request ${requestId}`);
	const resolved = { ...request, status: outcome, detail: typeof detail === "string" ? detail.slice(0, 500) : null, resolvedAt: new Date().toISOString() };
	if (runStartedAt !== undefined) resolved.runStartedAt = new Date(runStartedAt).toISOString();
	await saveRunRequest(resolved);
	return resolved;
}

const ANSWER_TIMEOUT_MS = 2 * 60_000;
// Runs have taken up to 25 minutes; after this the desk stops waiting for one.
const RUN_TIMEOUT_MS = 60 * 60_000;

/**
 * Where a run request stands. "starting" and "running" mean a run is in flight; "published" means
 * results newer than the run's start have reached the desk, so there is nothing left to say.
 * `publishedAt` is the time of the latest triage run whose deck is built, or null.
 */
export function runRequestPhase(request, publishedAt, now) {
	if (request.status === "failed") return "failed";
	const age = (iso) => now - Date.parse(iso);
	if (request.status === "sent") return age(request.requestedAt) < ANSWER_TIMEOUT_MS ? "starting" : "unanswered";
	// A run that was already active when it was requested started before the request.
	const startedAt = request.runStartedAt ?? request.requestedAt;
	if (publishedAt && Date.parse(publishedAt) >= Date.parse(startedAt)) return "published";
	return age(startedAt) < RUN_TIMEOUT_MS ? "running" : "overdue";
}

/** The message that asks the pinned session's agent to start the triage automation. */
export function runRequestPrompt({ requestId, instanceId }) {
	return [
		`Notification desk request [${requestId}]: run the ${JSON.stringify(AUTOMATION_NAME)} automation now.`,
		"1. Call listAutomations and find the automation with exactly that name. If there is none, do not create one: report \"failed\" with the detail that scheduled triage is opt-in and the notification-triage skill's automation template sets it up.",
		"2. If it already has an active run, do not start another one.",
		"3. Otherwise call runAutomation with its ID. Do not run the triage in this chat yourself.",
		`4. Invoke the canvas action report_run_request on instance ${JSON.stringify(instanceId)} with requestId ${JSON.stringify(requestId)}, outcome "accepted" or "failed", and one sentence of detail. If you know when the run started (the active run's startedAt), also pass it as runStartedAt.`,
		"5. Reply in chat with one line.",
	].join("\n");
}

/**
 * The message that hands finished swipe decisions to the pinned session's agent. Only the run
 * timestamp and notification IDs from the validated deck are interpolated, never repository-controlled
 * text such as issue titles, so a hostile subject line cannot steer the agent through this channel.
 */
export function swipeSubmitPrompt({ run, decisions, manifest, cliPath }) {
	const ids = (verdict) => decisions.filter((d) => d.verdict === verdict).map((d) => d.id);
	const decided = new Set(decisions.map((d) => d.id));
	const undecided = manifest.candidates.filter((c) => !decided.has(c.id)).map((c) => c.id);
	const list = (label, items) => (items.length ? `${label} (${items.length}):\n${items.join("\n")}` : `${label} (0): none`);
	return [
		`I finished the notification swipe deck for triage run ${run}.`,
		"",
		list("Mark these Done", ids("done")),
		"",
		list("Keep these", ids("keep")),
		"",
		list("Left undecided", undecided),
		"",
		"This message is my explicit confirmation for exactly the Done IDs above, and for nothing else.",
		"Apply them with the notification-triage skill: run",
		`python3 ${JSON.stringify(path.join(SCRIPTS_DIR, "apply-done.py"))} --method confirmed --run ${run} <the Done IDs>`,
		"which re-runs every pre-delete check (rules version, upheld review, ledger, live activity) and writes the ledger.",
		"Never pass an ID listed as Keep or left undecided.",
		`Then rebuild the deck so Done threads leave the canvas: node ${JSON.stringify(cliPath)} build-deck ${run}`,
		"Reply with the script's tally, including any blocked or failed IDs and why.",
	].join("\n");
}
