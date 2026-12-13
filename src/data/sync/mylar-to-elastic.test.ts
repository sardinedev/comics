import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComicvineSingleIssueResponse } from "../comicvine/comicvine.types";

// Env before imports
process.env.ELASTIC_API_KEY = "test-api-key";
process.env.ELASTIC_URL = "http://localhost:9200";

type StoredIssue = Record<string, unknown>;

const elasticState = {
	bulk: vi.fn(),
	mget: vi.fn(),
	/** In-memory `issues` index backing the default bulk and mget mocks. */
	store: new Map<string, StoredIssue>(),
};

type BulkRequest = { body: unknown[] };
type MgetRequest = { ids: string[]; _source: string[] };

function applyBulk({ body }: BulkRequest) {
	for (let i = 0; i < body.length; i += 2) {
		const { update } = body[i] as { update: { _id: string } };
		const { doc, upsert } = body[i + 1] as {
			doc: StoredIssue;
			upsert: StoredIssue;
		};
		const existing = elasticState.store.get(update._id);
		elasticState.store.set(
			update._id,
			existing ? { ...existing, ...doc } : { ...upsert },
		);
	}
	return { took: 1, errors: false, items: [] };
}

function readMget({ ids, _source }: MgetRequest) {
	return {
		docs: ids.map((id) => {
			const stored = elasticState.store.get(id);
			if (!stored) return { _index: "issues", _id: id, found: false };
			const source = Object.fromEntries(
				_source.filter((key) => key in stored).map((key) => [key, stored[key]]),
			);
			return { _index: "issues", _id: id, found: true, _source: source };
		}),
	};
}

type ComicvineIssueOverrides = Partial<
	Omit<ComicvineSingleIssueResponse, "image" | "volume">
> & {
	image?: Partial<ComicvineSingleIssueResponse["image"]>;
	volume?: Partial<ComicvineSingleIssueResponse["volume"]>;
};

function comicvineIssue(
	overrides: ComicvineIssueOverrides = {},
): ComicvineSingleIssueResponse {
	const { image, volume, ...issueOverrides } = overrides;

	return {
		aliases: "",
		api_detail_url: "",
		character_credits: [],
		characters_died_in: [],
		concept_credits: [],
		cover_date: "",
		date_added: "",
		date_last_updated: "",
		deck: "",
		description: "",
		disbanded_teams: [],
		first_appearance_characters: [],
		first_appearance_concepts: [],
		first_appearance_locations: [],
		first_appearance_objects: [],
		first_appearance_storyarcs: [],
		first_appearance_teams: [],
		has_staff_review: false,
		id: 1,
		image: {
			icon_url: "",
			medium_url: "",
			screen_url: "",
			screen_large_url: "",
			small_url: "",
			super_url: "",
			thumb_url: "",
			tiny_url: "",
			original_url: "",
			image_tags: "",
			...image,
		},
		issue_number: "1",
		location_credits: [],
		name: "",
		object_credits: [],
		person_credits: [],
		site_detail_url: "",
		store_date: "",
		story_arc_credits: [],
		team_credits: [],
		teams_disbanded_in: [],
		volume: {
			api_detail_url: "",
			id: 1,
			name: "Saga",
			site_detail_url: "",
			...volume,
		},
		...issueOverrides,
	};
}

vi.mock("@elastic/elasticsearch", () => {
	return {
		Client: class {
			bulk = (...args: unknown[]) => elasticState.bulk(...args);
			mget = (...args: unknown[]) => elasticState.mget(...args);
			indices = {};
		},
	};
});

vi.mock("../mylar/mylar", () => {
	return {
		mylarGetAllSeries: vi.fn(),
		mylarGetSeries: vi.fn(),
		mylarGetHistory: vi.fn(),
	};
});

vi.mock("../comicvine/comicvine", () => {
	return {
		getComicIssueDetails: vi.fn(),
	};
});

vi.mock("../../util/covers", () => {
	return {
		ensureCoverCached: vi.fn(),
		generateThumbHash: vi.fn(),
	};
});

const mylar = await import("../mylar/mylar");
const comicvine = await import("../comicvine/comicvine");
const covers = await import("../../util/covers");
const sync = await import("./mylar-to-elastic");

const mockedGetComicIssueDetails = vi.mocked(comicvine.getComicIssueDetails);
const mockedEnsureCoverCached = vi.mocked(covers.ensureCoverCached);
const mockedMylarGetAllSeries = vi.mocked(mylar.mylarGetAllSeries);
const mockedMylarGetHistory = vi.mocked(mylar.mylarGetHistory);
const mockedMylarGetSeries = vi.mocked(mylar.mylarGetSeries);

describe("syncMylarToElastic", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();

		// Default: an empty index that keeps what each sync writes
		elasticState.store.clear();
		elasticState.bulk.mockImplementation(async (request: BulkRequest) =>
			applyBulk(request),
		);
		elasticState.mget.mockImplementation(async (request: MgetRequest) =>
			readMget(request),
		);

		mockedMylarGetAllSeries.mockResolvedValue({
			result: "success",
			data: [
				{
					id: "s1",
					name: "Saga",
					publisher: "Image",
					status: "Downloaded",
					totalIssues: 10,
					year: "2012",
					latestIssue: "10",
					detailsURL: "",
					imageURL: "http://example.com/series.jpg",
				},
			],
		});

		mockedMylarGetSeries.mockResolvedValue({
			result: "success",
			data: {
				comic: [
					{
						id: "s1",
						name: "Saga",
						publisher: "Image",
						status: "Downloaded",
						totalIssues: 10,
						year: "2012",
						latestIssue: "10",
						detailsURL: "",
						imageURL: "http://example.com/series.jpg",
					},
				],
				issues: [
					{
						id: "i1",
						comicName: "Saga",
						imageURL: "http://example.com/i1.jpg",
						issueDate: "2026-01-01",
						name: "Issue One",
						number: "1",
						releaseDate: "2026-01-01",
						status: "Downloaded",
					},
				],
			},
		});

		mockedMylarGetHistory.mockResolvedValue({
			result: "success",
			data: [
				{
					ComicID: "s1",
					ComicName: "Saga",
					DateAdded: "2026-01-02 12:00:00",
					IssueID: "i1",
					Issue_Number: "1",
					Status: "Downloaded",
					Provider: "nzbhydra",
				},
			],
		});

		mockedGetComicIssueDetails.mockResolvedValue(
			comicvineIssue({
				store_date: "2026-01-03",
				description: "desc",
				image: { original_url: "http://example.com/i1-cv.jpg" },
				character_credits: [
					{ id: 1, name: "Alana", api_detail_url: "", site_detail_url: "" },
					{ id: 2, name: "Marko", api_detail_url: "", site_detail_url: "" },
				],
			}),
		);

		mockedEnsureCoverCached.mockResolvedValue("/covers/i1.jpg");
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("bulk upserts issues and preserves reading fields by using update+upsert", async () => {
		await sync.syncMylarToElastic({ refresh: "false" });

		const bulkCall = elasticState.bulk.mock.calls[0][0];
		expect(bulkCall.refresh).toBe("false");

		// body should be: update action then {doc, upsert}
		expect(bulkCall.body[0]).toEqual({
			update: { _index: "issues", _id: "i1" },
		});

		const payload = bulkCall.body[1];
		expect(payload.doc.reading_state).toBeUndefined();
		expect(payload.upsert.reading_state).toBe("unread");
	});

	it("fills added_to_library_at from history when Downloaded", async () => {
		await sync.syncMylarToElastic({ refresh: "false" });
		const payload = elasticState.bulk.mock.calls[0][0].body[1];
		expect(payload.doc.added_to_library_at).toMatch(/^2026-01-02T12:00:00/);
	});

	it.each(["Annual", "Infinity", "1e999"])(
		"keeps an existing issue number when Mylar returns %s",
		async (number) => {
			mockedMylarGetSeries.mockResolvedValue({
				result: "success",
				data: { comic: [{ id: "s1" }], issues: [{ id: "i1", number }] },
			});

			await sync.syncMylarToElastic();

			const { doc, upsert } = elasticState.bulk.mock.calls[0][0].body[1];
			expect(doc).not.toHaveProperty("issue_number");
			expect(upsert.issue_number).toBe(0);
		},
	);

	it.each([
		["0", 0],
		["1.5", 1.5],
		["12A", 12],
	])("syncs %s as issue number %d", async (number, expected) => {
		mockedMylarGetSeries.mockResolvedValue({
			result: "success",
			data: { comic: [{ id: "s1" }], issues: [{ id: "i1", number }] },
		});

		await sync.syncMylarToElastic();

		const { doc, upsert } = elasticState.bulk.mock.calls[0][0].body[1];
		expect(doc.issue_number).toBe(expected);
		expect(upsert.issue_number).toBe(expected);
	});

	it("leaves existing metadata untouched when optional fields are unavailable", async () => {
		mockedMylarGetSeries.mockResolvedValue({
			result: "success",
			data: {
				comic: [{ id: "s1", publisher: null, totalIssues: null }],
				issues: [
					{
						id: "i1",
						number: "1",
						imageURL: null,
						releaseDate: null,
						issueDate: "0000-00-00",
						name: null,
						status: "Unrecognized",
					},
				],
			},
		});

		await sync.syncMylarToElastic();

		const { doc, upsert } = elasticState.bulk.mock.calls[0][0].body[1];
		expect(doc).toStrictEqual({
			issue_id: "i1",
			series_id: "s1",
			issue_number: 1,
			synced_at: expect.any(String),
		});
		expect(upsert.issue_date).toBe("1900-01-01");
	});

	it("optionally enriches from ComicVine and caches covers", async () => {
		const syncPromise = sync.syncMylarToElastic({
			refresh: "false",
			enrichFromComicVine: true,
			cacheCovers: true,
		});
		await vi.runAllTimersAsync();
		await syncPromise;

		expect(comicvine.getComicIssueDetails).toHaveBeenCalledWith("i1");
		expect(covers.ensureCoverCached).toHaveBeenCalledWith("i1");

		const payload = elasticState.bulk.mock.calls[0][0].body[1];
		expect(payload.doc.issue_date).toBe("2026-01-03");
		expect(payload.doc.issue_description).toBe("desc");
		expect(payload.doc.issue_cover_url).toBe("/covers/i1.jpg");
		expect(payload.doc.characters).toEqual(["Alana", "Marko"]);
	});

	async function runEnrichmentSync(
		options: Parameters<typeof sync.syncMylarToElastic>[0] = {},
	) {
		const syncPromise = sync.syncMylarToElastic({
			refresh: "false",
			enrichFromComicVine: true,
			...options,
		});
		// Attach a handler now so a rejection is not reported as unhandled
		// while the throttle timers run.
		syncPromise.catch(() => {});
		await vi.runAllTimersAsync();
		return syncPromise;
	}

	it("marks successful enrichment explicitly", async () => {
		await runEnrichmentSync();

		expect(elasticState.store.get("i1")).toMatchObject({
			comicvine_enriched_at: expect.any(String),
			issue_date: "2026-01-03",
			issue_date_source: "comicvine",
		});
	});

	it("skips ComicVine call for issues already enriched", async () => {
		elasticState.store.set("i1", {
			comicvine_enriched_at: "2026-01-04T00:00:00.000Z",
		});

		await runEnrichmentSync();

		expect(comicvine.getComicIssueDetails).not.toHaveBeenCalled();
	});

	it("does not enrich an issue with zero character credits again", async () => {
		mockedGetComicIssueDetails.mockResolvedValue(
			comicvineIssue({ store_date: "2026-01-03", character_credits: [] }),
		);

		await runEnrichmentSync();
		expect(elasticState.store.get("i1")?.characters).toEqual([]);

		await runEnrichmentSync();
		expect(comicvine.getComicIssueDetails).toHaveBeenCalledTimes(1);
	});

	it("treats issues enriched before the marker existed as complete", async () => {
		elasticState.store.set("i1", { characters: [] });

		await runEnrichmentSync();

		expect(comicvine.getComicIssueDetails).not.toHaveBeenCalled();
	});

	it("looks up completion by issue ID beyond 10,000 documents", async () => {
		const issues = Array.from({ length: 10_001 }, (_, index) => ({
			id: `i${index}`,
			number: String(index),
		}));
		for (const { id } of issues) {
			elasticState.store.set(id, {
				comicvine_enriched_at: "2026-01-04T00:00:00.000Z",
			});
		}
		elasticState.store.delete("i10000");
		mockedMylarGetSeries.mockResolvedValue({
			result: "success",
			data: { comic: [{ id: "s1" }], issues },
		});

		await runEnrichmentSync();

		expect(elasticState.mget).toHaveBeenCalledWith(
			expect.objectContaining({ ids: issues.map(({ id }) => id) }),
		);
		expect(comicvine.getComicIssueDetails).toHaveBeenCalledTimes(1);
		expect(comicvine.getComicIssueDetails).toHaveBeenCalledWith("i10000");
	});

	it("keeps enriched values and reading progress through a fast sync", async () => {
		await runEnrichmentSync();
		const enriched = { ...elasticState.store.get("i1") };

		// The reader records progress between the two syncs.
		elasticState.store.set("i1", {
			...enriched,
			reading_state: "reading",
			current_page: 7,
		});
		mockedMylarGetSeries.mockResolvedValue({
			result: "success",
			data: {
				comic: [{ id: "s1", name: "Saga" }],
				issues: [
					{
						id: "i1",
						number: "1",
						imageURL: "http://example.com/i1-mylar.jpg",
						releaseDate: "2026-02-01",
						status: "Downloaded",
					},
				],
			},
		});

		await sync.syncMylarToElastic({ refresh: "false" });

		const { doc } = elasticState.bulk.mock.calls[1][0].body[1];
		expect(doc).not.toHaveProperty("issue_date");
		expect(elasticState.store.get("i1")).toMatchObject({
			issue_date: "2026-01-03",
			issue_date_source: "comicvine",
			issue_description: "desc",
			characters: ["Alana", "Marko"],
			comicvine_enriched_at: enriched.comicvine_enriched_at,
			reading_state: "reading",
			current_page: 7,
		});
	});

	it("keeps following Mylar dates when ComicVine has no store date", async () => {
		mockedGetComicIssueDetails.mockResolvedValue(
			comicvineIssue({ store_date: "" }),
		);
		await runEnrichmentSync();
		expect(elasticState.store.get("i1")).toMatchObject({
			issue_date: "2026-01-01",
			issue_date_source: "mylar",
		});

		mockedMylarGetSeries.mockResolvedValue({
			result: "success",
			data: {
				comic: [{ id: "s1" }],
				issues: [{ id: "i1", number: "1", releaseDate: "2026-02-01" }],
			},
		});
		await sync.syncMylarToElastic({ refresh: "false" });

		expect(elasticState.store.get("i1")?.issue_date).toBe("2026-02-01");
	});

	it("retries an issue whose enrichment failed", async () => {
		mockedGetComicIssueDetails.mockRejectedValueOnce(
			new Error("ComicVine API rate limit"),
		);

		await expect(runEnrichmentSync()).rejects.toThrow(
			"ComicVine API rate limit",
		);
		expect(elasticState.store.get("i1")).toBeUndefined();

		await runEnrichmentSync();

		expect(comicvine.getComicIssueDetails).toHaveBeenCalledTimes(2);
		expect(elasticState.store.get("i1")?.comicvine_enriched_at).toEqual(
			expect.any(String),
		);
	});

	it("saves enrichment fetched before a failure and retries only the failed issue", async () => {
		mockedMylarGetSeries.mockResolvedValue({
			result: "success",
			data: {
				comic: [{ id: "s1" }],
				issues: [
					{ id: "i1", number: "1" },
					{ id: "i2", number: "2" },
				],
			},
		});
		mockedGetComicIssueDetails
			.mockResolvedValueOnce(comicvineIssue({ store_date: "2026-01-03" }))
			.mockRejectedValueOnce(new Error("ComicVine API rate limit"));

		await expect(runEnrichmentSync()).rejects.toThrow(
			"ComicVine API rate limit",
		);
		expect(elasticState.store.get("i1")?.comicvine_enriched_at).toEqual(
			expect.any(String),
		);
		expect(elasticState.store.has("i2")).toBe(false);

		await runEnrichmentSync();

		expect(mockedGetComicIssueDetails.mock.calls.map(([id]) => id)).toEqual([
			"i1",
			"i2",
			"i2",
		]);
	});

	it("treats a missing index as having no indexed issues", async () => {
		elasticState.mget.mockResolvedValue({
			docs: [
				{
					_index: "issues",
					_id: "i1",
					error: { type: "index_not_found_exception" },
				},
			],
		});

		await runEnrichmentSync();

		expect(comicvine.getComicIssueDetails).toHaveBeenCalledWith("i1");
	});

	it("fails instead of guessing when indexed state cannot be read", async () => {
		elasticState.mget.mockResolvedValue({
			docs: [{ _index: "issues", _id: "i1", error: { type: "shard_failure" } }],
		});

		await expect(runEnrichmentSync()).rejects.toThrow(
			"Could not read document i1 from issues: shard_failure",
		);
		expect(comicvine.getComicIssueDetails).not.toHaveBeenCalled();
		expect(elasticState.bulk).not.toHaveBeenCalled();
	});

	it("returns stats with correct counts", async () => {
		const stats = await sync.syncMylarToElastic({ refresh: "false" });

		expect(stats).toEqual({
			seriesSeen: 1,
			seriesSynced: 1,
			issuesUpserted: 1,
			issuesEnriched: 0,
			coversCached: 0,
		});
	});

	it("does not set added_to_library_at for non-Downloaded issues", async () => {
		mockedMylarGetSeries.mockResolvedValue({
			result: "success",
			data: {
				comic: [
					{
						id: "s1",
						name: "Saga",
						publisher: "Image",
						status: "Downloaded",
						totalIssues: 10,
						year: "2012",
						latestIssue: "2",
						detailsURL: "",
						imageURL: "http://example.com/series1.jpg",
					},
				],
				issues: [
					{
						id: "i2",
						comicName: "Saga",
						imageURL: "http://example.com/i2.jpg",
						issueDate: "2026-01-05",
						name: "Issue Two",
						number: "2",
						releaseDate: "2026-01-05",
						status: "Wanted",
					},
				],
			},
		});

		await sync.syncMylarToElastic({ refresh: "false" });

		const payload = elasticState.bulk.mock.calls[0][0].body[1];
		expect(payload.doc.download_status).toBe("Wanted");
		expect(payload.doc.added_to_library_at).toBeUndefined();
	});

	it("respects seriesLimit option", async () => {
		mockedMylarGetAllSeries.mockResolvedValue({
			result: "success",
			data: [
				{
					id: "s1",
					name: "Saga",
					publisher: "Image",
					status: "Downloaded",
					totalIssues: 10,
					year: "2012",
					latestIssue: "10",
					detailsURL: "",
					imageURL: "http://example.com/series1.jpg",
				},
				{
					id: "s2",
					name: "The Walking Dead",
					publisher: "Image",
					status: "Downloaded",
					totalIssues: 193,
					year: "2003",
					latestIssue: "193",
					detailsURL: "",
					imageURL: "http://example.com/series2.jpg",
				},
			],
		});

		const stats = await sync.syncMylarToElastic({
			seriesLimit: 1,
			refresh: "false",
		});

		expect(stats.seriesSeen).toBe(2);
		expect(stats.seriesSynced).toBe(1);
		expect(mylar.mylarGetSeries).toHaveBeenCalledTimes(1);
	});

	it("handles multiple series and batches them", async () => {
		mockedMylarGetAllSeries.mockResolvedValue({
			result: "success",
			data: [
				{
					id: "s1",
					name: "Saga",
					publisher: "Image",
					status: "Downloaded",
					totalIssues: 2,
					year: "2012",
					latestIssue: "2",
					detailsURL: "",
					imageURL: "http://example.com/s1.jpg",
				},
				{
					id: "s2",
					name: "TWD",
					publisher: "Image",
					status: "Downloaded",
					totalIssues: 1,
					year: "2003",
					latestIssue: "1",
					detailsURL: "",
					imageURL: "http://example.com/s2.jpg",
				},
			],
		});

		mockedMylarGetSeries.mockImplementation((seriesId: string) => {
			if (seriesId === "s1") {
				return Promise.resolve({
					result: "success",
					data: {
						comic: [
							{
								id: "s1",
								name: "Saga",
								publisher: "Image",
								status: "Downloaded",
								totalIssues: 2,
								year: "2012",
								latestIssue: "2",
								detailsURL: "",
								imageURL: "http://example.com/s1.jpg",
							},
						],
						issues: [
							{
								id: "i1",
								comicName: "Saga",
								imageURL: "http://example.com/i1.jpg",
								issueDate: "2026-01-01",
								name: "Issue 1",
								number: "1",
								releaseDate: "2026-01-01",
								status: "Downloaded",
							},
							{
								id: "i2",
								comicName: "Saga",
								imageURL: "http://example.com/i2.jpg",
								issueDate: "2026-01-02",
								name: "Issue 2",
								number: "2",
								releaseDate: "2026-01-02",
								status: "Downloaded",
							},
						],
					},
				});
			}
			return Promise.resolve({
				result: "success",
				data: {
					comic: [
						{
							id: "s2",
							name: "TWD",
							publisher: "Image",
							status: "Downloaded",
							totalIssues: 1,
							year: "2003",
							latestIssue: "1",
							detailsURL: "",
							imageURL: "http://example.com/s2.jpg",
						},
					],
					issues: [
						{
							id: "i3",
							comicName: "TWD",
							imageURL: "http://example.com/i3.jpg",
							issueDate: "2026-01-03",
							name: "Issue 1",
							number: "1",
							releaseDate: "2026-01-03",
							status: "Downloaded",
						},
					],
				},
			});
		});

		const stats = await sync.syncMylarToElastic({ refresh: "false" });

		expect(stats.seriesSynced).toBe(2);
		expect(stats.issuesUpserted).toBe(3);
		expect(elasticState.bulk).toHaveBeenCalledTimes(2);
	});

	it("continues when ComicVine enrichment fails for an issue", async () => {
		mockedGetComicIssueDetails.mockRejectedValue(
			new Error("ComicVine API rate limit"),
		);

		await expect(
			sync.syncMylarToElastic({ enrichFromComicVine: true, refresh: "false" }),
		).rejects.toThrow("ComicVine API rate limit");

		// Sync should fail fast on enrichment errors (this is intentional - we want to know)
	});

	it("continues when cover caching fails for an issue", async () => {
		mockedEnsureCoverCached.mockResolvedValue(null);

		await sync.syncMylarToElastic({ cacheCovers: true, refresh: "false" });

		const payload = elasticState.bulk.mock.calls[0][0].body[1];
		// Should fall back to original imageURL
		expect(payload.doc.issue_cover_url).toBe("http://example.com/i1.jpg");
	});

	it("handles Mylar API failures", async () => {
		mockedMylarGetAllSeries.mockRejectedValue(
			new Error("Mylar connection refused"),
		);

		await expect(sync.syncMylarToElastic({ refresh: "false" })).rejects.toThrow(
			"Mylar connection refused",
		);
	});
});
