import { defineConfig } from "vitest/config";
import { aliases } from "./vitest.config.ts";

/**
 * Opt-in Elasticsearch contract suite (`npm run test:elastic`), never part of
 * `npm test`. Needs the disposable cluster from `npm run test:elastic:up`;
 * see docs/TESTING.md.
 */
export default defineConfig({
	resolve: { alias: aliases },
	test: {
		name: "elastic",
		environment: "node",
		include: ["tests/elastic/**/*.elastic.test.ts"],
		setupFiles: ["tests/elastic/setup.ts"],
		// One cluster; keep files sequential so failures are easy to read.
		fileParallelism: false,
		// App helpers log every Elasticsearch step; show only stderr.
		onConsoleLog: (_log, type) => type === "stderr",
		testTimeout: 30_000,
		hookTimeout: 60_000,
	},
});
