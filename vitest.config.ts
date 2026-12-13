import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { playwright } from "@vitest/browser-playwright";
import { configDefaults, defineConfig } from "vitest/config";

const srcRoot = fileURLToPath(new URL("src/", import.meta.url));

export const aliases = [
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
		// `npm run test:coverage`: one report merged from both projects (docs/TESTING.md).
		coverage: {
			provider: "v8",
			reporter: ["text", "html", "json-summary"],
			// Every production module, so untested files report 0% instead of vanishing.
			include: ["src/**/*.{ts,tsx}"],
			// Test files are excluded by default; also drop fixtures and declaration files.
			exclude: ["src/**/mocks/**", "src/**/*.mock.{ts,tsx}", "src/**/*.d.ts"],
		},
		projects: [
			{
				test: {
					name: "node",
					environment: "node",
					include: ["{src,tests}/**/*.test.ts"],
					exclude: [
						...configDefaults.exclude,
						"**/*.browser.test.{ts,tsx}",
						// Needs a disposable Elasticsearch; run with `npm run test:elastic`.
						"**/*.elastic.test.ts",
					],
				},
			},
			{
				// Lets browser tests import the app stylesheet and assert real layout.
				plugins: [tailwindcss()],
				resolve: {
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
					include: ["{src,tests}/**/*.browser.test.{ts,tsx}"],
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
