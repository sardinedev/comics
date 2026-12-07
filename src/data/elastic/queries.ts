import type { Issue, ReadingState } from "@data/comics.types";
import type { estypes } from "@elastic/elasticsearch";
import { elastic } from "./elastic";
import { ISSUES_INDEX } from "./models/issue.model";

type SeriesHitSource = Pick<
	Issue,
	| "series_id"
	| "series_name"
	| "series_year"
	| "series_publisher"
	| "series_total_issues"
>;
type CoverHitSource = Pick<Issue, "issue_cover_url" | "issue_cover_thumb_hash">;
type SeriesAggregations = { total_series: { value: number } };

export type SeriesSummary = {
	series_id: string;
	series_name: string;
	series_year: string;
	series_cover_url?: string;
	series_cover_thumb_hash?: string;
	series_publisher?: string;
	series_total_issues?: number;
};

export type PaginatedResult<T> = {
	items: T[];
	total: number;
	page: number;
	pageSize: number;
	totalPages: number;
};

export type SeriesSort = "title-asc" | "title-desc" | "date-asc" | "date-desc";

export type SeriesFilters = {
	publisher?: string;
	year?: string;
	readingState?: "unread" | "reading" | "read";
};

export type SeriesFilterOptions = {
	publishers: string[];
	years: string[];
};

/**
 * Minimal issue fields required to build browser-cache sidecar metadata.
 *
 * This keeps the bulk cache queries small while still giving the client enough
 * information to render cached issues without another metadata request.
 */
export type DownloadableIssueForCache = Pick<
	Issue,
	| "issue_id"
	| "series_id"
	| "series_name"
	| "series_year"
	| "issue_number"
	| "issue_name"
	| "issue_date"
	| "issue_cover_url"
	| "issue_cover_thumb_hash"
>;

export type DownloadableIssueBundleMetadata = DownloadableIssueForCache & {
	previousIssue: CacheIssueReference | null;
	nextIssue: CacheIssueReference | null;
};

export type CacheIssueReference = Pick<
	Issue,
	"issue_id" | "issue_number" | "issue_name"
>;

type SeriesIssueForCache = Pick<
	Issue,
	| "issue_id"
	| "series_id"
	| "series_name"
	| "series_year"
	| "issue_number"
	| "issue_name"
	| "issue_date"
	| "issue_cover_url"
	| "issue_cover_thumb_hash"
	| "download_status"
	| "reading_state"
>;

type SortClause = Record<string, "asc" | "desc">;
type HitWithSource<T> = { _source?: T };

const SORT_CLAUSES: Record<SeriesSort, SortClause[]> = {
	"title-asc": [{ "series_name.keyword": "asc" }, { series_year: "asc" }],
	"title-desc": [{ "series_name.keyword": "desc" }, { series_year: "desc" }],
	"date-asc": [{ series_year: "asc" }, { "series_name.keyword": "asc" }],
	"date-desc": [{ series_year: "desc" }, { "series_name.keyword": "asc" }],
};

const CACHE_ISSUE_SOURCE_FIELDS = [
	"issue_id",
	"series_id",
	"series_name",
	"series_year",
	"issue_number",
	"issue_name",
	"issue_date",
	"issue_cover_url",
	"issue_cover_thumb_hash",
];

const CACHE_MANIFEST_SOURCE_FIELDS = [
	...CACHE_ISSUE_SOURCE_FIELDS,
	"download_status",
	"reading_state",
];

function toCacheIssueReference(
	issue: SeriesIssueForCache,
): CacheIssueReference {
	return {
		issue_id: issue.issue_id,
		issue_number: issue.issue_number,
		issue_name: issue.issue_name,
	};
}

const CANONICAL_SERIES_PAGE_SIZE = 1000;

async function getOrderedSeriesIssuesForCache(
	seriesId: string,
): Promise<SeriesIssueForCache[]> {
	const ordered: SeriesIssueForCache[] = [];
	let searchAfter: estypes.SortResults | undefined;
	const snapshot = await elastic.openPointInTime({
		index: ISSUES_INDEX,
		keep_alive: "1m",
	});
	let snapshotId = snapshot.id;
	try {
		while (true) {
			const response = await elastic.search<SeriesIssueForCache>({
				pit: { id: snapshotId, keep_alive: "1m" },
				size: CANONICAL_SERIES_PAGE_SIZE,
				query: { term: { series_id: seriesId } },
				sort: [
					{ issue_number: "asc" },
					{ issue_date: "asc" },
					{ issue_id: "asc" },
				],
				_source: CACHE_MANIFEST_SOURCE_FIELDS,
				...(searchAfter ? { search_after: searchAfter } : {}),
			});
			snapshotId = response.pit_id ?? snapshotId;
			const hits = response.hits.hits;
			ordered.push(...hitSources(hits));
			if (hits.length < CANONICAL_SERIES_PAGE_SIZE) return ordered;
			const nextCursor = hits.at(-1)?.sort;
			const previousCursor = searchAfter;
			if (
				!nextCursor?.length ||
				(nextCursor.length === previousCursor?.length &&
					nextCursor.every((value, index) => value === previousCursor[index]))
			) {
				throw new Error("Canonical series pagination did not advance");
			}
			searchAfter = nextCursor;
		}
	} finally {
		await elastic.closePointInTime({ id: snapshotId }).catch((error) => {
			console.error("Failed to close canonical series snapshot:", error);
		});
	}
}

/**
 * Builds complete metadata for downloaded issues using Elasticsearch's series
 * order. Adjacent references include unavailable issues so offline navigation
 * can distinguish a real series gap from the end of a series.
 */
export async function getSeriesCacheManifest(seriesId: string): Promise<{
	downloadedIssues: DownloadableIssueBundleMetadata[];
	unreadDownloadedIssueIds: Set<string>;
}> {
	const ordered = await getOrderedSeriesIssuesForCache(seriesId);
	const downloadedIssues = ordered.flatMap((issue, index) => {
		if (issue.download_status !== "Downloaded") return [];
		return [
			{
				issue_id: issue.issue_id,
				series_id: issue.series_id,
				series_name: issue.series_name,
				series_year: issue.series_year,
				issue_number: issue.issue_number,
				issue_name: issue.issue_name,
				issue_date: issue.issue_date,
				issue_cover_url: issue.issue_cover_url,
				issue_cover_thumb_hash: issue.issue_cover_thumb_hash,
				previousIssue: ordered[index - 1]
					? toCacheIssueReference(ordered[index - 1])
					: null,
				nextIssue: ordered[index + 1]
					? toCacheIssueReference(ordered[index + 1])
					: null,
			},
		];
	});
	const unreadDownloadedIssueIds = new Set(
		ordered
			.filter(
				(issue) =>
					issue.download_status === "Downloaded" &&
					(issue.reading_state == null || issue.reading_state === "unread"),
			)
			.map((issue) => issue.issue_id),
	);

	return { downloadedIssues, unreadDownloadedIssueIds };
}

/**
 * Extracts present `_source` documents from Elasticsearch search hits.
 *
 * Search hits can omit `_source` when source fetching is disabled or filtered,
 * so this returns only usable typed documents while preserving hit order.
 */
function hitSources<T>(hits: HitWithSource<T>[]): T[] {
	return hits.flatMap((hit) => (hit._source ? [hit._source] : []));
}

/** Whole-series reading-state counts, independent of the requested page. */
export type SeriesReadingTotals = Record<
	Exclude<ReadingState, "unread">,
	number
>;

type SeriesReadingAggregations = {
	reading_states: {
		buckets: Record<keyof SeriesReadingTotals, { doc_count: number }>;
	};
};

/**
 * Fetches paginated issues for a series, sorted by issue number ascending.
 *
 * `readingTotals` is aggregated over every issue in the series, so it stays
 * the same whichever page of issue cards is requested.
 */
export async function getSeriesIssues(
	seriesId: string,
	page = 1,
	pageSize = 24,
): Promise<
	{
		series: SeriesSummary | null;
		readingTotals: SeriesReadingTotals;
	} & PaginatedResult<Issue>
> {
	const from = (Math.max(1, page) - 1) * pageSize;

	const response = await elastic.search<Issue, SeriesReadingAggregations>({
		index: ISSUES_INDEX,
		size: pageSize,
		from,
		query: { term: { series_id: seriesId } },
		sort: [{ issue_number: "asc" }],
		track_total_hits: true,
		aggs: {
			reading_states: {
				filters: {
					filters: {
						read: { term: { reading_state: "read" } },
						reading: { term: { reading_state: "reading" } },
					},
				},
			},
		},
	});
	const readingBuckets = response.aggregations?.reading_states.buckets;
	const readingTotals: SeriesReadingTotals = {
		read: readingBuckets?.read.doc_count ?? 0,
		reading: readingBuckets?.reading.doc_count ?? 0,
	};

	const issues = hitSources(response.hits.hits);
	const total =
		typeof response.hits.total === "number"
			? response.hits.total
			: (response.hits.total?.value ?? 0);
	const totalPages = Math.ceil(total / pageSize);
	const safePage = Math.max(1, Math.min(page, totalPages || 1));

	const first = issues[0];
	const series: SeriesSummary | null = first
		? {
				series_id: first.series_id,
				series_name: first.series_name ?? "",
				series_year: first.series_year ?? "",
				series_cover_url: first.series_cover_url,
				series_publisher: first.series_publisher,
				series_total_issues: first.series_total_issues,
			}
		: null;

	return {
		series,
		readingTotals,
		items: issues,
		total,
		page: safePage,
		pageSize,
		totalPages,
	};
}

/**
 * Fetches all Mylar-downloaded issues in a series for browser cache status.
 *
 * @param seriesId - Series id whose downloaded issues should be listed.
 * @returns Downloaded issues with only the fields needed for cache metadata.
 */
export async function getDownloadedSeriesIssues(
	seriesId: string,
): Promise<DownloadableIssueForCache[]> {
	const response = await elastic.search<DownloadableIssueForCache>({
		index: ISSUES_INDEX,
		size: 1000,
		query: {
			bool: {
				filter: [
					{ term: { series_id: seriesId } },
					{ term: { download_status: "Downloaded" } },
				],
			},
		},
		sort: [{ issue_number: "asc" }],
		_source: CACHE_ISSUE_SOURCE_FIELDS,
	});

	return hitSources(response.hits.hits);
}

/**
 * Fetches unread Mylar-downloaded issues in a series for bulk cache downloads.
 *
 * Missing reading state is treated as unread so newly imported issues are
 * eligible for the bulk cache action.
 *
 * @param seriesId - Series id whose unread downloaded issues should be listed.
 * @returns Unread downloaded issues with only the fields needed for cache metadata.
 */
export async function getUnreadDownloadedSeriesIssues(
	seriesId: string,
): Promise<DownloadableIssueForCache[]> {
	const response = await elastic.search<DownloadableIssueForCache>({
		index: ISSUES_INDEX,
		size: 1000,
		query: {
			bool: {
				filter: [
					{ term: { series_id: seriesId } },
					{ term: { download_status: "Downloaded" } },
					{
						bool: {
							should: [
								{ term: { reading_state: "unread" } },
								{
									bool: { must_not: [{ exists: { field: "reading_state" } }] },
								},
							],
							minimum_should_match: 1,
						},
					},
				],
			},
		},
		sort: [{ issue_number: "asc" }],
		_source: CACHE_ISSUE_SOURCE_FIELDS,
	});

	return hitSources(response.hits.hits);
}

/**
 * The 12 most recently added issues, sorted by added_to_library_at desc.
 */
export async function getNewlyAddedIssues(): Promise<Issue[]> {
	const response = await elastic.search<Issue>({
		index: ISSUES_INDEX,
		size: 12,
		sort: [{ added_to_library_at: "desc" }],
	});

	return hitSources(response.hits.hits);
}

/**
 * Fetches a single issue by its ID.
 */
export async function getIssue(issueId: string): Promise<Issue | null> {
	try {
		const response = await elastic.get<Issue>({
			index: ISSUES_INDEX,
			id: issueId,
		});
		return response._source ?? null;
	} catch (error) {
		const meta = (error as { meta?: { statusCode?: number; body?: unknown } })
			?.meta;
		const body = meta?.body;
		if (
			meta?.statusCode === 404 &&
			typeof body === "object" &&
			body !== null &&
			"found" in body &&
			body.found === false
		) {
			return null;
		}
		throw error;
	}
}

/**
 * Returns the true neighbours around an issue in Elasticsearch's canonical
 * series order, regardless of whether either neighbour is downloaded.
 */
export async function getAdjacentSeriesIssueReferences(
	currentIssue: Pick<Issue, "issue_id" | "series_id">,
): Promise<{
	previousIssue: CacheIssueReference | null;
	nextIssue: CacheIssueReference | null;
}> {
	const ordered = await getOrderedSeriesIssuesForCache(currentIssue.series_id);
	const currentIndex = ordered.findIndex(
		(issue) => issue.issue_id === currentIssue.issue_id,
	);
	if (currentIndex < 0) return { previousIssue: null, nextIssue: null };
	return {
		previousIssue: ordered[currentIndex - 1]
			? toCacheIssueReference(ordered[currentIndex - 1])
			: null,
		nextIssue: ordered[currentIndex + 1]
			? toCacheIssueReference(ordered[currentIndex + 1])
			: null,
	};
}

/**
 * Fetches the next downloaded issue in the same series by issue number.
 */
export async function getNextDownloadedIssue(
	currentIssue: Issue,
): Promise<Issue | null> {
	const response = await elastic.search<Issue>({
		index: ISSUES_INDEX,
		size: 1,
		query: {
			bool: {
				filter: [
					{ term: { series_id: currentIssue.series_id } },
					{ term: { download_status: "Downloaded" } },
					{ range: { issue_number: { gt: currentIssue.issue_number } } },
				],
			},
		},
		sort: [{ issue_number: "asc" }, { issue_date: "asc" }],
	});

	return response.hits.hits[0]?._source ?? null;
}

/**
 * The most recently opened issue the user is currently reading.
 * Used for the homepage hero.
 */
export async function getNowReading(): Promise<Issue | null> {
	const response = await elastic.search<Issue>({
		index: ISSUES_INDEX,
		size: 1,
		query: { term: { reading_state: "reading" } },
		sort: [{ last_opened_at: "desc" }],
	});

	return response.hits.hits[0]?._source ?? null;
}

/**
 * Issues the user is currently reading, sorted by most recently opened.
 * Used for the "Continue Reading" strip on the homepage.
 */
export async function getContinueReading(limit = 5): Promise<Issue[]> {
	const response = await elastic.search<Issue>({
		index: ISSUES_INDEX,
		size: limit,
		query: { term: { reading_state: "reading" } },
		sort: [{ last_opened_at: "desc" }],
	});

	return hitSources(response.hits.hits);
}

/**
 * Recently added series, collapsed so each series appears once.
 * Sorted by the most recent `added_to_library_at` across all issues in the series.
 */
export async function getRecentlyAdded(limit = 6): Promise<SeriesSummary[]> {
	const response = await elastic.search<SeriesHitSource>({
		index: ISSUES_INDEX,
		size: limit,
		collapse: {
			field: "series_id",
			inner_hits: {
				name: "latest_cover",
				size: 1,
				sort: [{ issue_date: "desc" }],
				_source: ["issue_cover_url", "issue_cover_thumb_hash"],
			},
		},
		sort: [{ added_to_library_at: "desc" }],
		_source: [
			"series_id",
			"series_name",
			"series_year",
			"series_publisher",
			"series_total_issues",
		],
	});

	return response.hits.hits.flatMap((hit) => {
		const src = hit._source;
		if (!src) return [];
		const cover = hit.inner_hits?.latest_cover?.hits?.hits?.[0]?._source as
			| CoverHitSource
			| undefined;
		return [
			{
				series_id: src.series_id,
				series_name: src.series_name ?? "",
				series_year: src.series_year ?? "",
				series_cover_url: cover?.issue_cover_url,
				series_cover_thumb_hash: cover?.issue_cover_thumb_hash,
				series_publisher: src.series_publisher,
				series_total_issues: src.series_total_issues,
			},
		];
	});
}

/**
 * Returns distinct publishers and years for filter UI.
 */
export async function getSeriesFilterOptions(): Promise<SeriesFilterOptions> {
	const response = await elastic.search({
		index: ISSUES_INDEX,
		size: 0,
		aggs: {
			publishers: {
				terms: { field: "series_publisher", size: 200, order: { _key: "asc" } },
			},
			years: {
				terms: { field: "series_year", size: 200, order: { _key: "desc" } },
			},
		},
	});

	const aggs = response.aggregations as Record<
		string,
		{ buckets: { key: string }[] }
	>;
	return {
		publishers: aggs.publishers.buckets.map((b) => b.key).filter(Boolean),
		years: aggs.years.buckets.map((b) => b.key).filter(Boolean),
	};
}

/**
 * Fetches paginated series using field collapsing.
 *
 * Uses `collapse` on `series_id` so Elasticsearch handles deduplication,
 * sorting, and pagination in a single request — no in-memory processing.
 *
 * A `cardinality` aggregation provides the total unique series count
 * for pagination controls.
 */
export async function getAllSeries(
	page = 1,
	pageSize = 18,
	sort: SeriesSort = "title-asc",
	filters: SeriesFilters = {},
): Promise<PaginatedResult<SeriesSummary>> {
	const from = (Math.max(1, page) - 1) * pageSize;

	const filterClauses: object[] = [];
	if (filters.publisher)
		filterClauses.push({ term: { series_publisher: filters.publisher } });
	if (filters.year) filterClauses.push({ term: { series_year: filters.year } });
	if (filters.readingState)
		filterClauses.push({ term: { reading_state: filters.readingState } });

	const response = await elastic.search<SeriesHitSource>({
		index: ISSUES_INDEX,
		size: pageSize,
		from,
		...(filterClauses.length > 0 && {
			query: { bool: { filter: filterClauses } },
		}),
		collapse: {
			field: "series_id",
			inner_hits: {
				name: "first_issue",
				size: 1,
				sort: [{ issue_date: "asc" }],
				_source: ["issue_cover_url", "issue_cover_thumb_hash"],
			},
		},
		sort: SORT_CLAUSES[sort],
		_source: [
			"series_id",
			"series_name",
			"series_year",
			"series_publisher",
			"series_total_issues",
		],
		aggs: {
			total_series: {
				cardinality: { field: "series_id" },
			},
		},
	});

	const aggs = response.aggregations as SeriesAggregations | undefined;
	const total = aggs?.total_series.value ?? 0;
	const totalPages = Math.ceil(total / pageSize);
	const safePage = Math.max(1, Math.min(page, totalPages || 1));

	const items: SeriesSummary[] = response.hits.hits.flatMap((hit) => {
		const src = hit._source;
		if (!src) return [];
		const innerHit = hit.inner_hits?.first_issue?.hits?.hits?.[0]?._source as
			| CoverHitSource
			| undefined;
		return [
			{
				series_id: src.series_id,
				series_name: src.series_name ?? "",
				series_year: src.series_year ?? "",
				series_cover_url: innerHit?.issue_cover_url,
				series_cover_thumb_hash: innerHit?.issue_cover_thumb_hash,
				series_publisher: src.series_publisher,
				series_total_issues: src.series_total_issues,
			},
		];
	});

	return { items, total, page: safePage, pageSize, totalPages };
}

/**
 * Full-text search across series in the library.
 * Supports the same sort and filter options as getAllSeries.
 * Uses a cardinality aggregation on series_id for accurate paginated totals.
 */
export async function searchLibrarySeries(
	q: string,
	page = 1,
	pageSize = 24,
	sort?: SeriesSort,
	filters: SeriesFilters = {},
): Promise<PaginatedResult<SeriesSummary>> {
	const from = (Math.max(1, page) - 1) * pageSize;

	const filterClauses: object[] = [];
	if (filters.publisher)
		filterClauses.push({ term: { series_publisher: filters.publisher } });
	if (filters.year) filterClauses.push({ term: { series_year: filters.year } });
	if (filters.readingState)
		filterClauses.push({ term: { reading_state: filters.readingState } });

	const response = await elastic.search<SeriesHitSource>({
		index: ISSUES_INDEX,
		size: pageSize,
		from,
		query: {
			bool: {
				// must keeps the search required when filter clauses are present.
				// A plain should+filter would set minimum_should_match to 0,
				// returning all documents matching the filter regardless of the query.
				must: [
					{
						bool: {
							should: [
								{
									multi_match: {
										query: q,
										fields: ["series_name^3", "series_publisher"],
										type: "best_fields",
										fuzziness: "AUTO",
									},
								},
								{
									prefix: {
										"series_name.keyword": { value: q, boost: 2 },
									},
								},
							],
						},
					},
				],
				...(filterClauses.length > 0 && { filter: filterClauses }),
			},
		},
		...(sort && { sort: SORT_CLAUSES[sort] }),
		// collapse deduplicates hits by series, inner_hits fetches the cover.
		// cardinality aggregation gives the true total unique-series count for pagination.
		collapse: {
			field: "series_id",
			inner_hits: {
				name: "first_issue",
				size: 1,
				sort: [{ issue_date: "asc" }],
				_source: ["issue_cover_url", "issue_cover_thumb_hash"],
			},
		},
		_source: ["series_id", "series_name", "series_year", "series_publisher"],
		aggs: {
			total_series: { cardinality: { field: "series_id" } },
		},
	});

	const aggs = response.aggregations as SeriesAggregations | undefined;
	const total = aggs?.total_series.value ?? 0;
	const totalPages = Math.ceil(total / pageSize);
	const safePage = Math.max(1, Math.min(page, totalPages || 1));

	const items: SeriesSummary[] = response.hits.hits.flatMap((hit) => {
		const src = hit._source;
		if (!src) return [];
		const innerHit = hit.inner_hits?.first_issue?.hits?.hits?.[0]?._source as
			| CoverHitSource
			| undefined;
		return [
			{
				series_id: src.series_id,
				series_name: src.series_name ?? "",
				series_year: src.series_year ?? "",
				series_cover_url: innerHit?.issue_cover_url,
				series_cover_thumb_hash: innerHit?.issue_cover_thumb_hash,
				series_publisher: src.series_publisher,
			},
		];
	});

	return { items, total, page: safePage, pageSize, totalPages };
}

export type UpdateReadingProgressInput = {
	currentPage: number;
	totalPages: number;
	updatedAt: string;
};

export type UpdateReadingProgressResult = {
	applied: boolean;
	/** The timestamp stored when applied. */
	updatedAt: string;
};

/**
 * Updates reading progress for an issue, last write wins by client timestamp.
 * Handles state transitions and ignores stale or duplicate client updates.
 * The archive's page count is stored alongside accepted progress (sync never
 * populates it), so a stale update can't overwrite it either.
 * Timestamps are capped at the server clock so a device whose clock runs fast
 * can't make its progress unbeatable.
 */
export async function updateReadingProgress(
	issueId: string,
	input: UpdateReadingProgressInput,
	now = new Date(),
): Promise<UpdateReadingProgressResult> {
	const updatedAt =
		Date.parse(input.updatedAt) > now.getTime()
			? now.toISOString()
			: input.updatedAt;
	const response = await elastic.update({
		index: ISSUES_INDEX,
		id: issueId,
		script: {
			source: `
        if (ctx._source.progress_updated_at != null && params.updated_at.compareTo(ctx._source.progress_updated_at) <= 0) {
          ctx.op = 'noop';
          return;
        }
        ctx._source.current_page = params.current_page;
        if (params.total_pages > 0) {
          ctx._source.issue_page_count = params.total_pages;
        }
		ctx._source.progress_updated_at = params.updated_at;
        ctx._source.last_opened_at = params.updated_at;
        if (params.total_pages > 0 && params.current_page >= params.total_pages) {
          ctx._source.reading_state = 'read';
		  ctx._source.completed_at = params.updated_at;
        } else if (params.current_page > 0) {
          ctx._source.reading_state = 'reading';
          ctx._source.completed_at = null;
        }
        if (ctx._source.started_reading_at == null && params.current_page > 0) {
		  ctx._source.started_reading_at = params.updated_at;
        }
      `,
			params: {
				current_page: input.currentPage,
				total_pages: input.totalPages,
				updated_at: updatedAt,
			},
		},
	});

	return { applied: response.result !== "noop", updatedAt };
}
