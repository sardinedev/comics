import { fileURLToPath } from "node:url";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

const srcRoot = fileURLToPath(new URL("src/", import.meta.url));

const aliases = [
	{ find: /^@components\/(.*)/, replacement: `${srcRoot}components/$1` },
	{ find: /^@layouts\/(.*)/, replacement: `${srcRoot}layouts/$1` },
	{ find: /^@util\/(.*)/, replacement: `${srcRoot}util/$1` },
	{ find: /^@data\/(.*)/, replacement: `${srcRoot}data/$1` },
	{ find: /^@lib\/(.*)/, replacement: `${srcRoot}lib/$1` },
	{ find: /^@stores\/(.*)/, replacement: `${srcRoot}stores/$1` },
];

export default defineConfig({
	resolve: { alias: aliases },
	test: {
		projects: [
			{
				resolve: { alias: aliases },
				test: {
					name: "node",
					environment: "node",
					// Unit tests are colocated under src/; root-level tests/ holds
					// suites that exercise built assets (e.g. the service worker in public/).
					include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
					exclude: ["**/*.browser.test.{ts,tsx}", "**/node_modules/**"],
				},
			},
			{
				resolve: {
					alias: aliases,
					dedupe: ["preact", "preact/hooks", "@preact/signals"],
				},
				optimizeDeps: {
					include: [
						"preact",
						"preact/hooks",
						"preact/jsx-runtime",
						"preact/jsx-dev-runtime",
						"@preact/signals",
						"vitest-browser-preact",
					],
				},
				test: {
					name: "browser",
					include: ["src/**/*.browser.test.{ts,tsx}"],
					browser: {
						enabled: true,
						provider: playwright(),
						headless: true,
						instances: [{ browser: "chromium" }],
					},
				},
			},
		],
	},
});
