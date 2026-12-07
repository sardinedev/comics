import { expect, test } from "vitest";
import { readPercent } from "./seriesReading";

test.each([
	["partly read", 30, 50, 60],
	["empty", 0, 0, 0],
	["fully read", 50, 50, 100],
])("readPercent for a %s series", (_, read, total, expected) => {
	expect(readPercent(read, total)).toBe(expected);
});
