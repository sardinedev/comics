import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	ComicvineIssues,
	ComicvineResponse,
	ComicvineSingleIssueResponse,
	ComicvineVolume,
} from "./comicvine.types";

vi.mock("@lib/env", () => ({
	env: (key: string) =>
		key === "COMICVINE_API_KEY" ? "secret-comicvine-key" : undefined,
}));

const mockFetch = vi.fn();

vi.stubGlobal("fetch", mockFetch);

function mockComicvineResponse<T>(
	results: T,
	statusCode: number = 1,
	totalResults?: number,
): ComicvineResponse<T> {
	return {
		error: "OK",
		limit: 100,
		offset: 0,
		number_of_page_results: Array.isArray(results) ? results.length : 1,
		number_of_total_results:
			totalResults ?? (Array.isArray(results) ? results.length : 1),
		status_code: statusCode,
		results,
	};
}

function mockFetchResponse<T = unknown>(data: T, status: number = 200) {
	return Promise.resolve({
		ok: status >= 200 && status < 300,
		status,
		json: () => Promise.resolve(data),
	} as Response);
}

afterEach(() => {
	vi.resetAllMocks();
});

describe("getWeeklyComics", () => {
	it("fetches weekly comics with correct date range filter", async () => {
		const mockIssues: ComicvineIssues[] = [
			{
				id: 1,
				issue_number: "1",
				name: "Issue 1",
				volume: { id: 100, name: "Test Series" },
			} as ComicvineIssues,
			{
				id: 2,
				issue_number: "2",
				name: "Issue 2",
				volume: { id: 100, name: "Test Series" },
			} as ComicvineIssues,
		];

		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse(mockIssues, 1, 2)),
		);

		const { getWeeklyComics } = await import("./comicvine");
		const result = await getWeeklyComics("2026-01-01", "2026-01-07");

		expect(result.totalResults).toBe(2);
		expect(result.issues).toHaveLength(2);
		expect(result.issues[0].id).toBe(1);
		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("filter=store_date:2026-01-01|2026-01-07"),
			expect.objectContaining({
				headers: { "User-Agent": "marabyte.com" },
			}),
		);
	});

	it("includes User-Agent header", async () => {
		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse([] as ComicvineIssues[])),
		);

		const { getWeeklyComics } = await import("./comicvine");
		await getWeeklyComics("2026-01-01", "2026-01-07");

		expect(mockFetch).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				headers: { "User-Agent": "marabyte.com" },
			}),
		);
	});

	it("throws an explicit error when API returns non-OK status code", async () => {
		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(
				{
					...mockComicvineResponse([] as ComicvineIssues[], 100),
					error: "Invalid API Key",
				},
				200,
			),
		);

		const { getWeeklyComics } = await import("./comicvine");
		await expect(
			getWeeklyComics("2026-01-01", "2026-01-07"),
		).rejects.toMatchObject({
			name: "ComicvineError",
			kind: "unavailable",
			message: expect.stringContaining("Invalid API Key"),
		});
	});

	it("resolves an empty week as zero issues, not a failure", async () => {
		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse([] as ComicvineIssues[], 1, 0)),
		);

		const { getWeeklyComics } = await import("./comicvine");
		await expect(getWeeklyComics("2026-01-01", "2026-01-07")).resolves.toEqual({
			totalResults: 0,
			issues: [],
		});
	});

	it("throws error when fetch fails with HTTP error", async () => {
		mockFetch.mockResolvedValueOnce(mockFetchResponse({}, 500));

		const { getWeeklyComics } = await import("./comicvine");
		await expect(getWeeklyComics("2026-01-01", "2026-01-07")).rejects.toThrow(
			"responded with HTTP status 500",
		);
	});
});

describe("getComicIssueDetails", () => {
	it("fetches single issue details by ID", async () => {
		const mockIssue: ComicvineSingleIssueResponse = {
			id: 12345,
			issue_number: "42",
			name: "The Answer",
			cover_date: "2026-01-15",
			store_date: "2026-01-10",
			volume: { id: 100, name: "Test Series" },
		} as ComicvineSingleIssueResponse;

		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse(mockIssue)),
		);

		const { getComicIssueDetails } = await import("./comicvine");
		const result = await getComicIssueDetails(12345);

		expect(result.id).toBe(12345);
		expect(result.issue_number).toBe("42");
		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("issue/4000-12345"),
			expect.any(Object),
		);
	});

	it("accepts string IDs", async () => {
		const mockIssue: ComicvineSingleIssueResponse = {
			id: 99999,
			issue_number: "1",
		} as ComicvineSingleIssueResponse;

		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse(mockIssue)),
		);

		const { getComicIssueDetails } = await import("./comicvine");
		await getComicIssueDetails("99999");

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("issue/4000-99999"),
			expect.any(Object),
		);
	});

	it("reports an unknown issue as not found", async () => {
		mockFetch.mockResolvedValueOnce(mockFetchResponse({}, 404));

		const { getComicIssueDetails } = await import("./comicvine");
		await expect(getComicIssueDetails(12345)).rejects.toMatchObject({
			kind: "not-found",
		});
	});
});

describe("getVolumeDetails", () => {
	it("fetches volume details by ID", async () => {
		const mockVolume: ComicvineVolume = {
			id: 5000,
			name: "Daredevil: The Man Without Fear",
			start_year: "1993",
			count_of_issues: 5,
			publisher: { id: 31, name: "Marvel" },
		} as ComicvineVolume;

		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse(mockVolume)),
		);

		const { getVolumeDetails } = await import("./comicvine");
		const result = await getVolumeDetails(5000);

		expect(result.id).toBe(5000);
		expect(result.name).toBe("Daredevil: The Man Without Fear");
		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("volume/4050-5000"),
			expect.any(Object),
		);
	});

	it("accepts string IDs", async () => {
		const mockVolume: ComicvineVolume = {
			id: 999,
			name: "Test",
		} as ComicvineVolume;

		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse(mockVolume)),
		);

		const { getVolumeDetails } = await import("./comicvine");
		await getVolumeDetails("999");

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("volume/4050-999"),
			expect.any(Object),
		);
	});

	it("reports an unknown volume as not found", async () => {
		mockFetch.mockResolvedValueOnce(
			mockFetchResponse({
				...mockComicvineResponse([], 101),
				error: "Object Not Found",
			}),
		);

		const { getVolumeDetails } = await import("./comicvine");
		await expect(getVolumeDetails(5000)).rejects.toMatchObject({
			kind: "not-found",
		});
	});
});

describe("getIssuesFromVolume", () => {
	it("fetches issues for a volume with default offset", async () => {
		const mockIssues: ComicvineIssues[] = [
			{ id: 1, issue_number: "1", name: "First" } as ComicvineIssues,
			{ id: 2, issue_number: "2", name: "Second" } as ComicvineIssues,
		];

		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse(mockIssues)),
		);

		const { getIssuesFromVolume } = await import("./comicvine");
		const result = await getIssuesFromVolume(100);

		expect(result).toHaveLength(2);
		expect(result?.[0].id).toBe(1);
		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringMatching(/filter=volume:100.*sort=cover_date:asc.*offset=0/),
			expect.any(Object),
		);
	});

	it("uses custom offset for pagination", async () => {
		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse([] as ComicvineIssues[])),
		);

		const { getIssuesFromVolume } = await import("./comicvine");
		await getIssuesFromVolume(100, 9984, 16);

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("offset=9984&limit=16"),
			expect.any(Object),
		);
	});

	it("accepts string volume IDs", async () => {
		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse([] as ComicvineIssues[])),
		);

		const { getIssuesFromVolume } = await import("./comicvine");
		await getIssuesFromVolume("999");

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("filter=volume:999"),
			expect.any(Object),
		);
	});

	it("throws instead of returning no issues when fetch fails", async () => {
		mockFetch.mockResolvedValueOnce(mockFetchResponse({}, 500));

		const { getIssuesFromVolume } = await import("./comicvine");
		await expect(getIssuesFromVolume(100)).rejects.toMatchObject({
			kind: "unavailable",
		});
	});

	it("resolves a volume without issues as an empty list", async () => {
		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse([] as ComicvineIssues[])),
		);

		const { getIssuesFromVolume } = await import("./comicvine");
		await expect(getIssuesFromVolume(100)).resolves.toEqual([]);
	});

	it("sorts issues by cover_date ascending", async () => {
		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse([] as ComicvineIssues[])),
		);

		const { getIssuesFromVolume } = await import("./comicvine");
		await getIssuesFromVolume(100);

		expect(mockFetch).toHaveBeenCalledWith(
			expect.stringContaining("sort=cover_date:asc"),
			expect.any(Object),
		);
	});
});

describe("searchVolumes", () => {
	it("resolves zero matches as an empty page", async () => {
		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse([], 1, 0)),
		);

		const { searchVolumes } = await import("./comicvine");
		await expect(searchVolumes("zzzz")).resolves.toEqual({
			results: [],
			total: 0,
		});
	});

	it("throws on upstream failure instead of reporting zero matches", async () => {
		mockFetch.mockResolvedValueOnce(mockFetchResponse({}, 502));

		const { searchVolumes } = await import("./comicvine");
		await expect(searchVolumes("Saga")).rejects.toMatchObject({
			kind: "unavailable",
		});
	});
});

describe("Comic Vine request failures", () => {
	it("bounds every request with a timeout signal", async () => {
		mockFetch.mockResolvedValueOnce(
			mockFetchResponse(mockComicvineResponse([])),
		);

		const { searchVolumes } = await import("./comicvine");
		await searchVolumes("Saga");

		const [, init] = mockFetch.mock.calls[0];
		expect(init.signal).toBeInstanceOf(AbortSignal);
	});

	it("reports a timeout once, without retrying", async () => {
		mockFetch.mockRejectedValueOnce(
			new DOMException("The operation timed out.", "TimeoutError"),
		);

		const { COMICVINE_TIMEOUT_MS, searchVolumes } = await import("./comicvine");
		await expect(searchVolumes("Saga")).rejects.toMatchObject({
			kind: "timeout",
			message: expect.stringContaining(`${COMICVINE_TIMEOUT_MS}ms`),
		});
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	it("reports a timeout while reading the body", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: true,
			status: 200,
			json: () =>
				Promise.reject(
					new DOMException("The operation timed out.", "TimeoutError"),
				),
		} as Response);

		const { searchVolumes } = await import("./comicvine");
		await expect(searchVolumes("Saga")).rejects.toMatchObject({
			kind: "timeout",
		});
	});

	it.each([
		["HTTP 420", mockFetchResponse({}, 420)],
		["HTTP 429", mockFetchResponse({}, 429)],
		[
			"status 107",
			mockFetchResponse({
				...mockComicvineResponse([], 107),
				error: "Rate limit exceeded",
			}),
		],
	])("reports a rate limit from %s without retrying", async (_, response) => {
		mockFetch.mockReturnValueOnce(response);

		const { searchVolumes } = await import("./comicvine");
		await expect(searchVolumes("Saga")).rejects.toMatchObject({
			kind: "rate-limited",
		});
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	it("reports network errors and unreadable bodies as unavailable", async () => {
		const { searchVolumes } = await import("./comicvine");

		mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
		await expect(searchVolumes("Saga")).rejects.toMatchObject({
			kind: "unavailable",
		});

		mockFetch.mockResolvedValueOnce({
			ok: true,
			status: 200,
			json: () => Promise.reject(new SyntaxError("Unexpected token <")),
		} as Response);
		await expect(searchVolumes("Saga")).rejects.toMatchObject({
			kind: "unavailable",
		});
	});

	it("never puts the API key in the error message", async () => {
		mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"));

		const { searchVolumes } = await import("./comicvine");
		const error = await searchVolumes("Saga").catch((caught) => caught);

		expect(mockFetch.mock.calls[0][0]).toContain("secret-comicvine-key");
		expect(String(error)).not.toContain("secret-comicvine-key");
	});

	it("does not log a caller abort as an outage", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const controller = new AbortController();
		controller.abort();
		mockFetch.mockRejectedValueOnce(
			new DOMException("This operation was aborted", "AbortError"),
		);

		const { searchVolumes } = await import("./comicvine");
		await expect(
			searchVolumes("Saga", 6, 0, controller.signal),
		).rejects.toBeDefined();

		expect(mockFetch.mock.calls[0][1].signal.aborted).toBe(true);
		expect(log).not.toHaveBeenCalled();
	});

	it("treats unknown errors as unavailable", async () => {
		const { comicvineFailure } = await import("./comicvine");
		expect(comicvineFailure(new Error("boom"))).toBe("unavailable");
	});
});
