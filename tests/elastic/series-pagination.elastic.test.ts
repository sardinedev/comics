import { elasticCreateIndex } from "@data/elastic/elastic";
import { issuesMappings } from "@data/elastic/models/issue.model";
import { getAllSeries, searchLibrarySeries } from "@data/elastic/queries";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { contractIndices, seed } from "./harness";

const prefix = await vi.hoisted(async () =>
	(await import("./endpoint")).uniqueIndexPrefix(),
);

// Queries read the hard-coded `issues` name; point them at this run's index.
vi.mock("@data/elastic/models/issue.model", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@data/elastic/models/issue.model")
	>()),
	ISSUES_INDEX: `${prefix}-issues`,
}));

const run = contractIndices(prefix);
const index = run.name("issues");

// 7 series with 1-3 issues each: collapsing must count series, not issues.
const SERIES = (
	[
		["Alpha", "Image", 3],
		["Bravo", "Marvel", 1],
		["Charlie", "Image", 2],
		["Delta", "DC", 3],
		["Echo", "Image", 1],
		["Foxtrot", "Marvel", 2],
		["Golf", "DC", 1],
	] as const
).map(([name, publisher, issues], i) => ({
	id: `s-${name.toLowerCase()}`,
	name,
	year: String(2001 + i),
	publisher,
	issues,
}));
const issues = SERIES.flatMap((series) =>
	Array.from({ length: series.issues }, (_, i) => ({
		issue_id: `${series.id}-${i + 1}`,
		issue_number: i + 1,
		// Later issues get earlier dates, so "first issue" must come from the sort.
		issue_date: `20${10 + series.issues - i}-01-01`,
		issue_cover_url: `/covers/${series.id}-${i + 1}.jpg`,
		series_id: series.id,
		series_name: series.name,
		series_year: series.year,
		series_publisher: series.publisher,
		series_total_issues: series.issues,
		reading_state: "unread",
	})),
);
const PAGE_SIZE = 3;

beforeAll(async () => {
	await elasticCreateIndex(index, issuesMappings);
	await seed(index, issues);
});
afterAll(() => run.cleanup());

describe("series pagination against Elasticsearch", () => {
	test("counts and pages collapsed series, not issues", async () => {
		const pages = await Promise.all(
			[1, 2, 3].map((page) => getAllSeries(page, PAGE_SIZE)),
		);

		for (const result of pages) {
			expect(result).toMatchObject({ total: 7, totalPages: 3, pageSize: 3 });
		}
		expect(
			pages.map((result) => result.items.map((s) => s.series_name)),
		).toEqual([
			["Alpha", "Bravo", "Charlie"],
			["Delta", "Echo", "Foxtrot"],
			["Golf"],
		]);
	});

	test("uses each series' earliest issue as its cover", async () => {
		const { items } = await getAllSeries(1, PAGE_SIZE);
		// Alpha's issue 3 has the earliest date (2011) by construction.
		expect(items[0]).toMatchObject({
			series_id: "s-alpha",
			series_cover_url: "/covers/s-alpha-3.jpg",
			series_total_issues: 3,
		});
	});

	test("clamps a page past the end to the last real page", async () => {
		const result = await getAllSeries(99, PAGE_SIZE);
		expect(result).toMatchObject({ page: 3, total: 7, totalPages: 3 });
		expect(result.items.map((s) => s.series_id)).toEqual(["s-golf"]);
	});

	test("totals and pages reflect filters", async () => {
		const first = await getAllSeries(1, 2, "title-desc", {
			publisher: "Image",
		});
		const second = await getAllSeries(2, 2, "title-desc", {
			publisher: "Image",
		});

		expect(first).toMatchObject({ total: 3, totalPages: 2 });
		expect([...first.items, ...second.items].map((s) => s.series_name)).toEqual(
			["Echo", "Charlie", "Alpha"],
		);
	});

	test("search totals count matching series", async () => {
		const result = await searchLibrarySeries("Foxtrot", 1, PAGE_SIZE);
		expect(result.total).toBe(1);
		expect(result.items.map((s) => s.series_id)).toEqual(["s-foxtrot"]);
	});
});
