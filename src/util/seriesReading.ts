import type { SeriesReadingTotals } from "@data/elastic/queries";

export type SeriesReadingSummary = {
	readCount: number;
	readingCount: number;
	/** Whole-number share of read issues; 0 for an empty series. */
	readPct: number;
};

/**
 * Builds the series header's reading summary from whole-series totals.
 *
 * Both counts come from the series-wide aggregate rather than the visible page
 * of issues, so they share a denominator with `totalIssues`.
 */
export function getSeriesReadingSummary(
	totals: SeriesReadingTotals,
	totalIssues: number,
): SeriesReadingSummary {
	return {
		readCount: totals.read,
		readingCount: totals.reading,
		readPct:
			totalIssues > 0 ? Math.round((totals.read / totalIssues) * 100) : 0,
	};
}
