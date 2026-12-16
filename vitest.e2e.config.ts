import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const srcRoot = fileURLToPath(new URL("src/", import.meta.url));

// Browser journeys against the production build. Kept out of `npm test`
// because they need `npm run build` first; run them with `npm run test:e2e`.
export default defineConfig({
	resolve: {
		alias: [
			{ find: /^@data\/(.*)/, replacement: `${srcRoot}data/$1` },
			{ find: /^@lib\/(.*)/, replacement: `${srcRoot}lib/$1` },
		],
	},
	test: {
		name: "e2e",
		environment: "node",
		include: ["tests/e2e/**/*.e2e.ts"],
		testTimeout: 90_000,
		hookTimeout: 60_000,
		fileParallelism: false,
	},
});
