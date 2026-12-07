import { describe, expect, test } from "vitest";
import { getSeriesReadingSummary } from "./seriesReading";

describe("getSeriesReadingSummary", () => {
	test("shows 30 of 50 read from whole-series totals", () => {
		expect(getSeriesReadingSummary({ read: 30, reading: 3 }, 50)).toEqual({
			readCount: 30,
			readingCount: 3,
			readPct: 60,
		});
	});

	test("handles an empty series without dividing by zero", () => {
		expect(getSeriesReadingSummary({ read: 0, reading: 0 }, 0)).toEqual({
			readCount: 0,
			readingCount: 0,
			readPct: 0,
		});
	});

	test("reports a fully read series as 100%", () => {
		expect(getSeriesReadingSummary({ read: 50, reading: 0 }, 50)).toEqual({
			readCount: 50,
			readingCount: 0,
			readPct: 100,
		});
	});
});
