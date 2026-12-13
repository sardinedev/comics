import { env } from "@lib/env";
import type {
	ComicvineImage,
	ComicvineIssues,
	ComicvineResponse,
	ComicvineSingleIssueResponse,
	ComicvineVolume,
} from "./comicvine.types";

/**
 * Represents the weekly comics data.
 */
export type WeeklyComics = {
	totalResults: number;
	issues: ComicvineIssues[];
};

const COMICVINE_API_KEY = env("COMICVINE_API_KEY");
const COMICVINE_URL = "https://comicvine.gamespot.com/api";

/** Longest a page or API route waits for one Comic Vine request. */
export const COMICVINE_TIMEOUT_MS = 8_000;

/** Why a Comic Vine request produced no usable data. */
export type ComicvineFailure =
	| "timeout"
	| "rate-limited"
	| "not-found"
	| "unavailable";

/**
 * A Comic Vine request that failed, as opposed to one that matched nothing.
 * The message never includes the request URL, which carries the API key.
 */
export class ComicvineError extends Error {
	constructor(
		readonly kind: ComicvineFailure,
		message: string,
		options?: ErrorOptions,
	) {
		super(`[Comicvine API]: ${message}`, options);
		this.name = "ComicvineError";
	}
}

/** Reads the failure kind of any error thrown by a Comic Vine helper. */
export function comicvineFailure(error: unknown): ComicvineFailure {
	return error instanceof ComicvineError ? error.kind : "unavailable";
}

/** Comic Vine data, or why it is missing. A failure is never an empty result. */
export type ComicvineSettled<T> =
	| { data: T; error: null }
	| { data: null; error: ComicvineFailure };

/** Resolves a Comic Vine call so one failed page section never rejects the page. */
export function settleComicvine<T>(
	promise: Promise<T>,
): Promise<ComicvineSettled<T>> {
	return promise.then(
		(data) => ({ data, error: null }),
		(error) => ({ data: null, error: comicvineFailure(error) }),
	);
}

// Comic Vine's documented status codes: 101 object not found, 107 rate limit.
const STATUS_FAILURES: Record<number, ComicvineFailure> = {
	101: "not-found",
	107: "rate-limited",
};
// 420 is the HTTP status Comic Vine uses for its velocity limit.
const HTTP_FAILURES: Record<number, ComicvineFailure> = {
	404: "not-found",
	420: "rate-limited",
	429: "rate-limited",
};

/** The fetch and body read share one timeout signal. */
function networkFailure(endpoint: string, error: unknown, detail: string) {
	return (error as Error)?.name === "TimeoutError"
		? new ComicvineError(
				"timeout",
				`${endpoint} timed out after ${COMICVINE_TIMEOUT_MS}ms`,
			)
		: new ComicvineError("unavailable", `${endpoint} ${detail}`, {
				cause: error,
			});
}

async function request<T>(
	endpoint: string,
	params?: string,
	signal?: AbortSignal,
): Promise<ComicvineResponse<T>> {
	const timeout = AbortSignal.timeout(COMICVINE_TIMEOUT_MS);
	let response: Response;
	try {
		response = await fetch(
			`${COMICVINE_URL}/${endpoint}/?api_key=${COMICVINE_API_KEY}&format=json&${params}`,
			{
				headers: { "User-Agent": "marabyte.com" },
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			},
		);
	} catch (error) {
		throw networkFailure(endpoint, error, "could not be reached");
	}
	if (!response.ok) {
		throw new ComicvineError(
			HTTP_FAILURES[response.status] ?? "unavailable",
			`${endpoint} responded with HTTP status ${response.status}`,
		);
	}
	let data: ComicvineResponse<T>;
	try {
		data = await response.json();
	} catch (error) {
		throw networkFailure(endpoint, error, "returned an unreadable response");
	}
	if (data?.status_code !== 1) {
		throw new ComicvineError(
			STATUS_FAILURES[data?.status_code] ?? "unavailable",
			`${endpoint} returned status ${data?.status_code}: ${data?.error}`,
		);
	}
	return data;
}

/**
 * Fetches data from the Comicvine API. Each call makes one bounded request
 * and never retries, so a rate limit is not made worse.
 * @param endpoint - The API endpoint to fetch data from.
 * @param params - The query parameters for the API request.
 * @param signal - Aborts the request early, e.g. when the client goes away.
 * @returns The response data from the API.
 * @throws {ComicvineError} When the request times out, is rate limited, is
 * not found, or Comic Vine is otherwise unavailable.
 */
function comicvine<T>(
	endpoint: string,
	params?: string,
	signal?: AbortSignal,
): Promise<ComicvineResponse<T>> {
	return request<T>(endpoint, params, signal).catch((error) => {
		// A caller abort (e.g. a superseded search) is not an upstream outage.
		if (!signal?.aborted) console.error(String(error), error.cause ?? "");
		throw error;
	});
}

/**
 * Retrieves the weekly comics based on the specified start and end dates.
 * @param startOfWeek - The start date of the week in the format "YYYY-MM-DD".
 * @param endOfWeek - The end date of the week in the format "YYYY-MM-DD".
 * @returns The weekly comics data.
 * @throws {ComicvineError} When Comic Vine fails; an empty week resolves.
 */
export async function getWeeklyComics(
	startOfWeek: string,
	endOfWeek: string,
): Promise<WeeklyComics> {
	const data = await comicvine<ComicvineIssues[]>(
		"issues",
		`filter=store_date:${startOfWeek}|${endOfWeek}`,
	);
	return {
		totalResults: data.number_of_total_results ?? 0,
		issues: data.results ?? [],
	};
}

/**
 * Retrieves the details of a single comic issue based on the specified issue ID.
 * @param issueId - The ID of the comic issue.
 * @returns The details of the comic issue.
 * @throws {ComicvineError} With kind `not-found` for an unknown issue.
 */
export async function getComicIssueDetails(
	issueId: string | number,
): Promise<ComicvineSingleIssueResponse> {
	const data = await comicvine<ComicvineSingleIssueResponse>(
		`issue/4000-${issueId}`,
	);
	return data.results;
}

/**
 * Retrieves the details of a volume based on the specified issue ID.
 * @param volumeId - The ID of the volume issue.
 * @returns The details of the comic issue.
 * @throws {ComicvineError} With kind `not-found` for an unknown volume.
 */
export async function getVolumeDetails(
	volumeId: number | string,
): Promise<ComicvineVolume> {
	const data = await comicvine<ComicvineVolume>(`volume/4050-${volumeId}`);
	return data.results;
}

export type VolumeSearchResult = {
	id: number;
	name: string;
	start_year: string;
	image: Pick<ComicvineImage, "thumb_url" | "small_url">;
	publisher: { name: string } | null;
};

/**
 * Searches ComicVine volumes (series) by name.
 * Returns matched results and the total number of matches for pagination.
 *
 * Note: year filtering is applied client-side after fetching. Combining
 * `name` with other CV filter conditions changes `name` from substring to
 * exact match, which breaks search results.
 *
 * @throws {ComicvineError} When Comic Vine fails; zero matches resolve empty.
 */
export async function searchVolumes(
	query: string,
	limit = 5,
	offset = 0,
	signal?: AbortSignal,
): Promise<{ results: VolumeSearchResult[]; total: number }> {
	const data = await comicvine<VolumeSearchResult[]>(
		"volumes",
		`filter=name:${encodeURIComponent(query)}&field_list=id,name,start_year,image,publisher&limit=${limit}&offset=${offset}&sort=start_year:desc`,
		signal,
	);
	return {
		results: data.results ?? [],
		total: data.number_of_total_results ?? 0,
	};
}

/**
 * Retrieves the issues of a volume based on the specified volume ID.
 * @param volumeId - The ID of the volume.
 * @param offset - The offset for pagination (default is 0).
 * @param limit - Maximum number of issues to fetch.
 * @returns The comic issues for the specified volume; empty when it has none.
 * @throws {ComicvineError} When Comic Vine fails.
 */
export async function getIssuesFromVolume(
	volumeId: number | string,
	offset: number = 0,
	limit = 100,
): Promise<ComicvineIssues[]> {
	const data = await comicvine<ComicvineIssues[]>(
		"issues",
		`filter=volume:${volumeId}&sort=cover_date:asc&offset=${offset}&limit=${limit}`,
	);
	return data.results ?? [];
}
