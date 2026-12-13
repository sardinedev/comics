import { describe, expect, test } from "vitest";
import {
	browseParams,
	browseUrl,
	clearFiltersUrl,
	hasActiveFilters,
	pageWindow,
	seriesApiParams,
} from "./browsing";

describe("browsing pagination", () => {
	test.each([
		null,
		"",
		"abc",
		"2x",
		"1.5",
		"0",
		"-2",
		" 2 ",
		"1e2",
		"9007199254740992",
		NaN,
		Infinity,
	])("starts on page one for %s", (input) => {
		expect(pageWindow(input)).toEqual({
			page: 1,
			pageSize: 24,
			from: 0,
			size: 24,
		});
	});

	test("keeps the partial final page inside the result window", () => {
		expect(pageWindow("999999")).toEqual({
			page: 417,
			pageSize: 24,
			from: 9984,
			size: 16,
		});
		expect(pageWindow(8, 24, 49)).toMatchObject({ page: 3, from: 48 });
		expect(pageWindow(8, 24, 0)).toMatchObject({ page: 1, from: 0 });
	});

	test("bounds API requests after validating the page size", () => {
		expect(
			seriesApiParams(new URLSearchParams("pageSize=bad&page=9x")),
		).toEqual({
			page: 1,
			pageSize: 20,
			from: 0,
			size: 20,
		});
		expect(
			seriesApiParams(new URLSearchParams("pageSize=101&page=999")),
		).toEqual({
			page: 100,
			pageSize: 100,
			from: 9900,
			size: 100,
		});
	});

	test("uses only supported sorts and reading states", () => {
		expect(
			browseParams(
				new URLSearchParams(
					"page=2&sort=date-desc&state=read&publisher=Image&year=2012",
				),
			),
		).toEqual({
			page: 2,
			sort: "date-desc",
			filters: { publisher: "Image", year: "2012", readingState: "read" },
		});
		expect(
			browseParams(
				new URLSearchParams("sort=constructor&state=no&publisher=+&year="),
			),
		).toEqual({
			page: 1,
			sort: undefined,
			filters: {},
		});
	});

	test("preserves unrelated parameters, including repeated keys, when navigating or changing filters", () => {
		const url = new URL(
			"https://example.org/search?q=A%26B&page=3&sort=date-asc&state=read&x=1&x=2",
		);
		expect(browseUrl(url, "page", "4")).toBe(
			"/search?q=A%26B&page=4&sort=date-asc&state=read&x=1&x=2",
		);
		expect(browseUrl(url, "state", null)).toBe(
			"/search?q=A%26B&page=1&sort=date-asc&x=1&x=2",
		);
		expect(browseUrl(url, "sort", "title-desc")).toBe(
			"/search?q=A%26B&page=1&sort=title-desc&state=read&x=1&x=2",
		);
		expect(browseUrl(url, "publisher", "A & B", "/series")).toBe(
			"/series?q=A%26B&page=1&sort=date-asc&state=read&x=1&x=2&publisher=A+%26+B",
		);
		expect(browseUrl(url, "year", "2012", "/series")).toBe(
			"/series?q=A%26B&page=1&sort=date-asc&state=read&x=1&x=2&year=2012",
		);
		expect(url.searchParams.get("page")).toBe("3");
	});
});

describe("no-match recovery", () => {
	test("detects any active filter", () => {
		expect(hasActiveFilters({})).toBe(false);
		expect(hasActiveFilters({ publisher: "Image" })).toBe(true);
		expect(hasActiveFilters({ year: "2012" })).toBe(true);
		expect(hasActiveFilters({ readingState: "read" })).toBe(true);
	});

	test("clears every filter and the page but keeps the query and sort", () => {
		const url = new URL(
			"http://localhost/search?q=saga&publisher=Image&year=2012&state=read&sort=title-asc&page=3",
		);
		expect(clearFiltersUrl(url)).toBe("/search?q=saga&sort=title-asc");
	});

	test("returns the bare path when nothing else remains", () => {
		const url = new URL("http://localhost/series?publisher=Image&page=2");
		expect(clearFiltersUrl(url)).toBe("/series");
	});
});
