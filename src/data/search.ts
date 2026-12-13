import {
	type ComicvineFailure,
	searchVolumes,
	settleComicvine,
	type VolumeSearchResult,
} from "@data/comicvine/comicvine";
import { querySeriesPage } from "@data/elastic/queries";
import {
	BROWSE_PAGE_SIZE,
	loadPage,
	type SeriesFilters,
	type SeriesSort,
} from "@lib/browsing";

/** One ComicVine page, or why it is missing. A failure is never zero matches. */
export type ComicvineSearchPage = {
	results: VolumeSearchResult[];
	total: number;
	error: ComicvineFailure | null;
};

async function searchComicvinePage(
	q: string,
	size: number,
	from: number,
): Promise<ComicvineSearchPage> {
	const { data, error } = await settleComicvine(searchVolumes(q, size, from));
	return { results: data?.results ?? [], total: data?.total ?? 0, error };
}

/**
 * Both sources share a page. Never repeat a shorter source's last page.
 * A ComicVine failure leaves library results and their page count intact.
 */
export function searchSeries(
	q: string,
	page: number,
	sort: SeriesSort | undefined,
	filters: SeriesFilters,
) {
	return loadPage(page, BROWSE_PAGE_SIZE, async (window) => {
		const [library, comicvine] = await Promise.all([
			querySeriesPage(window, sort, filters, q),
			// Additional ComicVine filters would change substring matching to exact.
			searchComicvinePage(q, window.size, window.from),
		]);
		return {
			library,
			comicvine,
			total: Math.max(library.total, comicvine.total),
		};
	});
}
