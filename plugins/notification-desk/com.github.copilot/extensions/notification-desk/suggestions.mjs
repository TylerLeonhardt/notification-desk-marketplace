import { DeskError } from "./store.mjs";

const FORMAT = "notification-rule-suggestions";
const VERSION = 1;
const STATUSES = new Set(["ready", "needs-evidence", "rejected"]);
const ORIGINS = new Set(["new", "carried"]);
const RULE_ID = /^[A-Z]+-\d{3}[A-Z0-9-]*$/;

const isText = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isTextList = (value, max) => Array.isArray(value) && value.every((item) => isText(item, max));

function check(ok, where, message) {
	if (!ok) throw new DeskError("invalid_input", `${where}: ${message}`);
}

function validateExample(example, where) {
	check(example && isText(example.label, 120), where, "label is required");
	check(typeof example.url === "string" && example.url.startsWith("https://github.com/") && example.url.length <= 500, where, "url must be a https://github.com/ link");
	check(example.note === undefined || isText(example.note, 400), where, "note must be short text");
}

function validateProposal(proposal, index) {
	const where = `proposals[${index}]${proposal?.id ? ` (${proposal.id})` : ""}`;
	check(proposal && typeof proposal === "object", where, "must be an object");
	check(isText(proposal.id, 40) && RULE_ID.test(proposal.id), where, "id must look like AUTO-044");
	check(isText(proposal.title, 160), where, "title is required");
	check(STATUSES.has(proposal.status), where, "status must be ready, needs-evidence or rejected");
	check(ORIGINS.has(proposal.origin), where, "origin must be new or carried");
	check(isText(proposal.summary, 1000), where, "summary is required");
	check(proposal.matches && isCount(proposal.matches.current) && isCount(proposal.matches.overrides), where, "matches.current and matches.overrides must be counts");
	check(proposal.buckets && typeof proposal.buckets === "object" && Object.entries(proposal.buckets).every(([rule, n]) => RULE_ID.test(rule) && isCount(n)), where, "buckets must map candidate rule IDs to counts");
	for (const key of ["conditions", "exceptions", "risks"]) check(isTextList(proposal[key], 1000), where, `${key} must be a list of text`);
	check(isTextList(proposal.evidenceNeeded, 600), where, "evidenceNeeded must be a list of text");
	check(proposal.status !== "needs-evidence" || proposal.evidenceNeeded.length > 0, where, "a needs-evidence proposal must say what evidence would promote it");
	check(proposal.status !== "ready" || proposal.conditions.length > 0, where, "a ready proposal needs match conditions");
	check(proposal.status !== "ready" || proposal.matches.overrides === 0, where, "a ready proposal must not match any reviewer override");
	check(Array.isArray(proposal.examples), where, "examples must be a list");
	proposal.examples.forEach((example, i) => validateExample(example, `${where} examples[${i}]`));
}

/** Validates the structured rule suggestions the triage suggester writes beside its Markdown report. */
export function validateSuggestions(value, expectedRun) {
	check(value && value.format === FORMAT && value.version === VERSION, "suggestions", `format must be "${FORMAT}" version ${VERSION}`);
	check(value.run === expectedRun, "suggestions", `run must be ${expectedRun}`);
	check(Number.isInteger(value.rulesVersion), "suggestions", "rulesVersion must be an integer");
	check(isText(value.summary, 1000), "suggestions", "summary is required");
	const { candidates } = value;
	check(candidates && isCount(candidates.total) && candidates.byRule && Object.entries(candidates.byRule).every(([rule, n]) => RULE_ID.test(rule) && isCount(n)), "suggestions", "candidates.total and candidates.byRule are required");
	check(Array.isArray(value.proposals), "suggestions", "proposals must be a list");
	value.proposals.forEach(validateProposal);
	const ids = value.proposals.map((p) => p.id);
	check(new Set(ids).size === ids.length, "suggestions", "proposal IDs must be unique");
	return value;
}
