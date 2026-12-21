#!/usr/bin/env node
import { readStatus } from "./desk.mjs";
import { publishDigestFile } from "./digest.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { DeskError, dataDir } from "./store.mjs";
import { validateSuggestions } from "./suggestions.mjs";
import { buildDeck } from "./swipe.mjs";
import { latestRun, validateRun } from "./triage.mjs";

const USAGE = `Notification desk store

  build-deck [run]        Build and store the swipe deck for a triage run (default: latest). Fetches recent
                          comments from GitHub through the triage skill's launcher.
  publish-digest <file>   Validate and store a codenotify-area-digest v2 JSON file for its repo. Caught-up
                          marks, skips and Done results carry over.
  check-suggestions <file> Validate a rule-suggestions-<run>.json file before the desk shows it.
  status                  Print what the canvas shows: latest run, swipe deck, digests, last run request.
  where                   Print the store directories.`;

const commands = {
	"build-deck": async ([run]) => {
		const target = run === undefined ? await latestRun() : validateRun(run);
		if (!target) throw new DeskError("not_found", "There is no triage run yet");
		return buildDeck(target);
	},
	"publish-digest": async ([file]) => {
		const digest = await publishDigestFile(file);
		return { repo: digest.repo, areas: digest.areas.length, prs: Object.keys(digest.prs).length, generatedAt: digest.generatedAt };
	},
	"check-suggestions": async ([file]) => {
		const run = /rule-suggestions-(?<run>\d{8}T\d{6}Z)\.json$/.exec(path.basename(file ?? ""))?.groups.run;
		if (!run) throw new DeskError("invalid_input", "Expected a rule-suggestions-<run>.json file");
		let value;
		try {
			value = JSON.parse(await readFile(file, "utf8"));
		} catch (error) {
			throw new DeskError("invalid_input", `Could not read ${file}: ${error.message}`);
		}
		const { proposals } = validateSuggestions(value, run);
		const count = (status) => proposals.filter((p) => p.status === status).length;
		return { valid: true, run, ready: count("ready"), needsEvidence: count("needs-evidence"), rejected: count("rejected") };
	},
	status: () => readStatus(),
	where: () => ({ swipe: dataDir("gh-notification-swipe"), digests: dataDir("codenotify-area-digest"), desk: dataDir("notification-desk") }),
};

const [name, ...rest] = process.argv.slice(2);
const command = commands[name];
if (!command) {
	process.stderr.write(`${USAGE}\n`);
	process.exitCode = name === undefined || name === "help" || name === "--help" ? 0 : 2;
} else {
	try {
		process.stdout.write(`${JSON.stringify(await command(rest), null, "\t")}\n`);
	} catch (error) {
		if (!(error instanceof DeskError)) throw error;
		process.stderr.write(`${error.code}: ${error.message}\n`);
		process.exitCode = 1;
	}
}
