import {
	BROWSE_PAGE_SIZE,
	loadPage,
	type SeriesFilters,
	type SeriesSort,
} from "@lib/browsing";
import { searchVolumes } from "./comicvine/comicvine";
import { querySeriesPage } from "./elastic/queries";

/** Both sources share a page. Never repeat a shorter source's last page. */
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
			searchVolumes(q, window.size, window.from),
		]);
		return {
			library,
			comicvine,
			total: Math.max(library.total, comicvine.total),
		};
	});
}
