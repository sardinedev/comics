export const BROWSE_PAGE_SIZE = 24;
const RESULT_WINDOW = 10_000;
export const SERIES_SORT_OPTIONS = [
	{ value: "date-desc", label: "Newest first", icon: "sort-desc" },
	{ value: "date-asc", label: "Oldest first", icon: "sort-asc" },
	{ value: "title-asc", label: "Title A–Z", icon: "sort-asc" },
	{ value: "title-desc", label: "Title Z–A", icon: "sort-desc" },
] as const;
export const READING_STATES = ["unread", "reading", "read"] as const;

export type SeriesSort = (typeof SERIES_SORT_OPTIONS)[number]["value"];
export type SeriesFilters = {
	publisher?: string;
	year?: string;
	readingState?: (typeof READING_STATES)[number];
};

function positiveInteger(input: string | number | null, fallback: number) {
	if (typeof input === "string" && !/^\d+$/.test(input)) return fallback;
	const number = Number(input);
	return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

export function pageCount(total: number, pageSize: number) {
	return Math.ceil(
		Math.min(RESULT_WINDOW, positiveInteger(total, 0)) / pageSize,
	);
}

/** Keep from + size within Elasticsearch's window, including a short final page. */
export function pageWindow(
	requested: string | number | null,
	size: string | number | null = BROWSE_PAGE_SIZE,
	total = RESULT_WINDOW,
) {
	const pageSize = Math.min(100, positiveInteger(size, BROWSE_PAGE_SIZE));
	const page = Math.min(
		positiveInteger(requested, 1),
		pageCount(total, pageSize) || 1,
	);
	const from = (page - 1) * pageSize;
	return {
		page,
		pageSize,
		from,
		size: Math.min(pageSize, RESULT_WINDOW - from),
	};
}

export type PageWindow = ReturnType<typeof pageWindow>;

/** A normal page needs only one query. Re-fetch once if it was past the end. */
export async function loadPage<T extends { total: number }>(
	requested: number,
	size: number,
	fetchPage: (window: PageWindow) => Promise<T>,
) {
	const window = pageWindow(requested, size);
	let result = await fetchPage(window);
	const actual = pageWindow(window.page, window.pageSize, result.total);
	if (actual.page !== window.page && result.total > 0) {
		result = await fetchPage(actual);
	}
	return {
		...result,
		page: actual.page,
		pageSize: actual.pageSize,
		totalPages: pageCount(result.total, actual.pageSize),
	};
}

export function browseParams(params: URLSearchParams) {
	const sort = params.get("sort");
	const state = params.get("state");
	const filters: SeriesFilters = {
		publisher: params.get("publisher")?.trim() || undefined,
		year: params.get("year")?.trim() || undefined,
		readingState: READING_STATES.find((value) => value === state),
	};
	return {
		page: pageWindow(params.get("page")).page,
		sort: SERIES_SORT_OPTIONS.find((option) => option.value === sort)?.value,
		filters,
	};
}

export function seriesApiParams(params: URLSearchParams) {
	const pageSize = positiveInteger(params.get("pageSize"), 20);
	return pageWindow(params.get("page"), pageSize);
}

/** Changes to filters or sort restart browsing without dropping unrelated keys. */
export function browseUrl(
	url: URL,
	key: string,
	value: string | null,
	pathname = url.pathname,
) {
	const params = new URLSearchParams(url.searchParams);
	if (value) params.set(key, value);
	else params.delete(key);
	if (key !== "page") params.set("page", "1");
	return `${pathname}?${params}`;
}

/** URL parameter for each browsing filter. */
export const FILTER_PARAMS = {
	readingState: "state",
	publisher: "publisher",
	year: "year",
} as const satisfies Record<keyof SeriesFilters, string>;

export function hasActiveFilters(filters: SeriesFilters): boolean {
	return Object.values(filters).some(Boolean);
}

/** Drops every filter and the page, keeping unrelated keys such as `q` and `sort`. */
export function clearFiltersUrl(url: URL): string {
	const params = new URLSearchParams(url.searchParams);
	for (const key of [...Object.values(FILTER_PARAMS), "page"]) {
		params.delete(key);
	}
	const query = params.toString();
	return query ? `${url.pathname}?${query}` : url.pathname;
}
