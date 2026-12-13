import { searchLibrarySeries } from "@data/elastic/queries";
import { afterEach, describe, expect, test, vi } from "vitest";
import { GET } from "./index";

vi.mock("@data/elastic/queries", () => ({ searchLibrarySeries: vi.fn() }));

function get(q: string) {
	const url = new URL(`https://comics.example/api/search?q=${q}`);
	return GET({ url } as never) as Promise<Response>;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.resetAllMocks();
});

describe("GET /api/search", () => {
	test("keeps the successful response shape", async () => {
		const items = [{ series_id: "1", series_name: "Saga" }];
		vi.mocked(searchLibrarySeries).mockResolvedValue({ items } as never);

		const response = await get("Saga");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(items);
	});

	test("returns 503 instead of an empty list when the library fails", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.mocked(searchLibrarySeries).mockRejectedValue(new Error("ES down"));

		const response = await get("Saga");

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			error: "Library search is unavailable",
		});
	});
});
