import type { Issue } from "@data/comics.types";
import { beforeEach, describe, expect, test, vi } from "vitest";

process.env.ELASTIC_API_KEY = "test-api-key";
process.env.ELASTIC_URL = "http://localhost:9200";

const elasticState = {
	count: vi.fn(),
	get: vi.fn(),
	search: vi.fn(),
	update: vi.fn(),
	openPointInTime: vi.fn(async () => ({ id: "snapshot-1" })),
	closePointInTime: vi.fn(async () => ({ succeeded: true })),
};

vi.mock("@elastic/elasticsearch", () => {
	return {
		Client: class {
			count = (...args: unknown[]) => elasticState.count(...args);
			get = (...args: unknown[]) => elasticState.get(...args);
			search = (...args: unknown[]) => elasticState.search(...args);
			update = (...args: unknown[]) => elasticState.update(...args);
			openPointInTime = elasticState.openPointInTime;
			closePointInTime = elasticState.closePointInTime;
		},
	};
});

const queries = await import("./queries");

const currentIssue: Issue = {
	issue_id: "issue-2",
	series_id: "series-1",
	issue_number: 2,
	issue_date: "2026-01-02",
	download_status: "Downloaded",
	synced_at: "2026-01-01T00:00:00.000Z",
};

const nextIssue: Issue = {
	issue_id: "issue-3",
	series_id: "series-1",
	issue_number: 3,
	issue_date: "2026-01-03",
	download_status: "Downloaded",
	synced_at: "2026-01-01T00:00:00.000Z",
};

describe("isSeriesIndexed", () => {
	test.each([
		{ count: 3, indexed: true },
		{ count: 0, indexed: false },
	])("reports $indexed for $count issues", async ({ count, indexed }) => {
		elasticState.count.mockResolvedValueOnce({ count });

		await expect(queries.isSeriesIndexed("series-1")).resolves.toBe(indexed);
		expect(elasticState.count).toHaveBeenLastCalledWith(
			expect.objectContaining({ query: { term: { series_id: "series-1" } } }),
		);
	});
});

describe("getIssue", () => {
	test("returns null only when Elasticsearch reports a missing document", async () => {
		elasticState.get.mockRejectedValueOnce({
			meta: { statusCode: 404, body: { found: false } },
		});

		await expect(queries.getIssue("issue-1")).resolves.toBeNull();
	});

	test.each([
		new Error("Elasticsearch unavailable"),
		{ meta: { statusCode: 503, body: { error: "unavailable" } } },
		{
			meta: {
				statusCode: 404,
				body: { error: { type: "index_not_found_exception" } },
			},
		},
	])("propagates datastore failures: %j", async (failure) => {
		elasticState.get.mockRejectedValueOnce(failure);

		await expect(queries.getIssue("issue-1")).rejects.toBe(failure);
	});
});

describe("getSeriesIssues", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	/** One page of hits from a 50-issue series where issues 1-30 are read. */
	function pageOfFiftyIssueSeries(page: number, pageSize: number) {
		const start = (page - 1) * pageSize;
		const hits = Array.from(
			{ length: Math.max(0, Math.min(pageSize, 50 - start)) },
			(_, index) => {
				const issueNumber = start + index + 1;
				return {
					_source: {
						...currentIssue,
						issue_id: `issue-${issueNumber}`,
						issue_number: issueNumber,
						reading_state: issueNumber <= 30 ? "read" : "unread",
					},
				};
			},
		);
		return {
			hits: { total: { value: 50, relation: "eq" }, hits },
			aggregations: {
				series: {
					hits: {
						hits: [{ _source: { series_id: "series-1", series_name: "Saga" } }],
					},
				},
				reading_states: {
					buckets: { read: { doc_count: 30 }, reading: { doc_count: 2 } },
				},
			},
		};
	}

	test.each([
		[1, 24],
		[2, 6],
		[3, 0],
	])(
		"returns whole-series reading totals on page %i (%i read cards visible)",
		async (page, visibleRead) => {
			elasticState.search.mockResolvedValueOnce(
				pageOfFiftyIssueSeries(page, 24),
			);

			const result = await queries.getSeriesIssues("series-1", page, 24);

			// The visible cards disagree with the series; totals must not.
			expect(
				result.items.filter((issue) => issue.reading_state === "read"),
			).toHaveLength(visibleRead);
			expect(result.readingTotals).toEqual({ read: 30, reading: 2 });
			expect(result.total).toBe(50);
			expect(result.series?.series_name).toBe("Saga");
			expect(elasticState.search).toHaveBeenCalledTimes(1);
			// Aggregations run over the whole series query; only hits are paged.
			expect(elasticState.search).toHaveBeenCalledWith(
				expect.objectContaining({
					query: { term: { series_id: "series-1" } },
					size: 24,
					from: (page - 1) * 24,
					aggs: {
						series: { top_hits: expect.objectContaining({ size: 1 }) },
						reading_states: {
							filters: {
								filters: {
									read: { term: { reading_state: "read" } },
									reading: { term: { reading_state: "reading" } },
								},
							},
						},
					},
				}),
			);
		},
	);

	test("keeps the series identity even when there are no visible cards", async () => {
		const response = pageOfFiftyIssueSeries(1, 24);
		response.hits.hits = [];
		elasticState.search.mockResolvedValueOnce(response);

		const result = await queries.getSeriesIssues("series-1");

		expect(result.items).toEqual([]);
		expect(result.series).toMatchObject({
			series_id: "series-1",
			series_name: "Saga",
		});
		expect(elasticState.search).toHaveBeenCalledTimes(1);
	});

	test("fetches the reported last page of a library series on overflow", async () => {
		elasticState.search
			.mockResolvedValueOnce(pageOfFiftyIssueSeries(9, 24))
			.mockResolvedValueOnce(pageOfFiftyIssueSeries(3, 24));

		const result = await queries.getSeriesIssues("series-1", 9);

		expect(result).toMatchObject({
			page: 3,
			totalPages: 3,
			series: { series_name: "Saga" },
		});
		expect(result.items.map((issue) => issue.issue_number)).toEqual([49, 50]);
		expect(elasticState.search).toHaveBeenCalledTimes(2);
		expect(elasticState.search).toHaveBeenLastCalledWith(
			expect.objectContaining({ from: 48, size: 24 }),
		);
	});

	test("reports zero totals when the aggregation is missing", async () => {
		elasticState.search.mockResolvedValueOnce({
			hits: { total: { value: 0, relation: "eq" }, hits: [] },
		});

		const result = await queries.getSeriesIssues("series-1");

		expect(result.readingTotals).toEqual({ read: 0, reading: 0 });
	});
});

describe("series browsing", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	function seriesPage(total: number, ids: string[] = []) {
		return {
			hits: { hits: ids.map((series_id) => ({ _source: { series_id } })) },
			aggregations: { total_series: { value: total } },
		};
	}

	test("does not advertise or fetch pages beyond the result window", async () => {
		elasticState.search.mockResolvedValueOnce(seriesPage(30_000, ["last"]));

		const result = await queries.getAllSeries(99999, 24);

		expect(elasticState.search).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ from: 9984, size: 16 }),
		);
		expect(result).toMatchObject({
			page: 417,
			totalPages: 417,
			pageSize: 24,
			total: 30_000,
		});
	});

	test("normalizes invalid numbers and returns an empty first page without a retry", async () => {
		elasticState.search.mockResolvedValueOnce(seriesPage(0));

		const result = await queries.getAllSeries(NaN, Infinity);

		expect(elasticState.search).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ from: 0, size: 24 }),
		);
		expect(result).toMatchObject({ page: 1, totalPages: 0, items: [] });
	});

	test("returns the actual last search page with filters and sort intact", async () => {
		elasticState.search
			.mockResolvedValueOnce(seriesPage(25))
			.mockResolvedValueOnce(seriesPage(25, ["s25"]));

		const result = await queries.searchLibrarySeries(
			"Saga",
			9,
			24,
			"title-desc",
			{ readingState: "read" },
		);

		expect(result).toMatchObject({
			page: 2,
			totalPages: 2,
			items: [{ series_id: "s25" }],
		});
		expect(elasticState.search).toHaveBeenCalledTimes(2);
		expect(elasticState.search).toHaveBeenLastCalledWith(
			expect.objectContaining({
				from: 24,
				size: 24,
				query: {
					bool: expect.objectContaining({
						filter: [{ term: { reading_state: "read" } }],
						minimum_should_match: 1,
					}),
				},
				sort: expect.arrayContaining([{ "series_name.keyword": "desc" }]),
			}),
		);
	});
});

describe("collapsed series summaries", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	const SERIES_SOURCE_FIELDS = [
		"series_id",
		"series_name",
		"series_year",
		"series_publisher",
		"series_total_issues",
	];
	const COVER_SOURCE_FIELDS = ["issue_cover_url", "issue_cover_thumb_hash"];

	const coveredHit = (innerHitName: string) => ({
		_source: {
			series_id: "saga",
			series_name: "Saga",
			series_year: "2012",
			series_publisher: "Image",
			series_total_issues: 66,
		},
		inner_hits: {
			[innerHitName]: {
				hits: {
					hits: [
						{
							_source: {
								issue_cover_url: "/covers/saga-1.jpg",
								issue_cover_thumb_hash: "thumb-saga",
							},
						},
					],
				},
			},
		},
	});
	const coveredSummary = {
		series_id: "saga",
		series_name: "Saga",
		series_year: "2012",
		series_cover_url: "/covers/saga-1.jpg",
		series_cover_thumb_hash: "thumb-saga",
		series_publisher: "Image",
		series_total_issues: 66,
	};
	// A sparse series document with no cover inner hit.
	const uncoveredHit = { _source: { series_id: "bare" } };
	const uncoveredSummary = {
		series_id: "bare",
		series_name: "",
		series_year: "",
		series_cover_url: undefined,
		series_cover_thumb_hash: undefined,
		series_publisher: undefined,
		series_total_issues: undefined,
	};

	test("maps series hits with and without a cover, skipping hits without a source", async () => {
		elasticState.search.mockResolvedValueOnce({
			hits: { hits: [coveredHit("first_issue"), uncoveredHit, {}] },
			aggregations: { total_series: { value: 2 } },
		});

		const result = await queries.getAllSeries(1, 24);

		expect(result.items).toEqual([coveredSummary, uncoveredSummary]);
	});

	test("reads the cover from the query's own inner hit name", async () => {
		// A latest_cover inner hit is not the browse query's first issue.
		elasticState.search.mockResolvedValueOnce({
			hits: { hits: [coveredHit("latest_cover")] },
			aggregations: { total_series: { value: 1 } },
		});

		const result = await queries.getAllSeries(1, 24);

		expect(result.items[0]).toMatchObject({
			series_id: "saga",
			series_cover_url: undefined,
			series_cover_thumb_hash: undefined,
		});
	});

	test("recently added series share the projection via their latest cover", async () => {
		elasticState.search.mockResolvedValueOnce({
			hits: { hits: [coveredHit("latest_cover"), uncoveredHit] },
		});

		const result = await queries.getRecentlyAdded(6);

		expect(result).toEqual([coveredSummary, uncoveredSummary]);
		expect(elasticState.search).toHaveBeenCalledExactlyOnceWith({
			index: "issues",
			size: 6,
			collapse: {
				field: "series_id",
				inner_hits: {
					name: "latest_cover",
					size: 1,
					sort: [{ issue_date: "desc" }],
					_source: COVER_SOURCE_FIELDS,
				},
			},
			sort: [{ added_to_library_at: "desc" }],
			_source: SERIES_SOURCE_FIELDS,
		});
	});

	test("library browsing sends filters and sort without relevance clauses", async () => {
		elasticState.search.mockResolvedValueOnce({
			hits: { hits: [] },
			aggregations: { total_series: { value: 0 } },
		});

		await queries.getAllSeries(1, 18, "date-desc", {
			publisher: "Image",
			year: "2012",
			readingState: "reading",
		});

		expect(elasticState.search).toHaveBeenCalledExactlyOnceWith({
			index: "issues",
			size: 18,
			from: 0,
			query: {
				bool: {
					filter: [
						{ term: { series_publisher: "Image" } },
						{ term: { series_year: "2012" } },
						{ term: { reading_state: "reading" } },
					],
				},
			},
			sort: [
				{ series_year: "desc" },
				{ "series_name.keyword": "asc" },
				{ series_id: "asc" },
			],
			collapse: {
				field: "series_id",
				inner_hits: {
					name: "first_issue",
					size: 1,
					sort: [{ issue_date: "asc" }],
					_source: COVER_SOURCE_FIELDS,
				},
			},
			_source: SERIES_SOURCE_FIELDS,
			aggs: {
				total_series: {
					cardinality: { field: "series_id", precision_threshold: 10_000 },
				},
			},
		});
	});

	test("library search keeps relevance clauses and sorts by score by default", async () => {
		elasticState.search.mockResolvedValueOnce({
			hits: { hits: [] },
			aggregations: { total_series: { value: 0 } },
		});

		await queries.searchLibrarySeries("Saga", 1, 24);

		expect(elasticState.search).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				from: 0,
				size: 24,
				query: {
					bool: {
						filter: [],
						should: [
							{
								multi_match: {
									query: "Saga",
									fields: ["series_name^3", "series_publisher"],
									type: "best_fields",
									fuzziness: "AUTO",
								},
							},
							{
								prefix: {
									"series_name.keyword": { value: "Saga", boost: 2 },
								},
							},
						],
						minimum_should_match: 1,
					},
				},
				sort: [{ _score: "desc" }, { series_id: "asc" }],
				_source: SERIES_SOURCE_FIELDS,
			}),
		);
	});
});

describe("getSeriesCacheManifest", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	test("uses server order and preserves gaps around downloaded issues", async () => {
		elasticState.search.mockResolvedValueOnce({
			hits: {
				hits: [
					{
						_source: {
							...currentIssue,
							issue_id: "issue-1",
							issue_number: 1,
							series_name: "Saga",
							series_year: "2012",
							reading_state: "unread",
						},
					},
					{
						_source: {
							...currentIssue,
							issue_id: "issue-gap",
							issue_number: 1.5,
							download_status: "Wanted",
						},
					},
					{
						_source: {
							...currentIssue,
							issue_id: "issue-2",
							issue_number: 2,
							series_name: "Saga",
							series_year: "2012",
							reading_state: "read",
						},
					},
				],
			},
		});

		const result = await queries.getSeriesCacheManifest("series-1");

		expect(result.downloadedIssues).toEqual([
			expect.objectContaining({
				issue_id: "issue-1",
				previousIssue: null,
				nextIssue: expect.objectContaining({ issue_id: "issue-gap" }),
			}),
			expect.objectContaining({
				issue_id: "issue-2",
				previousIssue: expect.objectContaining({ issue_id: "issue-gap" }),
				nextIssue: null,
			}),
		]);
		expect([...result.unreadDownloadedIssueIds]).toEqual(["issue-1"]);
		expect(elasticState.search).toHaveBeenCalledWith(
			expect.objectContaining({
				query: { term: { series_id: "series-1" } },
				sort: [
					{ issue_number: "asc" },
					{ issue_date: "asc" },
					{ issue_id: "asc" },
				],
			}),
		);
	});
});

describe("canonical series pagination", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	function seriesHits(count: number) {
		return Array.from({ length: count }, (_, index) => {
			const issueNumber = index + 1;
			const issueId = `issue-${String(issueNumber).padStart(4, "0")}`;
			return {
				_source: {
					...currentIssue,
					issue_id: issueId,
					issue_number: issueNumber,
					download_status: issueNumber === 1001 ? "Wanted" : "Downloaded",
				},
				sort: [issueNumber, Date.parse("2026-01-02"), issueId],
			};
		});
	}

	test("includes downloaded issues and preserves a gap beyond the first page", async () => {
		const hits = seriesHits(1002);
		elasticState.search
			.mockResolvedValueOnce({ hits: { hits: hits.slice(0, 1000) } })
			.mockResolvedValueOnce({ hits: { hits: hits.slice(1000) } });
		const result = await queries.getSeriesCacheManifest("series-1");
		expect(result.downloadedIssues).toHaveLength(1001);
		expect(result.downloadedIssues.at(-2)).toMatchObject({
			issue_id: "issue-1000",
			nextIssue: { issue_id: "issue-1001" },
		});
		expect(result.downloadedIssues.at(-1)).toMatchObject({
			issue_id: "issue-1002",
			previousIssue: { issue_id: "issue-1001" },
			nextIssue: null,
		});
		expect(result.unreadDownloadedIssueIds.has("issue-1002")).toBe(true);
		expect(elasticState.search).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				search_after: hits[999].sort,
				sort: [
					{ issue_number: "asc" },
					{ issue_date: "asc" },
					{ issue_id: "asc" },
				],
			}),
		);
	});

	test.each([1000, 1001])(
		"finds neighbors across the page boundary for issue %i",
		async (issueNumber) => {
			const hits = seriesHits(1002);
			elasticState.search
				.mockResolvedValueOnce({ hits: { hits: hits.slice(0, 1000) } })
				.mockResolvedValueOnce({ hits: { hits: hits.slice(1000) } });
			const result = await queries.getAdjacentSeriesIssueReferences({
				issue_id: `issue-${issueNumber}`,
				series_id: "series-1",
			});
			expect(result).toMatchObject({
				previousIssue: {
					issue_id: `issue-${String(issueNumber - 1).padStart(4, "0")}`,
				},
				nextIssue: { issue_id: `issue-${issueNumber + 1}` },
			});
		},
	);

	test("uses the complete sort tuple when issue number and date are tied", async () => {
		const hits = seriesHits(1001).map((hit) => ({
			...hit,
			_source: { ...hit._source, issue_number: 1 },
			sort: [1, 0, hit._source.issue_id],
		}));
		elasticState.search
			.mockResolvedValueOnce({ hits: { hits: hits.slice(0, 1000) } })
			.mockResolvedValueOnce({ hits: { hits: hits.slice(1000) } });
		const result = await queries.getAdjacentSeriesIssueReferences({
			issue_id: "issue-1000",
			series_id: "series-1",
		});
		expect(result.nextIssue?.issue_id).toBe("issue-1001");
		expect(elasticState.search).toHaveBeenLastCalledWith(
			expect.objectContaining({ search_after: [1, 0, "issue-1000"] }),
		);
	});

	test("rejects a repeated cursor even when its array is a different instance", async () => {
		const hits = seriesHits(1000);
		elasticState.search
			.mockResolvedValueOnce({ hits: { hits } })
			.mockResolvedValueOnce({
				hits: { hits: hits.map((hit) => ({ ...hit, sort: [...hit.sort] })) },
			});
		await expect(queries.getSeriesCacheManifest("series-1")).rejects.toThrow(
			"Canonical series pagination did not advance",
		);
		expect(elasticState.search).toHaveBeenCalledTimes(2);
	});

	test("keeps pagination on the same snapshot and closes the latest snapshot ID", async () => {
		const hits = seriesHits(1002);
		elasticState.search
			.mockImplementationOnce(async (request) => {
				expect(request.pit).toEqual({ id: "snapshot-1", keep_alive: "1m" });
				expect(request).not.toHaveProperty("index");
				return { pit_id: "snapshot-2", hits: { hits: hits.slice(0, 1000) } };
			})
			.mockImplementationOnce(async (request) => {
				expect(request.pit).toEqual({ id: "snapshot-2", keep_alive: "1m" });
				return { pit_id: "snapshot-3", hits: { hits: hits.slice(1000) } };
			});
		const result = await queries.getAdjacentSeriesIssueReferences({
			issue_id: "issue-1000",
			series_id: "series-1",
		});
		expect(result.nextIssue?.issue_id).toBe("issue-1001");
		expect(elasticState.openPointInTime).toHaveBeenCalledWith({
			index: "issues",
			keep_alive: "1m",
		});
		expect(elasticState.closePointInTime).toHaveBeenCalledWith({
			id: "snapshot-3",
		});
	});

	test("closes the snapshot on search failure without masking the original error", async () => {
		const failure = new Error("search failed");
		elasticState.search.mockRejectedValueOnce(failure);
		elasticState.closePointInTime.mockRejectedValueOnce(
			new Error("close failed"),
		);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(queries.getSeriesCacheManifest("series-1")).rejects.toBe(
				failure,
			);
			expect(elasticState.closePointInTime).toHaveBeenCalledWith({
				id: "snapshot-1",
			});
			expect(errorSpy).toHaveBeenCalledOnce();
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("finishes on an empty page when the series is an exact page multiple", async () => {
		elasticState.search
			.mockResolvedValueOnce({ hits: { hits: seriesHits(1000) } })
			.mockResolvedValueOnce({ hits: { hits: [] } });
		const result = await queries.getSeriesCacheManifest("series-1");
		expect(result.downloadedIssues).toHaveLength(1000);
		expect(result.downloadedIssues.at(-1)?.nextIssue).toBeNull();
		expect(elasticState.search).toHaveBeenCalledTimes(2);
	});
});

describe("getDownloadedSeriesIssues", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	test("fetches all downloaded issues for cache status", async () => {
		elasticState.search.mockResolvedValue({
			hits: {
				hits: [
					{
						_source: {
							issue_id: "i1",
							series_id: "s1",
							series_name: "Saga",
							series_year: "2012",
							issue_number: 1,
							issue_name: "One",
							issue_date: "2026-01-01",
							issue_cover_url: "/covers/i1.jpg",
							issue_cover_thumb_hash: "thumb",
						},
					},
				],
			},
		});

		const issues = await queries.getDownloadedSeriesIssues("s1");

		expect(issues).toHaveLength(1);
		expect(elasticState.search).toHaveBeenCalledWith({
			index: "issues",
			size: 1000,
			query: {
				bool: {
					filter: [
						{ term: { series_id: "s1" } },
						{ term: { download_status: "Downloaded" } },
					],
				},
			},
			sort: [{ issue_number: "asc" }],
			_source: [
				"issue_id",
				"series_id",
				"series_name",
				"series_year",
				"issue_number",
				"issue_name",
				"issue_date",
				"issue_cover_url",
				"issue_cover_thumb_hash",
			],
		});
	});
});

describe("getUnreadDownloadedSeriesIssues", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	test("fetches unread downloaded issues for cache metadata", async () => {
		elasticState.search.mockResolvedValue({
			hits: {
				hits: [
					{
						_source: {
							issue_id: "i1",
							series_id: "s1",
							series_name: "Saga",
							series_year: "2012",
							issue_number: 1,
							issue_name: "One",
							issue_date: "2026-01-01",
							issue_cover_url: "/covers/i1.jpg",
							issue_cover_thumb_hash: "thumb",
						},
					},
				],
			},
		});

		const issues = await queries.getUnreadDownloadedSeriesIssues("s1");

		expect(issues).toEqual([
			{
				issue_id: "i1",
				series_id: "s1",
				series_name: "Saga",
				series_year: "2012",
				issue_number: 1,
				issue_name: "One",
				issue_date: "2026-01-01",
				issue_cover_url: "/covers/i1.jpg",
				issue_cover_thumb_hash: "thumb",
			},
		]);
		expect(elasticState.search).toHaveBeenCalledWith({
			index: "issues",
			size: 1000,
			query: {
				bool: {
					filter: [
						{ term: { series_id: "s1" } },
						{ term: { download_status: "Downloaded" } },
						{
							bool: {
								should: [
									{ term: { reading_state: "unread" } },
									{
										bool: {
											must_not: [{ exists: { field: "reading_state" } }],
										},
									},
								],
								minimum_should_match: 1,
							},
						},
					],
				},
			},
			sort: [{ issue_number: "asc" }],
			_source: [
				"issue_id",
				"series_id",
				"series_name",
				"series_year",
				"issue_number",
				"issue_name",
				"issue_date",
				"issue_cover_url",
				"issue_cover_thumb_hash",
			],
		});
	});
});

describe("getNextDownloadedIssue", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	test("fetches the next downloaded issue in the same series", async () => {
		elasticState.search.mockResolvedValueOnce({
			hits: { hits: [{ _source: nextIssue }] },
		});

		const result = await queries.getNextDownloadedIssue(currentIssue);

		expect(result).toBe(nextIssue);
		expect(elasticState.search).toHaveBeenCalledWith({
			index: "issues",
			size: 1,
			query: {
				bool: {
					filter: [
						{ term: { series_id: "series-1" } },
						{ term: { download_status: "Downloaded" } },
						{ range: { issue_number: { gt: 2 } } },
					],
				},
			},
			sort: [{ issue_number: "asc" }, { issue_date: "asc" }],
		});
	});

	test("returns null when there is no downloaded next issue", async () => {
		elasticState.search.mockResolvedValueOnce({ hits: { hits: [] } });

		await expect(
			queries.getNextDownloadedIssue(currentIssue),
		).resolves.toBeNull();
	});
});

describe("getAdjacentSeriesIssueReferences", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	test("returns neighbours from server ordering without download filtering", async () => {
		elasticState.search.mockResolvedValueOnce({
			hits: {
				hits: [
					{
						_source: { ...currentIssue, issue_id: "issue-1", issue_number: 1 },
					},
					{ _source: currentIssue },
					{
						_source: {
							...nextIssue,
							download_status: "Wanted",
						},
					},
				],
			},
		});

		await expect(
			queries.getAdjacentSeriesIssueReferences(currentIssue),
		).resolves.toEqual({
			previousIssue: {
				issue_id: "issue-1",
				issue_number: 1,
				issue_name: undefined,
			},
			nextIssue: {
				issue_id: "issue-3",
				issue_number: 3,
				issue_name: undefined,
			},
		});
		expect(elasticState.search).toHaveBeenCalledWith(
			expect.objectContaining({
				query: { term: { series_id: "series-1" } },
				sort: [
					{ issue_number: "asc" },
					{ issue_date: "asc" },
					{ issue_id: "asc" },
				],
			}),
		);
	});
});

describe("updateReadingProgress", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	// `elasticState.update` is mocked: these tests verify the request/params/script
	// contract sent to Elasticsearch and how its result maps to `applied`. The
	// behavior tests run the script through a JavaScript approximation of Painless
	// (see `applyUpdateScript`); exact Painless semantics still require a live ES.
	function updateRequest() {
		return elasticState.update.mock.calls[0][0] as {
			index: string;
			id: string;
			script: { source: string; params: Record<string, unknown> };
		};
	}

	test("sends the full progress-update script contract and params", async () => {
		elasticState.update.mockResolvedValue({ result: "updated" });

		await queries.updateReadingProgress("issue-2", {
			currentPage: 12,
			totalPages: 24,
			updatedAt: "2026-08-16T12:34:56.000Z",
		});

		const { index, id, script } = updateRequest();
		expect(index).toBe("issues");
		expect(id).toBe("issue-2");
		expect(script.params).toEqual({
			current_page: 12,
			total_pages: 24,
			updated_at: "2026-08-16T12:34:56.000Z",
		});
		// Stale guard: a timestamp that is not strictly newer than the stored one is a no-op.
		expect(script.source).toMatch(
			/ctx\._source\.progress_updated_at != null && params\.updated_at\.compareTo\(ctx\._source\.progress_updated_at\) <= 0\) \{\s*\n\s*ctx\.op = 'noop';\s*\n\s*return;/,
		);
		// Required field writes.
		expect(script.source).toMatch(
			/ctx\._source\.current_page = params\.current_page;/,
		);
		expect(script.source).toMatch(
			/ctx\._source\.progress_updated_at = params\.updated_at;/,
		);
		expect(script.source).toMatch(
			/ctx\._source\.last_opened_at = params\.updated_at;/,
		);
		// Completion transition.
		expect(script.source).toMatch(
			/params\.total_pages > 0 && params\.current_page >= params\.total_pages\) \{\s*\n\s*ctx\._source\.reading_state = 'read';\s*\n\s*ctx\._source\.completed_at = params\.updated_at;/,
		);
		// In-progress transition clears any prior completion.
		expect(script.source).toMatch(
			/else if \(params\.current_page > 0\) \{\s*\n\s*ctx\._source\.reading_state = 'reading';\s*\n\s*ctx\._source\.completed_at = null;/,
		);
		// Start timestamp is only ever set once.
		expect(script.source).toMatch(
			/ctx\._source\.started_reading_at == null && params\.current_page > 0\) \{\s*\n\s*ctx\._source\.started_reading_at = params\.updated_at;/,
		);
	});

	/**
	 * Runs the sent Painless script against an in-memory document. The script
	 * only uses syntax shared with JavaScript apart from `String.compareTo`, so
	 * translating that one call is enough to exercise its real branching.
	 */
	function applyUpdateScript(source: Record<string, unknown>) {
		const { script } = updateRequest();
		const run = new Function(
			"ctx",
			"params",
			"compare",
			script.source.replace(
				/([\w.]+)\.compareTo\(([\w.]+)\)/g,
				"compare($1, $2)",
			),
		);
		const ctx: { op?: string; _source: Record<string, unknown> } = {
			_source: { ...source },
		};
		run(ctx, script.params, (a: string, b: string) =>
			a < b ? -1 : a > b ? 1 : 0,
		);
		return ctx;
	}

	/** Shape of a freshly synced issue: sync never sets a page count. */
	const newlyImported = {
		issue_id: "issue-2",
		reading_state: "unread",
		current_page: 0,
		is_favorite: false,
	};

	test("first page of a newly imported issue stores the archive page count", async () => {
		elasticState.update.mockResolvedValue({ result: "updated" });

		await queries.updateReadingProgress("issue-2", {
			currentPage: 1,
			totalPages: 24,
			updatedAt: "2026-08-16T12:00:00.000Z",
		});

		const ctx = applyUpdateScript(newlyImported);
		expect(ctx.op).toBeUndefined();
		expect(ctx._source).toMatchObject({
			current_page: 1,
			issue_page_count: 24,
			reading_state: "reading",
			completed_at: null,
			progress_updated_at: "2026-08-16T12:00:00.000Z",
			started_reading_at: "2026-08-16T12:00:00.000Z",
		});
	});

	test("reaching the last page marks the issue read with its page count", async () => {
		elasticState.update.mockResolvedValue({ result: "updated" });

		await queries.updateReadingProgress("issue-2", {
			currentPage: 24,
			totalPages: 24,
			updatedAt: "2026-08-16T13:00:00.000Z",
		});

		const ctx = applyUpdateScript({
			...newlyImported,
			reading_state: "reading",
			current_page: 12,
			progress_updated_at: "2026-08-16T12:00:00.000Z",
			started_reading_at: "2026-08-16T12:00:00.000Z",
		});
		expect(ctx._source).toMatchObject({
			current_page: 24,
			issue_page_count: 24,
			reading_state: "read",
			completed_at: "2026-08-16T13:00:00.000Z",
			started_reading_at: "2026-08-16T12:00:00.000Z",
		});
	});

	test.each([
		["older", "2026-08-16T11:00:00.000Z"],
		["duplicate", "2026-08-16T12:00:00.000Z"],
	])(
		"a %s update cannot overwrite newer progress or its page count",
		async (_, updatedAt) => {
			elasticState.update.mockResolvedValue({ result: "noop" });

			await queries.updateReadingProgress("issue-2", {
				currentPage: 3,
				totalPages: 30,
				updatedAt,
			});

			const stored = {
				...newlyImported,
				reading_state: "reading",
				current_page: 12,
				issue_page_count: 24,
				progress_updated_at: "2026-08-16T12:00:00.000Z",
			};
			const ctx = applyUpdateScript(stored);
			expect(ctx.op).toBe("noop");
			expect(ctx._source).toEqual(stored);
		},
	);

	test("maps an ES 'updated' result to applied: true with the request's timestamp", async () => {
		elasticState.update.mockResolvedValue({ result: "updated" });

		await expect(
			queries.updateReadingProgress("issue-2", {
				currentPage: 12,
				totalPages: 24,
				updatedAt: "2026-08-16T12:34:56.000Z",
			}),
		).resolves.toEqual({
			applied: true,
			updatedAt: "2026-08-16T12:34:56.000Z",
		});
	});

	test("caps a timestamp from a fast client clock at the server clock", async () => {
		elasticState.update.mockResolvedValue({ result: "updated" });

		await expect(
			queries.updateReadingProgress(
				"issue-2",
				{
					currentPage: 12,
					totalPages: 24,
					updatedAt: "2027-01-01T00:00:00.000Z",
				},
				new Date("2026-08-16T12:34:56.000Z"),
			),
		).resolves.toEqual({
			applied: true,
			updatedAt: "2026-08-16T12:34:56.000Z",
		});
		expect(updateRequest().script.params.updated_at).toBe(
			"2026-08-16T12:34:56.000Z",
		);
	});

	test("maps an ES 'noop' result to applied: false, reflecting a stale/duplicate write", async () => {
		elasticState.update.mockResolvedValue({ result: "noop" });

		await expect(
			queries.updateReadingProgress("issue-2", {
				currentPage: 8,
				totalPages: 24,
				updatedAt: "2026-08-16T12:34:56.000Z",
			}),
		).resolves.toEqual({
			applied: false,
			updatedAt: "2026-08-16T12:34:56.000Z",
		});
	});
});
