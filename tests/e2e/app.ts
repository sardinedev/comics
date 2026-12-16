/**
 * Starts the production build (`dist/server/entry.mjs`) against the fake
 * upstreams, with outbound fetches isolated, and hands back what a journey
 * needs to sign in.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Upstreams } from "./upstreams";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const entry = `${repoRoot}dist/server/entry.mjs`;
const isolation = fileURLToPath(
	new URL("./isolate-upstreams.mjs", import.meta.url),
);
const DID = "did:plc:e2e-journeys";
const SESSION_SECRET = "e2e-journeys-session-secret";

export type App = {
	baseUrl: string;
	/** Everything the server printed, for asserting nothing escaped isolation. */
	output: () => string;
	sessionCookie: { name: string; value: string; url: string };
	stop: () => Promise<void>;
};

export async function startApp(upstreams: Upstreams): Promise<App> {
	if (!existsSync(entry)) {
		throw new Error(
			"dist/ is missing: run `npm run build` before the journeys",
		);
	}
	let output = "";
	const child: ChildProcess = spawn(
		process.execPath,
		["--import", isolation, entry],
		{
			cwd: repoRoot,
			env: {
				PATH: process.env.PATH,
				HOST: "127.0.0.1",
				// Port 0 lets the OS pick a free port; it is read back from the log.
				PORT: "0",
				PUBLIC_URL: "http://127.0.0.1",
				AUTH_ALLOWED_DID: DID,
				AUTH_SESSION_SECRET: SESSION_SECRET,
				ELASTIC_URL: upstreams.elasticUrl,
				ELASTIC_API_KEY: "e2e",
				MYLAR_URL: upstreams.mylarUrl,
				MYLAR_API_KEY: "e2e",
				COMICVINE_API_KEY: "e2e",
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	const exited = new Promise<void>((resolve) =>
		child.once("exit", () => resolve()),
	);
	child.stdout?.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr?.on("data", (chunk) => {
		output += chunk;
	});

	const deadline = Date.now() + 20_000;
	const listeningOn = () =>
		output.match(/Server listening on (http:\/\/[\d.]+:\d+)/)?.[1];
	while (!listeningOn()) {
		if (child.exitCode !== null || Date.now() > deadline) {
			child.kill();
			await exited;
			throw new Error(`App server did not start:\n${output}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	const baseUrl = listeningOn() as string;

	const signature = createHmac("sha256", SESSION_SECRET)
		.update(DID)
		.digest("base64url");
	return {
		baseUrl,
		output: () => output,
		sessionCookie: {
			name: "comics_session",
			value: encodeURIComponent(`${DID}.${signature}`),
			url: baseUrl,
		},
		stop: async () => {
			if (child.exitCode !== null) return;
			child.kill();
			const forced = setTimeout(() => child.kill("SIGKILL"), 5_000);
			await exited;
			clearTimeout(forced);
		},
	};
}
