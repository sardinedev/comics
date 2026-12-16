import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const searchPage = readFileSync(
	resolve(dirname(fileURLToPath(import.meta.url)), "search.astro"),
	"utf8",
);

describe("search page semantics", () => {
	it("labels the full-page search field explicitly", () => {
		expect(searchPage).toMatch(
			/<label\s+for="search-query"[\s\S]*?Search series/,
		);
		expect(searchPage).toMatch(/<input\s+id="search-query"\s+type="search"/);
		expect(searchPage).toContain("<search");
	});

	it("states that filters and sort only affect library results", () => {
		expect(searchPage).toMatch(
			/id="search-controls-scope"[^>]*>\s*Filters and sort apply to library results only/,
		);
		expect(searchPage).toMatch(
			/<fieldset[^>]*aria-labelledby="search-controls-scope"\s*>\s*<FilterControls[\s\S]*?<SortControls \/>\s*<\/fieldset>/,
		);
	});

	it("tells the ComicVine section that library controls don't apply", () => {
		expect(searchPage).toMatch(
			/On ComicVine<\/h2>\s*<p[^>]*>\s*Matched by name, newest first\. Library filters and sort don't\s+apply\./,
		);
	});
});
