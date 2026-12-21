import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { DeskError, LEDGER, dataDir as extensionDataDir, readJson, readText, writeAtomic } from "./store.mjs";

const DIGEST_FORMAT = "codenotify-area-digest";
const STATE_FORMAT = "codenotify-area-digest-state";
const FORMAT_VERSION = 2;
const PR_STATES = new Set(["merged", "open"]);
const SIZES = new Set(["tiny", "small", "medium", "large"]);
const REPO_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const AREA_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const NOTIFICATION_PATTERN = /^\d{1,20}$/;
const KINDS = new Set(["new", "refactor", "removal", "api", "fix", "test"]);
const MAX_DIGEST_BYTES = 8 * 1024 * 1024;

const dataDir = () => extensionDataDir("codenotify-area-digest");

export function validateRepo(repo) {
	if (typeof repo !== "string" || !REPO_PATTERN.test(repo)) {
		throw new DeskError("invalid_repo", `Repo must look like owner/name; got ${JSON.stringify(repo)}`);
	}
	return repo;
}

const repoKey = (repo) => validateRepo(repo).replace("/", "__");
const digestPath = (repo) => path.join(dataDir(), "digests", `${repoKey(repo)}.json`);
const statePath = (repo) => path.join(dataDir(), "state", `${repoKey(repo)}.json`);

const isString = (value, max = 20000) => typeof value === "string" && value.length <= max;
const isPrNumber = (value) => Number.isInteger(value) && value > 0;
const isTimestamp = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value));

function fail(message) {
	throw new DeskError("invalid_digest", message);
}

function checkPrList(list, prs, where) {
	if (!Array.isArray(list) || !list.every(isPrNumber)) fail(`${where}: prs must be an array of PR numbers`);
	for (const n of list) if (!prs[n]) fail(`${where}: PR #${n} is not in digest.prs`);
}

/** Validates the full digest shape so the page never has to guess. Throws on anything unexpected. */
export function validateDigest(digest) {
	if (!digest || typeof digest !== "object") fail("Digest must be an object");
	if (digest.format !== DIGEST_FORMAT || digest.version !== FORMAT_VERSION) {
		fail(`Digest must have format "${DIGEST_FORMAT}" and version ${FORMAT_VERSION}`);
	}
	validateRepo(digest.repo);
	if (!isString(digest.user, 100)) fail("user must be a string");
	if (!isTimestamp(digest.generatedAt)) fail("generatedAt must be a timestamp");
	if (!digest.period || !isTimestamp(digest.period.from) || !isTimestamp(digest.period.to)) fail("period.from/to must be timestamps");

	const prs = digest.prs;
	if (!prs || typeof prs !== "object" || Array.isArray(prs)) fail("prs must be an object keyed by PR number");
	if (!Number.isInteger(digest.rulesVersion)) fail("rulesVersion must be an integer");
	for (const [key, pr] of Object.entries(prs)) {
		const ok = pr && pr.number === Number(key) && isPrNumber(pr.number)
			&& isString(pr.title, 500) && isString(pr.url, 500) && pr.url.startsWith("https://github.com/")
			&& isString(pr.author, 100)
			&& PR_STATES.has(pr.state)
			&& (pr.state === "merged" ? isTimestamp(pr.mergedAt) : pr.mergedAt === null)
			&& NOTIFICATION_PATTERN.test(pr.notificationId ?? "")
			&& isTimestamp(pr.notificationUpdatedAt)
			&& typeof pr.mentionsMe === "boolean" && typeof pr.assignedMe === "boolean" && typeof pr.reviewRequestedMe === "boolean"
			&& Array.isArray(pr.myFiles) && pr.myFiles.length > 0 && pr.myFiles.every((f) => isString(f, 500))
			&& Array.isArray(pr.areas) && pr.areas.length > 0 && pr.areas.every((a) => AREA_PATTERN.test(a))
			&& (pr.state !== "open" || (pr.open && isString(pr.open.what, 1000) && SIZES.has(pr.open.size) && isString(pr.open.signal, 300)));
		if (!ok) fail(`prs[${key}] has an invalid shape`);
	}

	if (!Array.isArray(digest.areas) || digest.areas.length === 0) fail("areas must be a non-empty array");
	const areaIds = new Set();
	for (const area of digest.areas) {
		const where = `area ${JSON.stringify(area?.id)}`;
		if (!area || !AREA_PATTERN.test(area.id ?? "")) fail(`${where}: id must be kebab-case`);
		if (areaIds.has(area.id)) fail(`${where}: duplicate id`);
		areaIds.add(area.id);
		if (!isString(area.name, 100) || !isString(area.headline, 300) || !isString(area.summary, 4000)) fail(`${where}: name/headline/summary required`);
		if (!Array.isArray(area.paths) || !area.paths.every((p) => isString(p, 300))) fail(`${where}: paths must be strings`);
		if (!Array.isArray(area.themes) || area.themes.length === 0) fail(`${where}: themes required`);
		for (const theme of area.themes) {
			if (!theme || !isString(theme.title, 200) || !isString(theme.summary, 4000) || !KINDS.has(theme.kind)) fail(`${where}: invalid theme`);
			if (!Array.isArray(theme.files) || !theme.files.every((f) => isString(f, 500))) fail(`${where}: theme files must be strings`);
			checkPrList(theme.prs, prs, `${where} theme ${JSON.stringify(theme.title)}`);
			if (theme.prs.length === 0 || theme.prs.some((n) => prs[n].state !== "merged")) fail(`${where} theme ${JSON.stringify(theme.title)}: themes list merged PRs only`);
		}
		if (!Array.isArray(area.watch)) fail(`${where}: watch must be an array`);
		for (const item of area.watch) {
			if (!item || !isString(item.text, 2000)) fail(`${where}: invalid watch item`);
			checkPrList(item.prs, prs, `${where} watch`);
		}
	}
	for (const pr of Object.values(prs)) {
		for (const a of pr.areas) if (!areaIds.has(a)) fail(`prs[${pr.number}] maps to unknown area ${a}`);
	}
	return digest;
}

export async function loadDigest(repo) {
	const digest = await readJson(digestPath(repo));
	if (digest === undefined) return undefined;
	try {
		return validateDigest(digest);
	} catch (error) {
		throw new DeskError("storage_corrupt", `Stored digest for ${repo} is invalid: ${error.message}`);
	}
}

/** Reads a digest JSON file the agent prepared, validates it, and stores it for its repo. */
export async function publishDigestFile(file) {
	if (typeof file !== "string" || !path.isAbsolute(file) || !file.endsWith(".json")) {
		throw new DeskError("invalid_input", "path must be an absolute path to a .json file");
	}
	let info;
	try {
		info = await stat(file);
	} catch (error) {
		throw new DeskError("not_found", `Could not read ${file}: ${error.message}`);
	}
	if (!info.isFile() || info.size > MAX_DIGEST_BYTES) throw new DeskError("invalid_input", `${file} is not a regular file under 8 MB`);
	const digest = await readJson(file);
	if (digest === undefined) throw new DeskError("not_found", `${file} does not exist`);
	validateDigest(digest);
	await writeAtomic(digestPath(digest.repo), JSON.stringify(digest));
	return digest;
}

/** Repositories with a stored digest file, valid or not. */
export async function listRepos() {
	let names;
	try {
		names = await readdir(path.join(dataDir(), "digests"));
	} catch (error) {
		if (error.code === "ENOENT") return [];
		throw new DeskError("storage_failed", `Could not list digests: ${error.message}`);
	}
	return names
		.filter((n) => n.endsWith(".json"))
		.map((n) => n.slice(0, -5).replace("__", "/"))
		.filter((repo) => REPO_PATTERN.test(repo))
		.sort();
}

/** Latest Done ledger entry per notification ID in the digest, so triage removals show here too. */
export async function readLedger(digest) {
	const text = await readText(LEDGER);
	if (text === undefined) return {};
	const wanted = new Set(Object.values(digest.prs).map((p) => p.notificationId));
	const out = {};
	for (const line of text.split("\n").slice(1)) {
		const [id, at, , reason = ""] = line.split("\t");
		if (!wanted.has(id) || !at) continue;
		const iso = at.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z");
		if (!out[id] || iso > out[id].at) out[id] = { at: iso, rule: reason.split(":")[0].slice(0, 20) };
	}
	return out;
}

/** PRs in the digest that are not Done, by the same rule the digest page uses. */
export function remainingPrs(digest, state, ledger) {
	return Object.values(digest.prs).filter((pr) => {
		if (["done", "skip"].includes(state.results[pr.notificationId]?.status)) return false;
		const entry = ledger[pr.notificationId];
		return !(entry && entry.at >= pr.notificationUpdatedAt);
	}).length;
}

const RESULT_STATUSES = new Set(["done", "skip", "blocked", "failed", "still_listed"]);

/** A map of PR number to the time the user made a per-PR choice. */
function prTimes(input, name) {
	const out = {};
	for (const [key, at] of Object.entries(input ?? {})) {
		if (!isPrNumber(Number(key)) || !isTimestamp(at)) throw new DeskError("invalid_input", `Invalid ${name} entry ${key}`);
		out[key] = at;
	}
	return out;
}

function sanitizeState(input, repo) {
	if (!input || typeof input !== "object") throw new DeskError("invalid_input", "state must be an object");
	const caughtUp = {};
	for (const [areaId, entry] of Object.entries(input.caughtUp ?? {})) {
		if (!AREA_PATTERN.test(areaId)) throw new DeskError("invalid_input", `Invalid area id ${JSON.stringify(areaId)}`);
		if (!entry || !isTimestamp(entry.at) || !Array.isArray(entry.prs) || !entry.prs.every(isPrNumber)) {
			throw new DeskError("invalid_input", `Invalid caught-up entry for ${areaId}`);
		}
		caughtUp[areaId] = { at: entry.at, prs: [...new Set(entry.prs)] };
	}
	const skipped = prTimes(input.skipped, "skipped");
	const dismissed = prTimes(input.dismissed, "dismissed");
	const results = {};
	for (const [nid, entry] of Object.entries(input.results ?? {})) {
		if (!NOTIFICATION_PATTERN.test(nid) || !entry || !RESULT_STATUSES.has(entry.status) || !isTimestamp(entry.at) || !isString(entry.detail ?? "", 1000)) {
			throw new DeskError("invalid_input", `Invalid result entry ${nid}`);
		}
		results[nid] = { status: entry.status, at: entry.at, detail: entry.detail ?? "" };
	}
	return { format: STATE_FORMAT, version: FORMAT_VERSION, repo, caughtUp, skipped, dismissed, results };
}

export async function loadState(repo) {
	const file = statePath(repo);
	const stored = await readJson(file);
	if (stored === undefined) return sanitizeState({}, repo);
	if (stored.format !== STATE_FORMAT || stored.repo !== repo) {
		throw new DeskError("storage_corrupt", `${file} has an unrecognized format; fix or delete it`);
	}
	// v1 state only had caught-up marks, which carry over unchanged.
	if (stored.version === 1) return sanitizeState({ caughtUp: stored.caughtUp }, repo);
	if (stored.version !== FORMAT_VERSION) throw new DeskError("storage_corrupt", `${file} has unsupported version ${stored.version}`);
	return sanitizeState(stored, repo);
}

export async function saveState(repo, input) {
	// Refuse to overwrite a corrupt file.
	await loadState(repo);
	const state = sanitizeState(input, repo);
	await writeAtomic(statePath(repo), JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2));
	return state;
}

export const mergedPrsOf = (digest, areaId) => Object.values(digest.prs).filter((p) => p.state === "merged" && p.areas.includes(areaId));
export const openPrsOf = (digest, areaId) => Object.values(digest.prs).filter((p) => p.state === "open" && p.areas.includes(areaId));

/** Joins digest and state for the agent: caught-up marks, skips, and Done results per area. */
export function describeProgress(digest, state) {
	const result = (pr) => state.results[pr.notificationId]?.status ?? null;
	return {
		repo: digest.repo,
		generatedAt: digest.generatedAt,
		rulesVersion: digest.rulesVersion,
		areas: digest.areas.map((area) => {
			const merged = mergedPrsOf(digest, area.id);
			const open = openPrsOf(digest, area.id);
			return {
				id: area.id,
				name: area.name,
				caughtUpAt: state.caughtUp[area.id]?.at ?? null,
				merged: { total: merged.length, done: merged.filter((p) => ["done", "skip"].includes(result(p))).length, kept: merged.filter((p) => result(p) === "blocked").map((p) => ({ number: p.number, detail: state.results[p.notificationId].detail })) },
				open: { total: open.length, skipped: open.filter((p) => state.skipped[p.number]).map((p) => p.number) },
			};
		}),
		note: "Read-only. Marking an area caught up, skipping an open PR, or marking a merged PR that mentions you Done in the canvas marks notifications Done through apply-done.py (AUTO-025/AUTO-026/AUTO-025M).",
	};
}
