/**
 * Starts the production build (`dist/server/entry.mjs`) against the fake
 * upstreams, with outbound fetches isolated, and hands back what a journey
 * needs to sign in.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Upstreams } from "./upstreams";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const entry = `${repoRoot}dist/server/entry.mjs`;
const isolation = fileURLToPath(
	new URL("./isolate-upstreams.mjs", import.meta.url),
);
const DID = "did:plc:e2e-journeys";
const SESSION_SECRET = "e2e-journeys-session-secret";

const UPSTREAM_KEYS = [
	"ELASTIC_URL",
	"ELASTIC_INDEX",
	"ELASTIC_API_KEY",
	"MYLAR_URL",
	"MYLAR_API_KEY",
	"COMICVINE_API_KEY",
];

/**
 * Astro inlines build-time env values (e.g. from `.env.local`) into the server
 * build, and `env()` prefers them over the runtime overrides below. Inspect the
 * build itself, so the journeys refuse any `dist/` that carries an upstream
 * setting, whatever `.env` files exist now.
 */
function assertBuildHasNoUpstreamSettings() {
	const embeddedValue = new RegExp(
		`["']?\\b(${UPSTREAM_KEYS.join("|")})\\b["']?\\s*:\\s*["'\`]`,
	);
	const serverDir = `${repoRoot}dist/server/`;
	// Only the bundled `src/lib/env.ts` is checked: colocated test files that
	// mock env() with fake values can also end up in the build.
	const envModules = readdirSync(serverDir, { recursive: true })
		.map(String)
		.filter((file) => file.endsWith(".mjs"))
		.map((file) => ({
			file,
			source: readFileSync(`${serverDir}${file}`, "utf8"),
		}))
		.filter(({ source }) => source.includes("// src/lib/env.ts"));
	if (envModules.length === 0) {
		throw new Error(
			"Could not find src/lib/env.ts in dist/server to verify upstream isolation",
		);
	}
	for (const { file, source } of envModules) {
		const match = source.match(embeddedValue);
		if (match) {
			throw new Error(
				`dist/server/${file} embeds ${match[1]} from the build environment. Rebuild without app upstream settings (no .env.local values), as CI does.`,
			);
		}
	}
}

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
	assertBuildHasNoUpstreamSettings();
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
