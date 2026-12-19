import { appendFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PRESTART_WAIT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 500;

function isLocalHost(hostname) {
	return hostname === "127.0.0.1" || hostname === "localhost";
}

async function sleep(ms) {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForReachableUrl({ candidatePorts, preferred, canReach, timeoutMs }) {
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		if (await canReach(preferred)) {
			return preferred;
		}

		for (const port of candidatePorts) {
			if (String(port) === preferred.port) continue;
			const retry = new URL(preferred.toString());
			retry.port = String(port);
			if (await canReach(retry)) {
				return retry;
			}
		}

		await sleep(DEFAULT_POLL_INTERVAL_MS);
	}

	return null;
}

function buildServerStartFailureMessage({ requestedUrl, candidatePorts, logPath, logTail }) {
	const hint = detectServerStartFailureHint(logTail);
	const logSummary = logTail ? ` Last log output:\n${logTail}` : "";
	const hintSummary = hint ? ` Hint: ${hint}` : "";
	return `Could not reach a local EmDash Memberships site for ${requestedUrl.pathname}. Checked ${requestedUrl.hostname} on ports ${candidatePorts.join(", ")} and attempted to start pnpm dev automatically.${logPath ? ` Log: ${logPath}.` : ""}${hintSummary}${logSummary}`;
}

export function detectServerStartFailureHint(logTail) {
	if (!logTail) return null;

	if (/listen EPERM: operation not permitted/i.test(logTail)) {
		return "The current environment blocked the local dev server from binding a localhost port. Run the smoke command where localhost binds are allowed, or set EM_CASH_SMOKE_URL to a reachable deployed EmDash Memberships site.";
	}

	if (/EADDRINUSE/i.test(logTail)) {
		return "The local dev server port is already in use. Reuse the existing site with EM_CASH_SMOKE_URL, or stop the conflicting process before rerunning the smoke command.";
	}

	return null;
}

export async function resolveTargetUrlWithAutoDevServer(input) {
	const {
		candidate,
		candidatePorts,
		canReach,
		logPath,
		preStartWaitMs = DEFAULT_PRESTART_WAIT_MS,
		timeoutMs = DEFAULT_TIMEOUT_MS,
	} = input;
	const preferred = new URL(candidate);

	if (await canReach(preferred)) {
		return { resolvedUrl: preferred, dispose: async () => {} };
	}

	if (!isLocalHost(preferred.hostname)) {
		throw new Error(
			`Could not reach ${preferred.toString()}. Set EM_CASH_SMOKE_URL to a reachable site URL before rerunning the smoke command.`,
		);
	}

	for (const port of candidatePorts) {
		if (String(port) === preferred.port) continue;
		const retry = new URL(preferred.toString());
		retry.port = String(port);
		if (await canReach(retry)) {
			return { resolvedUrl: retry, dispose: async () => {} };
		}
	}

	const warmedUrl = await waitForReachableUrl({
		candidatePorts,
		preferred,
		canReach,
		timeoutMs: preStartWaitMs,
	});
	if (warmedUrl) {
		return { resolvedUrl: warmedUrl, dispose: async () => {} };
	}

	const scriptDir = path.dirname(fileURLToPath(import.meta.url));
	const repoRoot = path.resolve(scriptDir, "../../../../");
	if (logPath) {
		await writeFile(logPath, "", "utf8");
	}
	const child = spawn("pnpm", ["dev"], {
		cwd: repoRoot,
		stdio: ["ignore", "pipe", "pipe"],
		env: process.env,
	});

	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk) => {
		const text = String(chunk);
		stdout = `${stdout}${text}`.slice(-4000);
		if (logPath) {
			void appendFile(logPath, text);
		}
	});
	child.stderr?.on("data", (chunk) => {
		const text = String(chunk);
		stderr = `${stderr}${text}`.slice(-4000);
		if (logPath) {
			void appendFile(logPath, text);
		}
	});

	const resolvedUrl = await waitForReachableUrl({
		candidatePorts,
		preferred,
		canReach,
		timeoutMs,
	});

	if (!resolvedUrl) {
		child.kill("SIGTERM");
		const logTail = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
		throw new Error(
			buildServerStartFailureMessage({
				requestedUrl: preferred,
				candidatePorts,
				logPath,
				logTail,
			}),
		);
	}

	return {
		resolvedUrl,
		dispose: async () => {
			if (!child.killed) {
				child.kill("SIGTERM");
			}
			await new Promise((resolve) => {
				child.once("exit", () => resolve());
				setTimeout(() => resolve(), 2_000);
			});
		},
	};
}
