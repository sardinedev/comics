import { ComicvineError, searchVolumes } from "@data/comicvine/comicvine";
import { querySeriesPage } from "@data/elastic/queries";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { searchSeries } from "./search";

vi.mock("@data/comicvine/comicvine", async (importOriginal) => ({
	...(await importOriginal<typeof import("@data/comicvine/comicvine")>()),
	searchVolumes: vi.fn(),
}));
vi.mock("@data/elastic/queries", () => ({ querySeriesPage: vi.fn() }));

describe("mixed series search", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	test("does not repeat library hits on a later ComicVine page", async () => {
		vi.mocked(querySeriesPage).mockResolvedValue({ total: 1, items: [] });
		vi.mocked(searchVolumes).mockResolvedValue({ total: 51, results: [] });

		const result = await searchSeries("Saga", 3, undefined, {
			publisher: "Image",
		});

		expect(result).toMatchObject({
			page: 3,
			totalPages: 3,
			library: { items: [] },
		});
		expect(querySeriesPage).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ from: 48, size: 24 }),
			undefined,
			{ publisher: "Image" },
			"Saga",
		);
		expect(searchVolumes).toHaveBeenCalledExactlyOnceWith("Saga", 24, 48);
	});

	test("corrects both offsets together when the request exceeds both sources", async () => {
		vi.mocked(querySeriesPage).mockResolvedValue({ total: 48, items: [] });
		vi.mocked(searchVolumes).mockResolvedValue({ total: 2, results: [] });

		const result = await searchSeries("Saga", 99999, "title-asc", {});

		expect(result).toMatchObject({ page: 2, totalPages: 2 });
		expect(searchVolumes).toHaveBeenNthCalledWith(1, "Saga", 16, 9984);
		expect(searchVolumes).toHaveBeenNthCalledWith(2, "Saga", 24, 24);
		expect(querySeriesPage).toHaveBeenCalledTimes(2);
		expect(querySeriesPage).toHaveBeenLastCalledWith(
			expect.objectContaining({ from: 24, size: 24 }),
			"title-asc",
			{},
			"Saga",
		);
	});

	test("marks zero ComicVine matches as a successful empty page", async () => {
		vi.mocked(querySeriesPage).mockResolvedValue({ total: 0, items: [] });
		vi.mocked(searchVolumes).mockResolvedValue({ total: 0, results: [] });

		const result = await searchSeries("zzzz", 1, undefined, {});

		expect(result.comicvine).toEqual({ results: [], total: 0, error: null });
	});

	test.each(["timeout", "rate-limited", "unavailable"] as const)(
		"keeps library results when ComicVine fails with %s",
		async (kind) => {
			const items = [{ series_id: "1", series_name: "Saga" }];
			vi.mocked(querySeriesPage).mockResolvedValue({
				total: 30,
				items,
			} as never);
			vi.mocked(searchVolumes).mockRejectedValue(
				new ComicvineError(kind, "volumes failed"),
			);

			const result = await searchSeries("Saga", 2, undefined, {});

			expect(result).toMatchObject({
				page: 2,
				totalPages: 2,
				library: { total: 30, items },
				comicvine: { results: [], total: 0, error: kind },
			});
		},
	);
});
