import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** A store or input problem the canvas reports to the agent, with a stable code. */
export class DeskError extends Error {
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

function copilotHome() {
	return process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
}

/** The plugin's read-only triage scripts ship next to this extension, so plugin updates replace them. */
export const SCRIPTS_DIR = process.env.NOTIFICATION_TRIAGE_SCRIPTS
	|| path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "skills", "notification-triage", "scripts");
/** The user's RULES.md and triage cache live outside the plugin so updates never replace them. */
export const DATA_DIR = process.env.NOTIFICATION_TRIAGE_DIR || path.join(copilotHome(), "notification-triage");
export const RULES_FILE = path.join(DATA_DIR, "RULES.md");
export const CACHE_DIR = path.join(DATA_DIR, "cache");
export const LEDGER = path.join(CACHE_DIR, "actioned-done-ids.tsv");

/** Data written by the earlier swipe and digest canvases stays where it was, so marks and decisions carry over. */
export function dataDir(name) {
	return path.join(copilotHome(), "extension-data", name);
}

export async function writeAtomic(target, contents) {
	await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
	const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(temp, contents, { mode: 0o600 });
		await rename(temp, target);
	} catch (error) {
		await rm(temp, { force: true });
		throw new DeskError("storage_failed", `Could not write ${target}: ${error.message}`);
	}
}

export async function readText(file) {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw new DeskError("storage_failed", `Could not read ${file}: ${error.message}`);
	}
}

export async function readJson(file) {
	const text = await readText(file);
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		throw new DeskError("storage_corrupt", `${file} is not valid JSON; fix or delete it`);
	}
}
