import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const root = join(import.meta.dirname, "../..");

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		return /\.(astro|tsx|css)$/.test(name) ? [path] : [];
	});
}

/** Reads `weights: [...]` per family out of astro.config.mjs. */
function configuredWeights(): Record<string, number[]> {
	const config = readFileSync(join(root, "astro.config.mjs"), "utf8");
	const result: Record<string, number[]> = {};
	for (const block of config.matchAll(
		/name: "(\w+)"[\s\S]*?weights: \[([^\]]*)\]/g,
	)) {
		result[block[1]] = block[2].split(",").map((w) => Number(w.trim()));
	}
	return result;
}

// Tailwind weight utilities (400/700/900). Only weights DESIGN.md defines
// (400, 700, 900) may be used; others (e.g. font-semibold/600) would be
// matched to a neighbouring face or synthesised.
const allowed: Record<string, number> = {
	"font-extrabold": 800,
	"font-normal": 400,
	"font-bold": 700,
	"font-black": 900,
};

describe("font weights", () => {
	const weights = configuredWeights();

	test("loads the faces DESIGN.md requests", () => {
		expect(weights).toEqual({
			Newsreader: [700, 800],
			Inter: [400, 700, 900],
		});
	});

	test("source only uses weight utilities backed by a loaded face", () => {
		const unsupported: string[] = [];
		const used = new Set<number>();
		for (const file of sourceFiles(join(root, "src"))) {
			const text = readFileSync(file, "utf8");
			for (const [, cls] of text.matchAll(
				/(?<![\w-])(font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black))(?![\w-])/g,
			)) {
				if (cls in allowed) used.add(allowed[cls]);
				else unsupported.push(`${file}: ${cls}`);
			}
		}
		expect(unsupported).toEqual([]);
		// Every Inter weight in use has a loaded face (800 is Newsreader-only).
		for (const weight of used) {
			if (weight !== 800) expect(weights.Inter).toContain(weight);
		}
	});

	test("Newsreader headings never request a weight that is not loaded", () => {
		// Headings (h1-h6) and PageHeading render in Newsreader: 900 has no face.
		const offenders: string[] = [];
		for (const file of sourceFiles(join(root, "src"))) {
			const text = readFileSync(file, "utf8");
			for (const tag of text.matchAll(/<h[1-6]\b[^>]*>/g)) {
				if (tag[0].includes("font-black")) offenders.push(`${file}: ${tag[0]}`);
			}
		}
		const pageHeading = readFileSync(
			join(root, "src/components/PageHeading.astro"),
			"utf8",
		);
		if (pageHeading.includes("font-black")) offenders.push("PageHeading.astro");
		expect(offenders).toEqual([]);
		for (const weight of [700, 800])
			expect(weights.Newsreader).toContain(weight);
	});
});
