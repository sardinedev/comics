import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { POST } from "./add";

vi.mock("@lib/env", () => ({
	env: (key: string) =>
		({
			MYLAR_API_KEY: "fake-api-key",
			MYLAR_URL: "https://mylar.example",
		})[key],
}));

const fetchMock = vi.fn<typeof fetch>();

async function post(body: unknown): Promise<Response> {
	const request = new Request("https://comics.example/api/library/add", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return POST({ request } as never);
}

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("POST /api/library/add", () => {
	test.each([{}, { seriesId: "" }, { seriesId: 123 }])(
		"validates JSON identifiers: %j",
		async (body) => {
			const response = await post(body);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				error: expect.stringContaining("seriesId"),
			});
			expect(fetchMock).not.toHaveBeenCalled();
		},
	);

	test.each([
		{ result: "success", data: { comic: [], issues: [] } },
		{
			success: true,
			data: { comic: [{ id: "series-1" }], issues: [{ id: "1" }] },
		},
		{ success: true, data: "Successfully queued up addding id: series-1" },
	])("accepts a recognized successful response: %j", async (body) => {
		fetchMock.mockResolvedValue(Response.json(body));

		const response = await post({ seriesId: " series-1 " });

		expect(response.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [input, options] = fetchMock.mock.calls[0];
		expect(new URL(String(input)).searchParams.get("cmd")).toBe("addComic");
		expect(new URL(String(input)).searchParams.get("id")).toBe("series-1");
		expect(options?.redirect).toBe("manual");
		expect(await response.json()).toEqual({
			status: "accepted",
			seriesId: "series-1",
		});
	});

	test.each([
		{ result: "error", data: "Comic already exists" },
		{ result: "success", data: "Comic already added" },
		{ success: false, error: { code: 0, message: "Comic exists" } },
	])(
		"treats a recognized already-added response as success: %j",
		async (body) => {
			fetchMock.mockResolvedValue(Response.json(body));

			const response = await post({ seriesId: "series-2" });

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				status: "already-added",
				seriesId: "series-2",
			});
		},
	);

	test.each([
		{ body: { data: { comic: [], issues: [] } }, status: 200 },
		{ body: { result: "unknown", data: "Comic already exists" }, status: 200 },
		{
			body: { success: true, data: { comic: [{ id: "other" }], issues: [] } },
			status: 200,
		},
		{
			body: {
				success: true,
				message: "Comic already exists",
				data: { comic: [{ id: "other" }], issues: [] },
			},
			status: 200,
		},
		{
			body: {
				success: true,
				data: { comic: [{ id: "series-3" }, { id: "other" }], issues: [] },
			},
			status: 200,
		},
		{
			body: { success: true, data: { comic: [], issues: [{ id: "1" }] } },
			status: 200,
		},
		{
			body: { success: true, data: { comic: [{}], issues: [{}] } },
			status: 200,
		},
		{
			body: { success: true, data: { comic: [{ id: " " }], issues: [] } },
			status: 200,
		},
		{
			body: {
				success: true,
				data: { comic: [{ id: "series-3" }], issues: [{ id: "" }] },
			},
			status: 200,
		},
		{ body: { result: "success", data: {} }, status: 200 },
		{
			body: { success: true, data: { comic: [null], issues: [null] } },
			status: 200,
		},
		{
			body: {
				success: true,
				data: { comic: [{ id: "series-3" }, 1], issues: [] },
			},
			status: 200,
		},
		{
			body: { success: true, data: { comic: [], issues: [{ id: "1" }, []] } },
			status: 200,
		},
		{
			body: { result: "failure", data: "Database already exists" },
			status: 200,
		},
		{
			body: { result: "failed", data: "Could not check whether comic exists" },
			status: 200,
		},
		{ body: { success: true, data: "Unexpected response" }, status: 200 },
		{
			body: {
				success: true,
				data: "Successfully queued up addding id: another-series",
			},
			status: 200,
		},
		{
			body: {
				success: false,
				error: { message: "Unable to add ?apikey=fake-api-key" },
			},
			status: 200,
		},
		{ body: { result: "error", data: "Comic already exists" }, status: 409 },
		{
			body: {
				success: true,
				data: "Successfully queued up addding id: series-3",
			},
			status: 503,
		},
	])(
		"reports invalid or unsuccessful upstream responses: %j",
		async ({ body, status }) => {
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			fetchMock.mockResolvedValue(Response.json(body, { status }));

			const response = await post({ seriesId: "series-3" });

			expect(response.status).toBe(502);
			expect(await response.json()).toEqual({
				error: "Failed to add series to library",
			});
			expect(log).toHaveBeenCalledWith(
				"Failed to add series to library",
				expect.objectContaining({
					message: expect.stringMatching(/^Mylar addComic:/),
				}),
			);
			expect(String(log.mock.calls[0][1])).not.toContain("fake-api-key");
			expect(fetchMock).toHaveBeenCalledTimes(1);
		},
	);
});
