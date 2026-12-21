import { stat } from "node:fs/promises";
import path from "node:path";
import { CACHE_DIR, DeskError, readJson, readText } from "./store.mjs";
import { validateSuggestions } from "./suggestions.mjs";

const RUN_PATTERN = /^\d{8}T\d{6}Z$/;

export function validateRun(run) {
	if (typeof run !== "string" || !RUN_PATTERN.test(run)) {
		throw new DeskError("invalid_input", `Run must look like 20261008T012642Z; got ${JSON.stringify(run)}`);
	}
	return run;
}

/** The latest classified triage run, or undefined before the first run. */
export async function latestRun() {
	const text = await readText(path.join(CACHE_DIR, "latest-classified-pointer.txt"));
	return text === undefined ? undefined : validateRun(text.trim());
}

/**
 * The latest run's rule suggestions: the Markdown report, and the structured proposals when the
 * suggester wrote them. An invalid structured file is reported rather than hidden, and the report still shows.
 */
export async function readRuleSuggestions() {
	const run = await latestRun();
	if (!run) return null;
	const report = await readText(path.join(CACHE_DIR, `rule-suggestions-${run}.md`));
	const structuredFile = path.join(CACHE_DIR, `rule-suggestions-${run}.json`);
	let suggestions = null;
	let error = null;
	try {
		const value = await readJson(structuredFile);
		suggestions = value === undefined ? null : validateSuggestions(value, run);
	} catch (problem) {
		error = `${path.basename(structuredFile)} is not usable: ${problem.message}`;
	}
	return { run, at: runTime(run), report: report?.trim() || null, suggestions, error };
}

/** "20261217T185239Z" -> "2026-12-17T18:52:39Z" */
export function runTime(run) {
	return validateRun(run).replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z");
}

let cached;

/** Counts of one classified run, read from the triage skill's snapshot. Cached by file modification time. */
export async function runSummary(run) {
	const file = path.join(CACHE_DIR, `classified-${validateRun(run)}.ndjson`);
	let mtimeMs;
	try {
		({ mtimeMs } = await stat(file));
	} catch {
		throw new DeskError("not_found", `Triage run ${run} has no classified snapshot`);
	}
	if (cached?.file === file && cached.mtimeMs === mtimeMs) return cached.summary;

	const [metaLine, ...lines] = (await readText(file)).split("\n").filter(Boolean);
	const meta = JSON.parse(metaLine);
	const counts = { autoDone: 0, toSwipe: 0, overrides: 0, kept: 0, codenotify: 0 };
	for (const line of lines) {
		const record = JSON.parse(line);
		if (record.action === "auto_done") counts.autoDone++;
		else if (record.action === "candidate" && record.review_verdict === "uphold") counts.toSwipe++;
		else if (record.review_verdict === "override_keep") counts.overrides++;
		else counts.kept++;
		if (record.rule_id === "KEEP-006") counts.codenotify++;
	}
	const summary = { run, at: runTime(run), scope: meta.scope ?? null, rulesVersion: meta.rules_version ?? null, total: lines.length, ...counts };
	cached = { file, mtimeMs, summary };
	return summary;
}
