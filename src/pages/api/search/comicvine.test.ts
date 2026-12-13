import { ComicvineError, searchVolumes } from "@data/comicvine/comicvine";
import { SEARCH_RESULT_LIMIT } from "@data/search.constants";
import { afterEach, describe, expect, test, vi } from "vitest";
import { GET } from "./comicvine";

vi.mock("@data/comicvine/comicvine", async (importOriginal) => ({
	...(await importOriginal<typeof import("@data/comicvine/comicvine")>()),
	searchVolumes: vi.fn(),
}));

function get(q: string) {
	const url = new URL(`https://comics.example/api/search/comicvine?q=${q}`);
	return GET({ url, request: new Request(url) } as never) as Promise<Response>;
}

afterEach(() => {
	vi.resetAllMocks();
});

describe("GET /api/search/comicvine", () => {
	test("keeps the successful response shape", async () => {
		vi.mocked(searchVolumes).mockResolvedValue({
			total: 1,
			results: [
				{
					id: 200,
					name: "Saga",
					start_year: "2012",
					image: { thumb_url: "/thumb.jpg", small_url: "/small.jpg" },
					publisher: { name: "Image" },
				},
			],
		});

		const response = await get("Saga");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual([
			{
				id: 200,
				name: "Saga",
				start_year: "2012",
				publisher: "Image",
				cover_url: "/thumb.jpg",
			},
		]);
		expect(searchVolumes).toHaveBeenCalledWith(
			"Saga",
			SEARCH_RESULT_LIMIT,
			0,
			expect.any(AbortSignal),
		);
	});

	test("returns 200 with an empty array for zero matches", async () => {
		vi.mocked(searchVolumes).mockResolvedValue({ total: 0, results: [] });

		const response = await get("zzzz");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual([]);
	});

	test("skips Comic Vine for short queries", async () => {
		const response = await get("a");

		expect(await response.json()).toEqual([]);
		expect(searchVolumes).not.toHaveBeenCalled();
	});

	test.each([
		["timeout", 504],
		["rate-limited", 503],
		["unavailable", 502],
	] as const)("maps a %s failure to HTTP %i", async (kind, status) => {
		vi.mocked(searchVolumes).mockRejectedValue(
			new ComicvineError(kind, "volumes failed"),
		);

		const response = await get("Saga");

		expect(response.status).toBe(status);
		expect(response.headers.get("Content-Type")).toBe("application/json");
		expect(await response.json()).toEqual({
			error: "ComicVine search is unavailable",
			reason: kind,
		});
	});
});
