import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	mylarDownloadIssue,
	mylarGetAllSeries,
	mylarGetHistory,
	mylarGetSeries,
	mylarGetSeriesArt,
	mylarGetUpcoming,
} from "./mylar";

vi.mock("@lib/env", () => ({
	env: (key: string) =>
		({
			MYLAR_API_KEY: "fake-key&value",
			MYLAR_URL: "https://mylar.example/service/",
		})[key],
}));

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("Mylar JSON requests", () => {
	test.each([401, 503])(
		"rejects HTTP %s before consuming a JSON body",
		async (status) => {
			const response = Response.json({ success: true, data: [] }, { status });
			const readBody = vi.spyOn(response, "json");
			fetchMock.mockResolvedValue(response);

			await expect(mylarGetAllSeries()).rejects.toThrow(
				`Mylar getIndex: HTTP ${status}`,
			);
			expect(readBody).not.toHaveBeenCalled();
		},
	);

	test("rejects malformed JSON", async () => {
		fetchMock.mockResolvedValue(
			new Response("invalid JSON with fake-key&value"),
		);

		await expect(mylarGetHistory()).rejects.toMatchObject({
			message: "Mylar getHistory: returned invalid JSON",
		});
	});

	test.each([
		null,
		[[]],
		{ data: [] },
		{ result: "queued", data: [] },
		{ success: "true", data: [] },
		{ success: true },
		{ success: true, result: "failure", data: [] },
		{ success: true, data: [], error: { message: "error" } },
	])("rejects an invalid envelope: %j", async (body) => {
		fetchMock.mockResolvedValue(Response.json(body));

		await expect(mylarGetAllSeries()).rejects.toThrow(
			"Mylar getIndex: invalid response envelope",
		);
	});

	test.each([
		{ result: "error", data: "error with fake-key&value" },
		{ success: false, error: { message: "error with fake-key&value" } },
	])(
		"rejects a Mylar error envelope without including its content",
		async (body) => {
			fetchMock.mockResolvedValue(Response.json(body));

			await expect(mylarGetAllSeries()).rejects.toMatchObject({
				message: "Mylar getIndex: upstream rejected the request",
			});
		},
	);

	test.each([{ comic: [] }, { comic: [], issues: [] }])(
		"rejects invalid or missing comic data: %j",
		async (data) => {
			fetchMock.mockResolvedValue(Response.json({ success: true, data }));

			await expect(mylarGetSeries("series-1")).rejects.toThrow(
				"Mylar getComic: invalid response data",
			);
		},
	);

	test("keeps successful results and encodes inputs as query values", async () => {
		const data = { comic: [{ id: "series & 1" }], issues: [] };
		fetchMock.mockResolvedValue(Response.json({ success: true, data }));

		await expect(mylarGetSeries("series & 1")).resolves.toEqual({
			result: "success",
			data,
		});
		const [input] = fetchMock.mock.calls[0];
		const url = new URL(String(input));
		expect(url.pathname).toBe("/service/api");
		expect(Object.fromEntries(url.searchParams)).toEqual({
			apikey: "fake-key&value",
			cmd: "getComic",
			id: "series & 1",
		});
	});

	test("handles a successful history envelope and the bare upcoming list", async () => {
		fetchMock
			.mockResolvedValueOnce(Response.json({ result: "success", data: [] }))
			.mockResolvedValueOnce(Response.json([]));

		await expect(mylarGetHistory()).resolves.toEqual({
			result: "success",
			data: [],
		});
		await expect(mylarGetUpcoming()).resolves.toEqual({
			result: "success",
			data: [],
		});
		const [input] = fetchMock.mock.calls[1];
		expect(
			new URL(String(input)).searchParams.get("include_downloaded_issues"),
		).toBe("Y");
	});

	test("adds command context to async network failures without exposing raw errors", async () => {
		fetchMock.mockRejectedValue(
			new Error("fetch failed for ?apikey=fake-key&value"),
		);

		await expect(mylarGetSeries("series-1")).rejects.toMatchObject({
			message: "Mylar getComic: request failed",
		});
	});

	test("reports an error if the response body fails while being read", async () => {
		const response = new Response();
		vi.spyOn(response, "json").mockRejectedValue(new Error("stream failed"));
		fetchMock.mockResolvedValue(response);

		await expect(mylarGetAllSeries()).rejects.toThrow(
			"Mylar getIndex: could not read the response body",
		);
	});

	test.each(["headers", "body"])(
		"times out waiting for response %s",
		async (stage) => {
			vi.useFakeTimers();
			const neverFinishes = new Promise<never>(() => {});
			const response = new Response();
			const readBody = vi
				.spyOn(response, "json")
				.mockReturnValue(neverFinishes);

			fetchMock.mockReturnValue(
				stage === "headers" ? neverFinishes : Promise.resolve(response),
			);
			const responseError = expect(mylarGetHistory()).rejects.toThrow(
				"Mylar getHistory: timed out after 10000 ms",
			);

			await vi.advanceTimersByTimeAsync(10_000);
			await responseError;
			const [, options] = fetchMock.mock.calls[0];
			expect(options?.signal?.aborted).toBe(true);
			expect(readBody).toHaveBeenCalledTimes(stage === "headers" ? 0 : 1);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		},
	);
});

describe("Mylar file requests", () => {
	test("preserves valid archive bytes", async () => {
		const archive = new Uint8Array([0x50, 0x4b]);
		fetchMock.mockResolvedValue(new Response(archive));
		vi.spyOn(console, "info").mockImplementation(() => {});

		await expect(mylarDownloadIssue("issue-1")).resolves.toEqual(archive);
	});

	test("keeps the fallback without logging response data", async () => {
		fetchMock.mockResolvedValue(
			Response.json({ error: "private fake-key&value" }),
		);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(mylarGetSeriesArt("series-1")).resolves.toBeNull();
		expect(log).toHaveBeenCalledWith(
			expect.objectContaining({
				message: "Mylar getArt: returned JSON instead of a file",
			}),
		);
	});
});
