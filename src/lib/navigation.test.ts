import { describe, expect, it } from "vitest";
import { isActiveRoute } from "./navigation";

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
