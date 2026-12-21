import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const root = await mkdtemp(path.join(os.tmpdir(), "notification-desk-package-"));
delete process.env.NOTIFICATION_TRIAGE_SCRIPTS;
process.env.COPILOT_HOME = path.join(root, "copilot");
delete process.env.NOTIFICATION_TRIAGE_DIR;

const { DATA_DIR, RULES_FILE, SCRIPTS_DIR } = await import("../com.github.copilot/extensions/notification-desk/store.mjs");

after(() => rm(root, { recursive: true, force: true }));

const where = (env) => JSON.parse(execFileSync("python3", [path.join(SCRIPTS_DIR, "triage_cache.py"), "where"], { env: { ...process.env, ...env }, encoding: "utf8" }));

test("the desk finds the scripts bundled in the plugin's skill", async () => {
	for (const script of ["apply-done.py", "launch-swipe-game.py", "triage_cache.py", "fetch-notifications.sh"]) {
		await access(path.join(SCRIPTS_DIR, script));
	}
});

test("the desk and the scripts agree on the data directory, and first use seeds the starter rules", async () => {
	assert.equal(DATA_DIR, path.join(process.env.COPILOT_HOME, "notification-triage"));
	const paths = where({});
	assert.equal(paths.data, DATA_DIR);
	assert.equal(paths.rules, RULES_FILE);
	assert.match(await readFile(RULES_FILE, "utf8"), /^Rules version: `1`$/m);
});

test("existing rules are never overwritten, and NOTIFICATION_TRIAGE_DIR moves the data", async () => {
	const custom = path.join(root, "custom");
	where({ NOTIFICATION_TRIAGE_DIR: custom });
	const rules = path.join(custom, "RULES.md");
	await writeFile(rules, "# Mine\n\nRules version: `42`\n");
	const paths = where({ NOTIFICATION_TRIAGE_DIR: custom });
	assert.equal(paths.cache, path.join(custom, "cache"));
	assert.equal(await readFile(rules, "utf8"), "# Mine\n\nRules version: `42`\n");
});
