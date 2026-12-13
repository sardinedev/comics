import { $offline } from "@stores/offline.store";
import { expiredSessionResponse } from "@util/mocks/expiredSession.mock";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { addSeriesToLibrary, isSeriesIndexed } from "./addToLibrary.utils";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	fetchMock.mockReset();
	vi.unstubAllGlobals();
	$offline.setKey("authRequired", false);
});

describe("addSeriesToLibrary", () => {
	test.each(["accepted", "already-added"] as const)(
		"keeps the %s outcome from the route",
		async (status) => {
			fetchMock.mockResolvedValue(
				Response.json({ status, seriesId: "series-1" }),
			);

			await expect(addSeriesToLibrary("series-1")).resolves.toBe(status);
			const [input, init] = fetchMock.mock.calls[0];
			expect(input).toBe("/api/library/add");
			expect(init?.method).toBe("POST");
			expect(init?.body).toBe(JSON.stringify({ seriesId: "series-1" }));
		},
	);

	test.each([
		Response.json({ status: "added" }),
		new Response("not json"),
		Response.json({ error: "Failed" }, { status: 502 }),
	])("treats an unrecognized response as a failure", async (response) => {
		fetchMock.mockResolvedValue(response);

		await expect(addSeriesToLibrary("series-1")).resolves.toBe("failed");
	});

	test("flags an expired session", async () => {
		fetchMock.mockResolvedValue(expiredSessionResponse());

		await expect(addSeriesToLibrary("series-1")).resolves.toBe("auth-required");
		expect($offline.get().authRequired).toBe(true);
	});
});

describe("isSeriesIndexed", () => {
	test.each([true, false])("reads indexed: %s", async (indexed) => {
		fetchMock.mockResolvedValue(
			Response.json({ indexed, seriesId: "series 1" }),
		);

		await expect(isSeriesIndexed("series 1")).resolves.toBe(indexed);
		expect(fetchMock).toHaveBeenCalledWith(
			"/api/library/add?seriesId=series+1",
		);
	});

	test.each([
		Response.json({ error: "Failed" }, { status: 502 }),
		Response.json({ indexed: "yes" }),
	])("treats a failed check as not indexed yet", async (response) => {
		fetchMock.mockResolvedValue(response);

		await expect(isSeriesIndexed("series-1")).resolves.toBe(false);
	});
});
