import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	mylarDownloadIssue,
	mylarGetAllSeries,
	mylarGetHistory,
	mylarGetSeries,
	mylarGetSeriesArt,
	mylarGetUpcoming,
	mylarHasSeriesIssues,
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

	test.each([null, {}, { id: " " }, { id: 1 }])(
		"rejects an invalid series index entry: %j",
		async (entry) => {
			fetchMock.mockResolvedValue(
				Response.json({ success: true, data: [{ id: "1" }, entry] }),
			);
			await expect(mylarGetAllSeries()).rejects.toThrow(
				"Mylar getIndex: invalid response data",
			);
		},
	);

	const downloaded = {
		IssueID: "1",
		Status: "Downloaded",
		DateAdded: "2026-01-02 12:00:00",
	};
	test.each([
		null,
		{ ...downloaded, IssueID: "  " },
		{ ...downloaded, Status: null },
		{ ...downloaded, DateAdded: undefined },
		{ ...downloaded, Status: "Post-Processed", DateAdded: 123 },
	])("rejects an invalid history entry: %j", async (entry) => {
		fetchMock.mockResolvedValue(
			Response.json({ success: true, data: [downloaded, entry] }),
		);
		await expect(mylarGetHistory()).rejects.toThrow(
			"Mylar getHistory: invalid response data",
		);
	});

	test("preserves valid index and history entries", async () => {
		const series = { id: "1", name: "Series" };
		fetchMock
			.mockResolvedValueOnce(Response.json({ success: true, data: [series] }))
			.mockResolvedValueOnce(
				Response.json({ success: true, data: [downloaded] }),
			);
		expect((await mylarGetAllSeries()).data).toEqual([series]);
		expect((await mylarGetHistory()).data).toEqual([downloaded]);
	});

	const comic = [{ id: "s1" }];
	test.each([
		{ comic: [] },
		{ comic: [], issues: [] },
		{ comic: [], issues: [{ id: "i1", number: "1" }] },
		{ comic: [{ id: "s2" }], issues: [{ id: "i1", number: "1" }] },
		{ comic: [{ id: "s1" }, { id: "s2" }], issues: [] },
		{ comic: [{ id: "s1" }, { id: "s1" }], issues: [] },
		{ comic, issues: [{ id: "i1" }] },
		{ comic, issues: [{ id: "i1", number: 1 }] },
		{ comic, issues: [{ id: "i1", number: "" }] },
		{
			comic,
			issues: [
				{ id: "i1", number: "1" },
				{ id: "i2", number: "  " },
			],
		},
	])("rejects invalid or missing comic data: %j", async (data) => {
		fetchMock.mockResolvedValue(Response.json({ success: true, data }));

		await expect(mylarGetSeries("s1")).rejects.toThrow(
			"Mylar getComic: invalid response data",
		);
	});

	test("preserves zero and fractional issue numbers", async () => {
		const data = {
			comic,
			issues: [
				{ id: "i1", number: "0" },
				{ id: "i2", number: "1.5" },
			],
		};
		fetchMock.mockResolvedValue(Response.json({ success: true, data }));

		expect((await mylarGetSeries("s1")).data).toEqual(data);
	});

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

	test.each([
		{
			data: { comic: [{ id: "series-1" }], issues: [{ id: "1", number: "1" }] },
			tracked: true,
		},
		{ data: { comic: [{ id: "series-1" }], issues: [] }, tracked: false },
		{ data: { comic: [], issues: [] }, tracked: false },
	])("reports whether Mylar tracks a series: %j", async ({ data, tracked }) => {
		const timeout = vi.spyOn(AbortSignal, "timeout");
		fetchMock.mockResolvedValue(Response.json({ success: true, data }));

		await expect(mylarHasSeriesIssues("series-1", 3_000)).resolves.toBe(
			tracked,
		);
		const [input] = fetchMock.mock.calls[0];
		expect(new URL(String(input)).searchParams.get("cmd")).toBe("getComic");
		expect(timeout).toHaveBeenCalledWith(3_000);
	});

	test.each([
		{ success: false, error: "Missing parameter: id" },
		{ success: true, data: { comic: [{ id: "other" }], issues: [] } },
		{
			success: true,
			data: { comic: [{ id: "series-1" }], issues: [{ id: "1", number: " " }] },
		},
		{ success: true, data: "Unexpected response" },
	])("rejects an unrecognized tracking lookup: %j", async (body) => {
		fetchMock.mockResolvedValue(Response.json(body));

		await expect(mylarHasSeriesIssues("series-1")).rejects.toThrow(
			/^Mylar getComic:/,
		);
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
			const controller = new AbortController();
			const timeout = vi
				.spyOn(AbortSignal, "timeout")
				.mockReturnValue(controller.signal);
			function abort(): never {
				controller.abort();
				throw controller.signal.reason;
			}
			const response = new Response();
			vi.spyOn(response, "json").mockImplementation(abort);
			if (stage === "headers")
				fetchMock.mockImplementation(async () => abort());
			else fetchMock.mockResolvedValue(response);

			await expect(mylarGetHistory()).rejects.toThrow(
				"Mylar getHistory: timed out after 10000 ms",
			);
			expect(timeout).toHaveBeenCalledWith(10_000);
			expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		},
	);
});

describe("Mylar file requests", () => {
	test("preserves RAR bytes so callers can explain the unsupported format", async () => {
		const archive = Uint8Array.of(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0);
		fetchMock.mockResolvedValue(new Response(archive));
		vi.spyOn(console, "warn").mockImplementation(() => {});

		await expect(mylarDownloadIssue("issue-1")).resolves.toEqual(archive);
	});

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
