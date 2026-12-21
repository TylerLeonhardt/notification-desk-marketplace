import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DeskError } from "./store.mjs";
import { validateRun } from "./triage.mjs";

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "web");
const SHELL_ASSETS = {
	"/": ["index.html", "text/html; charset=utf-8"],
	"/shell.js": ["shell.js", "text/javascript; charset=utf-8"],
	"/shell.css": ["shell.css", "text/css; charset=utf-8"],
	"/rules.js": ["rules.js", "text/javascript; charset=utf-8"],
};
const DIGEST_ASSETS = {
	"": ["digest/index.html", "text/html; charset=utf-8"],
	"app.js": ["digest/app.js", "text/javascript; charset=utf-8"],
	"style.css": ["digest/style.css", "text/css; charset=utf-8"],
};
const DIGEST_ACTIONS = new Set(["caught-up", "skip", "retry", "apply-skipped", "dismiss"]);
const MAX_BODY = 1024 * 1024;
const csp = (...extra) => ["default-src 'none'", "connect-src 'self'", "base-uri 'none'", "form-action 'none'", ...extra].join("; ");
const SHELL_CSP = csp("script-src 'self'", "style-src 'self'", "frame-src 'self'");
const DIGEST_CSP = csp("script-src 'self'", "style-src 'self'");
// The swipe deck is a single generated page with inline script and style.
const SWIPE_CSP = csp("img-src data:", "style-src 'unsafe-inline'", "script-src 'unsafe-inline'");
const STATUS_BY_CODE = { invalid_input: 400, invalid_repo: 400, not_found: 404, conflict: 409, busy: 429 };

function send(res, status, body, type = "text/plain; charset=utf-8", extra = {}) {
	res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra });
	res.end(body);
}

const sendJson = (res, value) => send(res, 200, JSON.stringify(value ?? null), "application/json");

function readBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				reject(new DeskError("invalid_input", "Request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

async function readJsonBody(req) {
	if (!String(req.headers["content-type"] || "").startsWith("application/json")) throw new DeskError("invalid_input", "Expected application/json");
	const text = await readBody(req);
	if (!text) return {};
	try {
		return JSON.parse(text);
	} catch {
		throw new DeskError("invalid_input", "Invalid JSON");
	}
}

async function sendAsset(res, req, [file, type], policy) {
	const body = await readFile(path.join(WEB_DIR, file));
	return send(res, 200, req.method === "HEAD" ? undefined : body, type, { "Content-Security-Policy": policy });
}

async function routeSwipe(desk, req, res, run, rest) {
	if (rest === "" && (req.method === "GET" || req.method === "HEAD")) {
		const { html } = await desk.deck(run);
		return send(res, 200, req.method === "HEAD" ? undefined : html, "text/html; charset=utf-8", { "Content-Security-Policy": SWIPE_CSP });
	}
	if (rest === "decisions" && req.method === "GET") return sendJson(res, { run, decisions: await desk.decisions(run) });
	if (rest === "decisions" && req.method === "PUT") {
		await desk.saveDecisions(run, (await readJsonBody(req))?.decisions);
		return send(res, 204);
	}
	// The deck posts with no body or content type.
	if (rest === "submit" && req.method === "POST") return sendJson(res, await desk.submitSwipes(run));
	return send(res, 404, "Not found");
}

async function routeDigest(desk, req, res, repo, rest) {
	const asset = DIGEST_ASSETS[rest];
	if (asset && (req.method === "GET" || req.method === "HEAD")) return sendAsset(res, req, asset, DIGEST_CSP);
	if (rest === "data" && req.method === "GET") return sendJson(res, await desk.digest(repo));
	if (DIGEST_ACTIONS.has(rest) && req.method === "POST") return sendJson(res, await desk.changeDigest(repo, rest, await readJsonBody(req)));
	return send(res, 404, "Not found");
}

async function route(desk, req, res, pathname) {
	const shellAsset = SHELL_ASSETS[pathname];
	if (shellAsset && (req.method === "GET" || req.method === "HEAD")) return sendAsset(res, req, shellAsset, SHELL_CSP);
	if (pathname === "/api/status" && req.method === "GET") return sendJson(res, await desk.status());
	if (pathname === "/api/rule-suggestions" && req.method === "GET") return sendJson(res, await desk.ruleSuggestions());
	if (pathname === "/api/rule-suggestions/approve" && req.method === "POST") {
		const body = await readJsonBody(req);
		return sendJson(res, await desk.approveRules(body?.run, body?.ruleIds));
	}
	if (pathname === "/api/run" && req.method === "POST") {
		await desk.requestRun();
		return sendJson(res, await desk.status());
	}
	if (pathname === "/api/build-deck" && req.method === "POST") {
		await desk.buildLatestDeck();
		return sendJson(res, await desk.status());
	}
	const swipe = /^\/swipe\/(?<run>[^/]+)\/(?<rest>[a-z]*)$/.exec(pathname);
	if (swipe) return routeSwipe(desk, req, res, validateRun(swipe.groups.run), swipe.groups.rest);
	const digest = /^\/digest\/(?<owner>[^/_]+)__(?<name>[^/]+)\/(?<rest>[a-z.-]*)$/.exec(pathname);
	if (digest) return routeDigest(desk, req, res, `${digest.groups.owner}/${digest.groups.name}`, digest.groups.rest);
	return send(res, 404, "Not found");
}

/** Serves the desk on loopback for one panel. Host and Origin checks block DNS rebinding and cross-site writes. */
export async function startDeskServer(desk) {
	let expectedHost;
	const server = http.createServer(async (req, res) => {
		try {
			if (req.headers.host !== expectedHost) return send(res, 421, "Misdirected request");
			const origin = req.headers.origin;
			if (origin && origin !== `http://${expectedHost}`) return send(res, 403, "Cross-origin request refused");
			await route(desk, req, res, new URL(req.url, `http://${expectedHost}`).pathname);
		} catch (error) {
			desk.log(`request failed: ${error.message}`);
			if (!res.headersSent) send(res, STATUS_BY_CODE[error.code] ?? 500, error.message);
		}
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	expectedHost = `127.0.0.1:${server.address().port}`;
	return {
		url: `http://${expectedHost}/`,
		close: () => new Promise((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		}),
	};
}
