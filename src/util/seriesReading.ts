/**
 * Whole-number share of read issues in a series; 0 for an empty series.
 *
 * Pass whole-series counts (not the visible page of issues) so the numerator
 * and denominator cover the same issues.
 */
export function readPercent(read: number, total: number): number {
	return total > 0 ? Math.round((read / total) * 100) : 0;
}
