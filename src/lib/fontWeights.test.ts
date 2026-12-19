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

// Tailwind weight utilities -> numeric weight. Only weights DESIGN.md defines
// (400, 700, 900) may be used; others (e.g. font-semibold/600) would be
// matched to a neighbouring face or synthesised.
const allowed = { "font-normal": 400, "font-bold": 700, "font-black": 900 };

describe("font weights", () => {
	const weights = configuredWeights();

	test("loads the faces DESIGN.md requests (Newsreader 900 -> 800, its heaviest)", () => {
		expect(weights).toEqual({
			Newsreader: [700, 800],
			Inter: [400, 700, 900],
		});
	});

	test("source only uses weight utilities backed by a loaded face", () => {
		const unsupported: string[] = [];
		const used = new Set<string>();
		for (const file of sourceFiles(join(root, "src"))) {
			const text = readFileSync(file, "utf8");
			for (const [, cls] of text.matchAll(
				/(?<![\w-])(font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black))(?![\w-])/g,
			)) {
				used.add(cls);
				if (!(cls in allowed)) unsupported.push(`${file}: ${cls}`);
			}
		}
		expect(unsupported).toEqual([]);
		for (const cls of used) {
			const weight = allowed[cls as keyof typeof allowed];
			if (weight) expect(weights.Inter).toContain(weight);
		}
	});
});
