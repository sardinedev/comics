import type { ComicvineSingleIssueResponse } from "@data/comicvine/comicvine.types";
import { ensureCoverCached, generateThumbHash } from "../../util/covers";
import type { Issue, ReadingState } from "../comics.types";
import { getComicIssueDetails } from "../comicvine/comicvine";
import {
	elasticBulkUpsertDocuments,
	elasticGetDocumentsById,
} from "../elastic/elastic";
import { ISSUES_INDEX } from "../elastic/models/issue.model";
import {
	mylarGetAllSeries,
	mylarGetHistory,
	mylarGetSeries,
} from "../mylar/mylar";
import {
	ISSUE_STATUSES,
	type MylarHistoryItem,
	type MylarIssueDetails,
	type MylarRecord,
} from "../mylar/mylar.types";

/**
 * Configuration options for syncing Mylar library to Elasticsearch.
 *
 * The sync process is an ETL pipeline that:
 * 1. Fetches all series and issues from Mylar
 * 2. Optionally enriches with ComicVine metadata (better dates, descriptions)
 * 3. Optionally caches cover images locally
 * 4. Bulk upserts to Elasticsearch using partial updates to preserve user data
 */
export type MylarToElasticSyncOptions = {
	/** If true, calls ComicVine per-issue for richer metadata (slower; rate-limited). */
	enrichFromComicVine?: boolean;
	/** If true, downloads downloaded issues to extract and cache covers locally. */
	cacheCovers?: boolean;
	/** Limit number of series synced (useful for testing). */
	seriesLimit?: number;
	/** Max concurrent per-issue ComicVine enrichment calls. */
	comicVineConcurrency?: number;
	/** Refresh after bulk (useful in dev/tests). */
	refresh?: "true" | "false" | "wait_for";
};

/**
 * Statistics returned after a sync operation.
 */
export type SyncStats = {
	seriesSeen: number;
	seriesSynced: number;
	issuesUpserted: number;
	issuesEnriched: number;
	coversCached: number;
};

/**
 * Document shape for partial updates to Elasticsearch.
 *
 * Derived from the full Issue type by omitting all reading state fields.
 * This ensures sync updates don't overwrite user's reading progress. The
 * archive page count is also omitted: the reader reports it with progress.
 *
 * TypeScript will enforce that any changes to Issue are reflected here automatically.
 */
type IssueMetadata = Omit<
	Issue,
	| "reading_state"
	| "started_reading_at"
	| "last_opened_at"
	| "completed_at"
	| "current_page"
	| "issue_page_count"
	| "is_favorite"
	| "user_rating"
>;

// Missing source values must leave existing numbers and dates untouched.
type IssueElasticDoc = Omit<IssueMetadata, "issue_number" | "issue_date"> &
	Partial<Pick<IssueMetadata, "issue_number" | "issue_date">>;

/**
 * Complete document shape for inserts (upsert case).
 *
 * When an issue doesn't exist in Elasticsearch yet, we insert a full document
 * with default reading state values. This ensures new issues start as "unread".
 *
 * Note: This requires all reading state fields to be present (not optional),
 * so we pick them explicitly and make them required.
 */
type IssueElasticUpsert = IssueMetadata & {
	reading_state: ReadingState;
	current_page: number;
	is_favorite: boolean;
};

/**
 * Parse Mylar history timestamp to ISO 8601 format.
 *
 * Mylar stores dates as "YYYY-MM-DD HH:MM:SS" in local time.
 * We normalize to ISO UTC for consistent storage in Elasticsearch.
 *
 * @param dateAdded - Raw date string from Mylar history
 * @returns ISO 8601 UTC string, or null if parsing fails
 */
function parseMylarHistoryDateAdded(dateAdded: string): string | null {
	// Replace space with 'T' to make it ISO-compatible
	const normalized = dateAdded.replace(" ", "T");
	const date = new Date(normalized);
	if (Number.isNaN(date.getTime())) return null;
	return date.toISOString();
}

function optionalText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function validIssueDate(value: unknown): string | undefined {
	const date = optionalText(value);
	return date && date !== "0000-00-00" ? date : undefined;
}

/** Prefer the ComicVine store date, then Mylar's release and issue dates. */
function pickIssueDate(
	issue: MylarIssueDetails,
	comicVineStoreDate: string | undefined,
): Pick<Issue, "issue_date_source"> & { issue_date?: string } {
	const comicVineDate = validIssueDate(comicVineStoreDate);
	if (comicVineDate)
		return { issue_date: comicVineDate, issue_date_source: "comicvine" };
	const mylarDate =
		validIssueDate(issue.releaseDate) ?? validIssueDate(issue.issueDate);
	return mylarDate ? { issue_date: mylarDate, issue_date_source: "mylar" } : {};
}

type IndexedIssueState = Pick<
	Issue,
	"comicvine_enriched_at" | "issue_date_source" | "characters"
>;

/**
 * ComicVine enrichment already succeeded. Issues enriched before
 * `comicvine_enriched_at` existed are recognised by their stored
 * `characters` array, which is present even when it is empty.
 */
function isEnriched(indexed: IndexedIssueState | undefined): boolean {
	return (
		Boolean(indexed?.comicvine_enriched_at) || indexed?.characters !== undefined
	);
}

// Preserve fractional numbers and numeric prefixes such as "12A".
function toFloatIssueNumber(numberStr: string): number | undefined {
	const parsedValue = Number.parseFloat(numberStr);
	return Number.isFinite(parsedValue) ? parsedValue : undefined;
}

/**
 * Extract series metadata from Mylar comic data.
 *
 * This denormalizes series info into each issue document for fast querying
 * without joins (Elasticsearch doesn't support JOINs efficiently).
 */
function buildSeriesInfo(series: MylarRecord) {
	return {
		series_name: optionalText(series.name),
		series_year: optionalText(series.year),
		series_publisher: optionalText(series.publisher),
		series_total_issues:
			typeof series.totalIssues === "number" &&
			Number.isInteger(series.totalIssues)
				? series.totalIssues
				: undefined,
	} satisfies Partial<IssueElasticDoc>;
}

/**
 * Build Elasticsearch document and upsert payload for an issue.
 *
 * Returns both:
 * - `doc`: Partial update applied to existing documents (preserves reading state)
 * - `upsert`: Full document inserted if issue doesn't exist yet
 *
 * This pattern ensures:
 * - Syncs update metadata without overwriting user's reading progress
 * - New issues get sensible defaults (unread, page 0, not favorited)
 *
 * @param issue - Mylar issue data
 * @param series - Mylar series data
 * @param opts - Additional fields (cover URL, description, dates)
 */
function buildIssueBaseDoc(
	issue: MylarIssueDetails,
	series: MylarRecord,
	opts: {
		nowIso: string;
		coverUrl?: string;
		thumbHash?: string;
		issueDescription?: string;
		issueDate: ReturnType<typeof pickIssueDate>;
		addedToLibraryAt?: string;
		characters?: string[];
		comicVineEnrichedAt?: string;
	},
): { doc: IssueElasticDoc; upsert: IssueElasticUpsert } {
	const seriesInfo = buildSeriesInfo(series);

	// Build partial update (doesn't include reading state fields)
	const doc: IssueElasticDoc = {
		issue_id: issue.id,
		series_id: series.id,

		issue_number: toFloatIssueNumber(issue.number),
		issue_name: optionalText(issue.name),
		issue_description: opts.issueDescription,
		...opts.issueDate,
		issue_cover_url: opts.coverUrl,
		issue_cover_thumb_hash: opts.thumbHash,
		characters: opts.characters,
		comicvine_enriched_at: opts.comicVineEnrichedAt,
		...seriesInfo,
		download_status: ISSUE_STATUSES.find((status) => status === issue.status),
		added_to_library_at: opts.addedToLibraryAt,
		synced_at: opts.nowIso,
	};

	// Build complete document for insert case (includes reading state defaults)
	const upsert: IssueElasticUpsert = {
		...doc,
		issue_number: doc.issue_number ?? 0,
		issue_date: doc.issue_date ?? "1900-01-01",
		reading_state: "unread",
		current_page: 0,
		is_favorite: false,
	};

	return { doc, upsert };
}

function removeUndefinedFields<T extends object>(value: T): T {
	return Object.fromEntries(
		Object.entries(value).filter(([, fieldValue]) => fieldValue !== undefined),
	) as T;
}

/**
 * Build a map of issue IDs to their "added to library" timestamps.
 *
 * Walks Mylar history to find when each issue was first Downloaded/Post-Processed.
 * We prefer the earliest timestamp to get a stable "added_to_library_at" value.
 *
 * @param history - Mylar history entries
 * @returns Map of IssueID -> ISO timestamp
 */
function buildDownloadedAtMap(
	history: MylarHistoryItem[],
): Map<string, string> {
	const map = new Map<string, string>();

	for (const item of history) {
		const issueId = item.IssueID;
		if (!issueId) continue;

		// Only track "Downloaded" or "Post-Processed" status transitions
		if (item.Status !== "Downloaded" && item.Status !== "Post-Processed")
			continue;

		const iso = parseMylarHistoryDateAdded(item.DateAdded);
		if (!iso) continue;

		const existing = map.get(issueId);
		if (!existing) {
			map.set(issueId, iso);
			continue;
		}

		// Keep the earliest timestamp we saw this issue downloaded
		if (iso < existing) {
			map.set(issueId, iso);
		}
	}

	return map;
}

/**
 * Simple sleep utility to pause execution for a given number of milliseconds.
 * Used to throttle ComicVine API calls to avoid rate limits.
 *
 * @param ms - Milliseconds to sleep
 */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sync all comic issues from Mylar to Elasticsearch.
 *
 * ETL Pipeline:
 * 1. **Extract**: Fetch series, issues, and history from Mylar API
 * 2. **Transform**:
 *    - Map Mylar fields to Elasticsearch schema
 *    - Optionally enrich with ComicVine metadata (better dates, descriptions)
 *    - Optionally cache cover images locally
 *    - Derive "added_to_library_at" from Mylar history
 * 3. **Load**: Bulk upsert to Elasticsearch using partial updates
 *
 * Key behaviors:
 * - Uses `update` with `doc`/`upsert` to preserve user reading state
 * - Processes series sequentially to keep Mylar load predictable
 * - Enriches issues one at a time, throttled for the ComicVine rate limit
 * - Marks successful enrichment with `comicvine_enriched_at` and never
 *   fetches those issues again; a failed fetch leaves the issue eligible
 * - Keeps a ComicVine store date when a run does not fetch ComicVine
 * - Removes undefined values from updates to avoid null overwrites
 *
 * @param options - Sync configuration
 * @returns Statistics about the sync operation
 */
export async function syncMylarToElastic(
	options: MylarToElasticSyncOptions = {},
): Promise<SyncStats> {
	const nowIso = new Date().toISOString();

	// === EXTRACT: Fetch all data from Mylar ===
	const { data: allSeries } = await mylarGetAllSeries();
	const series = options.seriesLimit
		? allSeries.slice(0, options.seriesLimit)
		: allSeries;

	const { data: history } = await mylarGetHistory();
	const downloadedAtByIssueId = buildDownloadedAtMap(history);

	const stats: SyncStats = {
		seriesSeen: allSeries.length,
		seriesSynced: 0,
		issuesUpserted: 0,
		issuesEnriched: 0,
		coversCached: 0,
	};

	// === TRANSFORM & LOAD: Process each series sequentially ===
	// Sequential processing keeps Mylar load predictable (avoid overwhelming the API)
	for (const seriesEntry of series) {
		// Fetch detailed series info and all its issues
		const seriesDetailResp = await mylarGetSeries(seriesEntry.id);
		const seriesInfo = seriesDetailResp.data.comic[0];
		const issues = seriesDetailResp.data.issues;

		const indexedStates = await elasticGetDocumentsById<IndexedIssueState>(
			ISSUES_INDEX,
			issues.map((issue) => issue.id),
			["comicvine_enriched_at", "issue_date_source", "characters"],
		);

		const issueDocs: {
			id: string;
			doc: IssueElasticDoc;
			upsert: IssueElasticUpsert;
		}[] = [];

		try {
			for (const issue of issues) {
				let coverUrl = optionalText(issue.imageURL);
				let thumbHash: string | undefined;
				let cv: ComicvineSingleIssueResponse | undefined;
				const indexed = indexedStates.get(issue.id);

				// Optional: Enrich with ComicVine metadata (better dates, descriptions, characters).
				// Skips issues already enriched to stay within the 200 req/hour API limit.
				// Throttled to 1 request per 20s (~180/hour) to avoid velocity blocks.
				if (options.enrichFromComicVine && !isEnriched(indexed)) {
					cv = await getComicIssueDetails(issue.id);
					// Prefer ComicVine cover for remote, unless we cache local
					coverUrl = cv.image?.original_url ?? coverUrl;
					stats.issuesEnriched += 1;
					await sleep(20_000);
				}

				// Derive "added to library" timestamp from Mylar history
				const addedToLibraryAt =
					issue.status === "Downloaded"
						? downloadedAtByIssueId.get(issue.id)
						: undefined;

				// Optional: Cache cover image locally
				if (options.cacheCovers && issue.status === "Downloaded") {
					const cached = await ensureCoverCached(issue.id);
					if (cached) {
						coverUrl = cached;
						stats.coversCached += 1;
						thumbHash = (await generateThumbHash(issue.id)) ?? undefined;
					}
				}

				// Keep a stored ComicVine date unless this run fetched a new one.
				const keepStoredDate =
					!cv && indexed?.issue_date_source === "comicvine";

				const { doc, upsert } = buildIssueBaseDoc(issue, seriesInfo, {
					nowIso,
					coverUrl,
					thumbHash,
					issueDescription: cv?.description,
					issueDate: keepStoredDate ? {} : pickIssueDate(issue, cv?.store_date),
					addedToLibraryAt,
					characters: cv?.character_credits.map((c) => c.name),
					comicVineEnrichedAt: cv && nowIso,
				});

				issueDocs.push({
					id: issue.id,
					doc: removeUndefinedFields(doc),
					upsert,
				});
			}
		} catch (error) {
			// Keep the issues already built, including fetched ComicVine data,
			// before stopping. The issue that failed stays eligible next run.
			if (issueDocs.length > 0) {
				await elasticBulkUpsertDocuments(ISSUES_INDEX, issueDocs, {
					refresh: options.refresh,
				}).catch((flushError) => {
					console.error("Could not save issues before stopping", flushError);
				});
			}
			throw error;
		}

		// Bulk upsert all issues for this series
		await elasticBulkUpsertDocuments(ISSUES_INDEX, issueDocs, {
			refresh: options.refresh,
		});

		stats.seriesSynced += 1;
		stats.issuesUpserted += issueDocs.length;

		console.info(
			`Synced series ${seriesInfo.id} (${optionalText(seriesInfo.name) ?? "unknown"}) issues=${issueDocs.length}`,
		);
	}

	return stats;
}
