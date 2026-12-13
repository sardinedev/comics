import { describe, expect, it } from "vitest";
import { continueReadingHref, isActiveRoute } from "./navigation";

describe("isActiveRoute", () => {
	it("matches the exact route and nested routes", () => {
		expect(isActiveRoute("/series", "/series")).toBe(true);
		expect(isActiveRoute("/series/123", "/series")).toBe(true);
	});

	it("does not match sibling routes sharing a prefix", () => {
		expect(isActiveRoute("/series-archive", "/series")).toBe(false);
		expect(isActiveRoute("/", "/series")).toBe(false);
	});
});

describe("continueReadingHref", () => {
	it("opens a downloaded issue straight in the reader", () => {
		expect(
			continueReadingHref({ issue_id: "42", download_status: "Downloaded" }),
		).toBe("/comic/42/read");
	});

	it("has no reader link for an issue that is not downloaded", () => {
		expect(
			continueReadingHref({ issue_id: "42", download_status: "Wanted" }),
		).toBeNull();
		expect(continueReadingHref({ issue_id: "42" })).toBeNull();
	});
});
