import type { Issue } from "@data/comics.types";
import {
	ComicvineError,
	getComicIssueDetails,
} from "@data/comicvine/comicvine";
import type { ComicvineSingleIssueResponse } from "@data/comicvine/comicvine.types";
import { getIssue } from "@data/elastic/queries";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { loadIssueDetail } from "./issueDetail";

vi.mock("@data/elastic/queries", () => ({ getIssue: vi.fn() }));
vi.mock("@data/comicvine/comicvine", async (importOriginal) => ({
	...(await importOriginal<typeof import("@data/comicvine/comicvine")>()),
	getComicIssueDetails: vi.fn(),
}));

beforeEach(() => {
	vi.resetAllMocks();
});

describe("loadIssueDetail", () => {
	test("uses the library issue without asking Comic Vine", async () => {
		const issue = { issue_id: "1001", series_id: "50" } as Issue;
		vi.mocked(getIssue).mockResolvedValue(issue);

		await expect(loadIssueDetail("1001")).resolves.toEqual({
			kind: "library",
			issue,
		});
		expect(getComicIssueDetails).not.toHaveBeenCalled();
	});

	test("falls back to Comic Vine on a genuine library miss", async () => {
		const issue = {
			id: 3001,
			issue_number: "1",
			volume: { id: 9999, name: "External Saga" },
		} as ComicvineSingleIssueResponse;
		vi.mocked(getIssue).mockResolvedValue(null);
		vi.mocked(getComicIssueDetails).mockResolvedValue(issue);

		await expect(loadIssueDetail("3001")).resolves.toEqual({
			kind: "external",
			issue,
		});
		expect(getComicIssueDetails).toHaveBeenCalledExactlyOnceWith("3001");
	});

	test("reports a miss when Comic Vine doesn't know the issue either", async () => {
		vi.mocked(getIssue).mockResolvedValue(null);
		vi.mocked(getComicIssueDetails).mockRejectedValue(
			new ComicvineError("not-found", "issue/4000-3001 responded with 404"),
		);

		await expect(loadIssueDetail("3001")).resolves.toEqual({
			kind: "missing",
		});
	});

	test("never sends a non-numeric id to Comic Vine", async () => {
		vi.mocked(getIssue).mockResolvedValue(null);

		await expect(loadIssueDetail("../volumes")).resolves.toEqual({
			kind: "missing",
		});
		expect(getComicIssueDetails).not.toHaveBeenCalled();
	});

	test.each(["timeout", "rate-limited", "unavailable"] as const)(
		"reports a Comic Vine %s as unavailable, not missing",
		async (kind) => {
			vi.mocked(getIssue).mockResolvedValue(null);
			vi.mocked(getComicIssueDetails).mockRejectedValue(
				new ComicvineError(kind, "issue/4000-3001 failed"),
			);

			await expect(loadIssueDetail("3001")).resolves.toEqual({
				kind: "unavailable",
				reason: kind,
			});
		},
	);

	test("rethrows a library outage without asking Comic Vine", async () => {
		vi.mocked(getIssue).mockRejectedValue(new Error("ES down"));

		await expect(loadIssueDetail("3001")).rejects.toThrow("ES down");
		expect(getComicIssueDetails).not.toHaveBeenCalled();
	});
});
