import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";

/** The line in `public/sw.js` that the build rewrites with the build id. */
export const BUILD_ID_PLACEHOLDER = 'const BUILD_ID = "development";';

/**
 * A short id that changes exactly when anything the worker can cache changes:
 * the path and bytes of every client output file. Rebuilding the same code
 * gives the same id, so browsers only update the worker for real changes.
 */
export function computeBuildId(
	files: readonly { path: string; content: Uint8Array | string }[],
): string {
	const hash = createHash("sha256");
	for (const { path, content } of [...files].sort((a, b) =>
		a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
	)) {
		hash.update(`${path}\0`);
		hash.update(content);
		hash.update("\0");
	}
	return hash.digest("hex").slice(0, 12);
}

/** Replaces the worker's development build id; fails loudly if it is missing. */
export function stampBuildId(source: string, buildId: string): string {
	if (!/^[a-z0-9-]+$/.test(buildId)) {
		throw new Error(`Invalid service-worker build id: ${buildId}`);
	}
	if (!source.includes(BUILD_ID_PLACEHOLDER)) {
		throw new Error(`sw.js is missing \`${BUILD_ID_PLACEHOLDER}\``);
	}
	return source.replace(BUILD_ID_PLACEHOLDER, `const BUILD_ID = "${buildId}";`);
}

async function listFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { recursive: true, withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile())
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)));
}

/**
 * Stamps `sw.js` in the client output with a build id, so each deploy gets
 * its own page/asset cache generation and browsers see a changed worker.
 */
export function serviceWorkerBuildId(): AstroIntegration {
	return {
		name: "comics:service-worker-build-id",
		hooks: {
			"astro:build:done": async ({ dir, logger }) => {
				const clientDir = fileURLToPath(dir);
				const workerPath = join(clientDir, "sw.js");
				const worker = await readFile(workerPath, "utf8");
				// sw.js is hashed unstamped, so the id never depends on itself.
				const files = await Promise.all(
					(await listFiles(clientDir)).map(async (path) => ({
						path,
						content:
							path === "sw.js" ? worker : await readFile(join(clientDir, path)),
					})),
				);
				const buildId = computeBuildId(files);
				await writeFile(workerPath, stampBuildId(worker, buildId));
				logger.info(`Stamped sw.js with build ${buildId}`);
			},
		},
	};
}
