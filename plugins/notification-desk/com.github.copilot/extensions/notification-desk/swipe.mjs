import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DeskError, SCRIPTS_DIR, dataDir, readJson, readText, writeAtomic } from "./store.mjs";
import { runSummary, validateRun } from "./triage.mjs";

const DIR = dataDir("gh-notification-swipe");
const DECISIONS_FORMAT = "gh-notification-swipe-decisions";
const MANIFEST_FORMAT = "notification-swipe-manifest";
const FORMAT_VERSION = 1;
const LAUNCHER = path.join(SCRIPTS_DIR, "launch-swipe-game.py");
const GENERATE_TIMEOUT_MS = 180_000;
const NO_CANDIDATES = "No reviewed candidate notifications found";

const runDir = (run) => path.join(DIR, "runs", validateRun(run));

export function validateManifest(manifest, expectedRun) {
	const ok = manifest
		&& manifest.format === MANIFEST_FORMAT
		&& manifest.version === FORMAT_VERSION
		&& manifest.run === expectedRun
		&& Number.isInteger(manifest.rulesVersion)
		&& Array.isArray(manifest.candidates)
		&& manifest.candidates.every((c) => c && typeof c.id === "string");
	if (!ok) throw new DeskError("storage_corrupt", `Swipe deck for run ${expectedRun} has an unrecognized format`);
	return manifest;
}

/** The stored deck for a run, or undefined when it has not been built. */
export async function loadDeck(run) {
	const manifest = await readJson(path.join(runDir(run), "manifest.json"));
	if (manifest === undefined) return undefined;
	validateManifest(manifest, run);
	const html = manifest.candidates.length ? await readText(path.join(runDir(run), "deck.html")) : null;
	if (html === undefined) return undefined;
	return { manifest, html };
}

function runLauncher(args, env) {
	return new Promise((resolve, reject) => {
		execFile("python3", [LAUNCHER, ...args], { env, timeout: GENERATE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, _stdout, stderr) => {
			if (!error) return resolve();
			const detail = String(stderr || "").replace(/^error:\s*/m, "").trim() || error.message;
			reject(new DeskError("generation_failed", detail));
		});
	});
}

/**
 * Builds and stores the deck for a run with the triage skill's launcher, which owns every safety
 * check (rules version, upheld candidates, pending file, ledger exclusions) and fetches recent
 * comments from GitHub. A run with nothing left to swipe stores an empty deck.
 */
export async function buildDeck(run) {
	validateRun(run);
	const temp = await mkdtemp(path.join(os.tmpdir(), "notification-desk-"));
	const htmlPath = path.join(temp, "deck.html");
	const manifestPath = path.join(temp, "manifest.json");
	const args = ["--run", run, "--canvas", "--output", htmlPath, "--manifest", manifestPath];
	try {
		try {
			await runLauncher(args, process.env);
		} catch (error) {
			if (error.message.includes(NO_CANDIDATES)) {
				const { rulesVersion } = await runSummary(run);
				await writeAtomic(path.join(runDir(run), "manifest.json"), JSON.stringify({ format: MANIFEST_FORMAT, version: FORMAT_VERSION, run, rulesVersion, candidates: [] }));
				return { run, candidates: 0 };
			}
			// Host-injected tokens can lack org SSO authorization; fall back to the user's own gh login.
			if (!process.env.GITHUB_TOKEN && !process.env.GH_TOKEN) throw error;
			const { GITHUB_TOKEN, GH_TOKEN, ...userEnv } = process.env;
			await runLauncher(args, userEnv);
		}
		const manifest = validateManifest(JSON.parse(await readFile(manifestPath, "utf8")), run);
		await writeAtomic(path.join(runDir(run), "deck.html"), await readFile(htmlPath, "utf8"));
		await writeAtomic(path.join(runDir(run), "manifest.json"), JSON.stringify(manifest));
		const carried = await carryOverDecisions(run, manifest);
		return { run, candidates: manifest.candidates.length, carried };
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

/** Validates page-supplied decisions against the deck. Throws on anything unexpected. */
export function sanitizeDecisions(input, manifest) {
	if (!Array.isArray(input)) throw new DeskError("invalid_input", "decisions must be an array");
	const known = new Set(manifest.candidates.map((c) => c.id));
	const seen = new Set();
	return input.map((entry) => {
		if (!entry || typeof entry !== "object") throw new DeskError("invalid_input", "Each decision must be an object");
		const { id, verdict, decidedAt } = entry;
		if (typeof id !== "string" || !known.has(id)) throw new DeskError("invalid_input", `Unknown notification ID ${JSON.stringify(id)}`);
		if (seen.has(id)) throw new DeskError("invalid_input", `Duplicate decision for ${id}`);
		if (verdict !== "done" && verdict !== "keep") throw new DeskError("invalid_input", `Invalid verdict for ${id}`);
		if (typeof decidedAt !== "string" || Number.isNaN(Date.parse(decidedAt))) throw new DeskError("invalid_input", `Invalid decidedAt for ${id}`);
		seen.add(id);
		return { id, verdict, decidedAt };
	});
}

/** Saved decisions for a run, dropping ones whose candidates left the deck when it was rebuilt. */
export async function loadDecisions(run, manifest) {
	const file = path.join(runDir(run), "decisions.json");
	const stored = await readJson(file);
	if (stored === undefined) return [];
	if (stored?.format !== DECISIONS_FORMAT || stored.version !== FORMAT_VERSION || stored.run !== run || !Array.isArray(stored.decisions)) {
		throw new DeskError("storage_corrupt", `${file} has an unrecognized format; fix or delete it`);
	}
	const known = new Set(manifest.candidates.map((c) => c.id));
	return sanitizeDecisions(stored.decisions.filter((d) => d && known.has(d.id)), manifest);
}

export async function saveDecisions(run, manifest, decisions) {
	// Refuse to overwrite a corrupt file.
	await loadDecisions(run, manifest);
	const payload = {
		format: DECISIONS_FORMAT,
		version: FORMAT_VERSION,
		run,
		rulesVersion: manifest.rulesVersion,
		updatedAt: new Date().toISOString(),
		decisions: sanitizeDecisions(decisions, manifest),
	};
	await writeAtomic(path.join(runDir(run), "decisions.json"), JSON.stringify(payload, null, 2));
}

/** The newest earlier run with a deck, or undefined. */
async function previousDeckRun(run) {
	let names;
	try {
		names = await readdir(path.join(DIR, "runs"));
	} catch {
		return undefined;
	}
	return names.filter((name) => /^\d{8}T\d{6}Z$/.test(name) && name < run).sort().at(-1);
}

/**
 * Seeds a new deck with the previous deck's swipes on threads that have not changed since, so
 * re-running triage (for example after adding a rule) does not lose swipes that were not sent yet.
 * A thread with newer activity is asked about again. Never overwrites swipes saved for the new run.
 */
export async function carryOverDecisions(run, manifest) {
	if (!manifest.candidates.length || (await readJson(path.join(runDir(run), "decisions.json"))) !== undefined) return 0;
	const previous = await previousDeckRun(run);
	const deck = previous && (await loadDeck(previous).catch(() => undefined));
	if (!deck) return 0;
	const before = new Map(deck.manifest.candidates.map((c) => [c.id, c.updated_at]));
	const unchanged = new Set(manifest.candidates.filter((c) => c.updated_at && before.get(c.id) === c.updated_at).map((c) => c.id));
	const decisions = (await loadDecisions(previous, deck.manifest).catch(() => [])).filter((d) => unchanged.has(d.id));
	if (decisions.length) await saveDecisions(run, manifest, decisions);
	return decisions.length;
}

/** Done/Keep decisions with linked titles, for the agent. Read-only. */
export async function describeDecisions(run) {
	const deck = await loadDeck(run);
	if (!deck) throw new DeskError("not_found", `No swipe deck has been built for run ${run}`);
	const { manifest } = deck;
	const decisions = await loadDecisions(run, manifest);
	const byId = new Map(manifest.candidates.map((c) => [c.id, c]));
	const describe = (id) => {
		const c = byId.get(id);
		return { id, repo: c.repo, number: c.number, title: c.title, url: c.url, rule_id: c.rule_id };
	};
	const decided = new Set(decisions.map((d) => d.id));
	return {
		run,
		rulesVersion: manifest.rulesVersion,
		total: manifest.candidates.length,
		decided: decisions.length,
		done: decisions.filter((d) => d.verdict === "done").map((d) => describe(d.id)),
		keep: decisions.filter((d) => d.verdict === "keep").map((d) => describe(d.id)),
		undecided: manifest.candidates.filter((c) => !decided.has(c.id)).map((c) => c.id),
		note: "Selections only. Deleting requires explicit user confirmation and the notification-triage skill's pre-delete checks.",
	};
}
