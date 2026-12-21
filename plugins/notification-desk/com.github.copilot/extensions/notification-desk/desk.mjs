import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addApprovalRequest, approvalsByRule, currentRulesVersion, loadApprovals, resolveApproval, ruleApprovalPrompt } from "./approvals.mjs";
import { runApply } from "./apply.mjs";
import { listRepos, loadDigest, loadState, mergedPrsOf, readLedger, remainingPrs, saveState, validateRepo } from "./digest.mjs";
import { loadRunRequest, resolveRunRequest, runRequestPhase, runRequestPrompt, saveRunRequest, swipeSubmitPrompt } from "./requests.mjs";
import { DeskError } from "./store.mjs";
import { buildDeck, loadDeck, loadDecisions, saveDecisions } from "./swipe.mjs";
import { latestRun, readRuleSuggestions, runSummary, runTime } from "./triage.mjs";

export const CLI_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.mjs");
const SUBMIT_COOLDOWN_MS = 3000;
const MAX_RULES_PER_REQUEST = 20;
const IN_FLIGHT = new Set(["starting", "running"]);
const UNSETTLED = new Set(["sent", "added"]);

async function digestStatus(repo, rulesVersion) {
	try {
		const digest = await loadDigest(repo);
		const state = await loadState(repo);
		return {
			repo,
			generatedAt: digest.generatedAt,
			outdated: rulesVersion !== null && digest.rulesVersion !== rulesVersion,
			remaining: remainingPrs(digest, state, await readLedger(digest)),
		};
	} catch (error) {
		return { repo, error: error.message };
	}
}

/** The latest triage run, its swipe deck, every repo's digest, and the last run request. */
export async function readStatus() {
	const run = await latestRun();
	const triage = run ? await runSummary(run).catch((error) => ({ run, error: error.message })) : null;
	let swipe = null;
	if (run) {
		const deck = await loadDeck(run);
		swipe = deck
			? { run, built: true, total: deck.manifest.candidates.length, decided: (await loadDecisions(run, deck.manifest)).length }
			: { run, built: false };
	}
	const rulesVersion = triage?.rulesVersion ?? null;
	const digests = await Promise.all((await listRepos()).map((repo) => digestStatus(repo, rulesVersion)));
	const request = await loadRunRequest();
	const publishedAt = swipe?.built ? runTime(run) : null;
	const rules = await readRuleSuggestions();
	const approvals = rules ? approvalsByRule(await loadApprovals(), rules.run, Date.now()) : {};
	const proposals = rules?.suggestions?.proposals;
	const ruleCount = (keep) => proposals?.filter(keep).length ?? null;
	return {
		triage, swipe, digests,
		rules: rules && {
			run: rules.run,
			ready: ruleCount((p) => p.status === "ready" && !UNSETTLED.has(approvals[p.id]?.phase)),
			adding: ruleCount((p) => approvals[p.id]?.phase === "sent"),
			added: ruleCount((p) => approvals[p.id]?.phase === "added"),
			needsEvidence: ruleCount((p) => p.status === "needs-evidence"),
		},
		currentRulesVersion: await currentRulesVersion(),
		runRequest: request && { ...request, phase: runRequestPhase(request, publishedAt, Date.now()) },
	};
}

/** One open desk: reads the store and passes the user's requests to the session it is open in. */
export class Desk {
	#session;
	#instanceId;
	// Serializes digest state changes and deletes so two clicks never race on a state file.
	#queue = Promise.resolve();
	#lastSubmit = 0;
	#submitting = false;
	#building;

	constructor(session, instanceId) {
		this.#session = session;
		this.#instanceId = instanceId;
	}

	#serialized(fn) {
		const next = this.#queue.then(fn, fn);
		this.#queue = next.catch(() => { });
		return next;
	}

	async status() {
		let status = await readStatus();
		if (await this.#rerunForNewRules(status)) status = await readStatus();
		if (status.swipe && !status.swipe.built) status.swipe.building = !!this.#building;
		return status;
	}

	/** The latest run's rule suggestions, with where each approval stands and the rules version now. */
	async ruleSuggestions() {
		const data = await readRuleSuggestions();
		if (!data) return null;
		return { ...data, approvals: approvalsByRule(await loadApprovals(), data.run, Date.now()), currentRulesVersion: await currentRulesVersion() };
	}

	/**
	 * Sends the user's click on Add rule to the session as explicit approval of exactly those rules.
	 * Only ready proposals of the latest run that are not already added or being added qualify.
	 */
	approveRules(run, ruleIds) {
		return this.#serialized(async () => {
			const data = await this.ruleSuggestions();
			if (!data || data.run !== run) throw new DeskError("conflict", "These suggestions are from an older run; reload the tab");
			if (!data.suggestions) throw new DeskError("not_found", "This run has no structured rule suggestions");
			const valid = Array.isArray(ruleIds) && ruleIds.length > 0 && ruleIds.length <= MAX_RULES_PER_REQUEST && new Set(ruleIds).size === ruleIds.length;
			if (!valid) throw new DeskError("invalid_input", `Expected 1 to ${MAX_RULES_PER_REQUEST} distinct rule IDs`);
			for (const id of ruleIds) {
				const proposal = data.suggestions.proposals.find((p) => p.id === id);
				if (proposal?.status !== "ready") throw new DeskError("invalid_input", `${id} is not a ready proposal in run ${run}`);
				if (UNSETTLED.has(data.approvals[id]?.phase)) throw new DeskError("conflict", `${id} is already ${data.approvals[id].phase === "sent" ? "being added" : "added"}`);
			}
			const request = { id: randomUUID(), run, ruleIds, requestedAt: new Date().toISOString(), status: "sent", detail: null };
			await addApprovalRequest(request);
			try {
				await this.#session.send({ prompt: ruleApprovalPrompt({ requestId: request.id, run, ruleIds, instanceId: this.#instanceId }), mode: "enqueue" });
			} catch (error) {
				await resolveApproval(request.id, "failed", `The request could not be sent to the session: ${error.message}`);
			}
			return this.ruleSuggestions();
		});
	}

	/** Called once the session reports an approval, so a rule change re-runs triage right away. */
	async afterRuleApproval() {
		await this.#rerunForNewRules(await readStatus());
	}

	/**
	 * After rules the user added from the desk raise the rules version past the latest run's, starts
	 * one triage run for that version, so the cards the new rules cover leave the deck. Waits while a
	 * run is in flight; if that run was classified with the old rules, the next check starts another.
	 */
	async #rerunForNewRules(status) {
		const version = status.currentRulesVersion;
		const runVersion = status.triage?.rulesVersion;
		if (version === null || !Number.isInteger(runVersion) || version <= runVersion) return false;
		const request = status.runRequest;
		if (IN_FLIGHT.has(request?.phase) || request?.forRulesVersion === version) return false;
		const approvals = await loadApprovals();
		const fromDesk = approvals.some((a) => (a.status === "added" || a.status === "partial") && (a.rulesVersion ?? version) > runVersion);
		if (!fromDesk) return false;
		await this.requestRun({ forRulesVersion: version });
		return true;
	}

	/** Builds the deck for the latest run when the automation has not. Needs GitHub access. */
	async buildLatestDeck() {
		const run = await latestRun();
		if (!run) throw new DeskError("not_found", "There is no triage run yet");
		this.#building ??= buildDeck(run).finally(() => { this.#building = undefined; });
		return this.#building;
	}

	async deck(run) {
		const deck = await loadDeck(run);
		if (!deck?.html) throw new DeskError("not_found", `No swipe deck has been built for run ${run}`);
		return deck;
	}

	async decisions(run) {
		const { manifest } = await this.deck(run);
		return loadDecisions(run, manifest);
	}

	async saveDecisions(run, decisions) {
		const { manifest } = await this.deck(run);
		await saveDecisions(run, manifest, decisions);
	}

	/** Sends the stored decisions, never page input, to the session. */
	async submitSwipes(run) {
		if (this.#submitting || Date.now() - this.#lastSubmit < SUBMIT_COOLDOWN_MS) {
			throw new DeskError("busy", "Just sent that; give it a moment");
		}
		this.#submitting = true;
		try {
			const { manifest } = await this.deck(run);
			const decisions = await loadDecisions(run, manifest);
			if (!decisions.length) throw new DeskError("conflict", "No saved swipes to send yet");
			await this.#session.send({ prompt: swipeSubmitPrompt({ run, decisions, manifest, cliPath: CLI_PATH }), mode: "enqueue" });
			this.#lastSubmit = Date.now();
			return {
				sent: true,
				done: decisions.filter((d) => d.verdict === "done").length,
				keep: decisions.filter((d) => d.verdict === "keep").length,
			};
		} finally {
			this.#submitting = false;
		}
	}

	async requestRun({ forRulesVersion } = {}) {
		const request = { id: randomUUID(), requestedAt: new Date().toISOString(), status: "sent", detail: null };
		if (forRulesVersion !== undefined) request.forRulesVersion = forRulesVersion;
		await saveRunRequest(request);
		try {
			await this.#session.send({ prompt: runRequestPrompt({ requestId: request.id, instanceId: this.#instanceId }), mode: "enqueue" });
		} catch (error) {
			await resolveRunRequest(request.id, "failed", `The request could not be sent to the session: ${error.message}`);
		}
	}

	async digest(repo) {
		const digest = await loadDigest(validateRepo(repo));
		if (!digest) throw new DeskError("not_found", `No digest has been published for ${repo}`);
		return { digest, state: await loadState(repo), ledger: await readLedger(digest) };
	}

	async #recordResults(repo, results) {
		const state = await loadState(repo);
		const at = new Date().toISOString();
		for (const [nid, r] of Object.entries(results)) {
			// A "skip" means the ledger already has it Done with no newer activity.
			state.results[nid] = { status: r.status === "would_delete" ? "blocked" : r.status, at, detail: r.detail ?? "" };
		}
		return saveState(repo, state);
	}

	async #clearCaughtUp(repo, digest, state) {
		const ids = new Set();
		for (const areaId of Object.keys(state.caughtUp)) {
			for (const pr of mergedPrsOf(digest, areaId)) {
				if (state.results[pr.notificationId]?.status !== "done") ids.add(pr.notificationId);
			}
		}
		return this.#recordResults(repo, await runApply({ method: "caught-up", repo, ids: [...ids], log: (m) => this.log(m) }));
	}

	/** Applies one digest change from the page and returns the new state. */
	changeDigest(repo, action, body) {
		return this.#serialized(async () => {
			const { digest, state } = await this.digest(repo);
			if (action === "caught-up") {
				const area = digest.areas.find((a) => a.id === body?.area);
				if (!area || typeof body.caughtUp !== "boolean") throw new DeskError("invalid_input", "Expected { area, caughtUp }");
				if (!body.caughtUp) {
					delete state.caughtUp[area.id];
					return saveState(repo, state);
				}
				state.caughtUp[area.id] = { at: new Date().toISOString(), prs: mergedPrsOf(digest, area.id).map((p) => p.number) };
				return this.#clearCaughtUp(repo, digest, await saveState(repo, state));
			}
			if (action === "retry") return this.#clearCaughtUp(repo, digest, state);
			if (action === "apply-skipped") {
				const ids = Object.keys(state.skipped)
					.map((n) => digest.prs[n])
					.filter((p) => p && p.state === "open" && state.results[p.notificationId]?.status !== "done")
					.map((p) => p.notificationId);
				return this.#recordResults(repo, await runApply({ method: "skipped", repo, ids, log: (m) => this.log(m) }));
			}
			if (action === "skip") {
				const pr = digest.prs[body?.pr];
				if (!pr || pr.state !== "open" || typeof body.skip !== "boolean") throw new DeskError("invalid_input", "Expected { pr, skip } for an open PR");
				// Ticking only records the choice; apply-skipped marks the batch Done.
				if (body.skip) state.skipped[pr.number] = new Date().toISOString();
				else delete state.skipped[pr.number];
				return saveState(repo, state);
			}
			if (action === "dismiss") {
				const pr = digest.prs[body?.pr];
				if (!pr || pr.state !== "merged") throw new DeskError("invalid_input", "Expected { pr } for a merged PR");
				// Whole seconds, the precision apply-done.py compares against the PR's last activity.
				state.dismissed[pr.number] = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
				await saveState(repo, state);
				return this.#recordResults(repo, await runApply({ method: "dismissed", repo, ids: [pr.notificationId], log: (m) => this.log(m) }));
			}
			throw new DeskError("not_found", `Unknown digest action ${action}`);
		});
	}

	log(message) {
		Promise.resolve(this.#session.log?.(`Notification desk: ${message}`)).catch(() => { });
	}
}
