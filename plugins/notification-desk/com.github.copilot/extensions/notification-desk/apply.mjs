import { execFile } from "node:child_process";
import path from "node:path";
import { DeskError, SCRIPTS_DIR } from "./store.mjs";

const APPLY_SCRIPT = path.join(SCRIPTS_DIR, "apply-done.py");
const TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Runs the notification-triage delete script, which owns every safety check
 * (rules version, eligibility, ledger, live activity) and the ledger write.
 * Returns { [notificationId]: { status, detail } }.
 */
export function runApply({ method, repo, ids, log }) {
	if (!ids.length) return Promise.resolve({});
	return new Promise((resolve, reject) => {
		execFile("python3", [APPLY_SCRIPT, "--method", method, "--repo", repo, "--json", ...ids], { timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
			// Exit 1 means some IDs were blocked; the per-ID results still describe them.
			const line = stdout.split("\n").find((l) => l.startsWith("results: "));
			if (!line) {
				log?.(`apply-done.py failed: ${stderr || error?.message}`);
				reject(new DeskError("apply_failed", (stderr || error?.message || "apply-done.py produced no results").trim().split("\n").pop()));
				return;
			}
			try {
				resolve(JSON.parse(line.slice("results: ".length)));
			} catch {
				reject(new DeskError("apply_failed", "apply-done.py printed unreadable results"));
			}
		});
	});
}
