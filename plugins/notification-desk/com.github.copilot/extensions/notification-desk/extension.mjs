import { CanvasError, createCanvas, joinSession } from "@github/copilot-sdk/extension";
import { Desk, readStatus } from "./desk.mjs";
import { describeProgress, loadDigest, loadState, validateRepo } from "./digest.mjs";
import declaration from "./extension.json" with { type: "json" };
import { resolveApproval } from "./approvals.mjs";
import { resolveRunRequest } from "./requests.mjs";
import { startDeskServer } from "./server.mjs";
import { DeskError } from "./store.mjs";
import { describeDecisions } from "./swipe.mjs";
import { latestRun, validateRun } from "./triage.mjs";

/** instanceId -> Promise<{ desk, url, close }> */
const panels = new Map();

/** Store and input problems become canvas errors the agent can act on; anything else is a defect and passes through. */
function asCanvasError(error) {
	return error instanceof DeskError ? new CanvasError(error.code, error.message) : error;
}

const actions = {
	get_status: () => readStatus(),
	get_decisions: async (input) => {
		const run = input?.run === undefined ? await latestRun() : validateRun(input.run);
		if (!run) throw new DeskError("not_found", "There is no triage run yet");
		return describeDecisions(run);
	},
	get_progress: async (input) => {
		const repo = validateRepo(input?.repo);
		const digest = await loadDigest(repo);
		if (!digest) throw new DeskError("not_found", `No digest has been published for ${repo}`);
		return describeProgress(digest, await loadState(repo));
	},
	report_run_request: async (input) => resolveRunRequest(input?.requestId, input?.outcome, input?.detail, input?.runStartedAt),
	report_rule_approval: async (input) => {
		const resolved = await resolveApproval(input?.requestId, input?.outcome, input?.detail, input?.rulesVersion, input?.addedRuleIds);
		// Re-run triage now rather than on the next poll, so the deck catches up even if the canvas is hidden.
		const panel = await [...panels.values()][0]?.catch(() => undefined);
		await panel?.desk.afterRuleApproval();
		return resolved;
	},
};

async function open({ instanceId, session }) {
	let pending = panels.get(instanceId);
	if (!pending) {
		const desk = new Desk(session, instanceId);
		pending = startDeskServer(desk).then((server) => ({ desk, ...server }));
		panels.set(instanceId, pending);
	}
	try {
		const { url, desk } = await pending;
		const { swipe, digests } = await desk.status();
		const left = (swipe?.built ? swipe.total - swipe.decided : 0) + digests.reduce((sum, d) => sum + (d.remaining ?? 0), 0);
		return { url, title: "Notifications", status: `${left} to review` };
	} catch (error) {
		if (panels.get(instanceId) === pending) panels.delete(instanceId);
		throw asCanvasError(error);
	}
}

async function close({ instanceId }) {
	const pending = panels.get(instanceId);
	panels.delete(instanceId);
	const panel = await pending?.catch(() => undefined);
	await panel?.close();
}

await joinSession({
	canvases: declaration.canvases.map((canvas) => createCanvas({
		...canvas,
		actions: canvas.actions.map((action) => ({
			...action,
			handler: async ({ input }) => {
				try {
					return await actions[action.name](input);
				} catch (error) {
					throw asCanvasError(error);
				}
			},
		})),
		open,
		onClose: close,
	})),
});
