import type { DownloadableIssueBundleMetadata } from "@data/elastic/queries";
import { describe, expect, test } from "vitest";
import { toComicCacheMetadata } from "./comicCacheMetadata";

const issue: DownloadableIssueBundleMetadata = {
	issue_id: "issue-2",
	series_id: "series-1",
	series_name: "Saga",
	series_year: "2012",
	issue_number: 2,
	issue_name: "Chapter Two",
	issue_date: "2012-04-01",
	issue_cover_url: "/covers/issue-2.jpg",
	issue_cover_thumb_hash: "thumb-2",
	previousIssue: { issue_id: "issue-1", issue_number: 1, issue_name: "One" },
	nextIssue: { issue_id: "issue-3", issue_number: 3, issue_name: "Three" },
};

describe("toComicCacheMetadata", () => {
	test("projects identity, cover, and true adjacent issues", () => {
		expect(toComicCacheMetadata(issue)).toEqual({
			issueId: "issue-2",
			seriesId: "series-1",
			seriesName: "Saga",
			seriesYear: "2012",
			issueNumber: 2,
			issueName: "Chapter Two",
			issueDate: "2012-04-01",
			coverUrl: "/covers/issue-2.jpg",
			coverThumbHash: "thumb-2",
			previousIssue: { issueId: "issue-1", issueNumber: 1, issueName: "One" },
			nextIssue: { issueId: "issue-3", issueNumber: 3, issueName: "Three" },
		});
	});

	test("keeps an unavailable neighbour as a gap instead of skipping it", () => {
		// The data layer supplies issue-3 even though it is not downloaded; the
		// projection must not replace it with a later downloaded issue.
		const metadata = toComicCacheMetadata({
			...issue,
			nextIssue: { issue_id: "issue-3", issue_number: 3 },
		});

		expect(metadata.nextIssue).toEqual({
			issueId: "issue-3",
			issueNumber: 3,
			issueName: undefined,
		});
	});

	test("keeps null at the ends of a series", () => {
		const metadata = toComicCacheMetadata({
			...issue,
			previousIssue: null,
			nextIssue: null,
		});

		expect(metadata.previousIssue).toBeNull();
		expect(metadata.nextIssue).toBeNull();
	});

	test("leaves missing optional metadata undefined, including null names", () => {
		const metadata = toComicCacheMetadata({
			issue_id: "issue-9",
			series_id: "series-1",
			issue_number: 9,
			issue_date: "2013-01-01",
			// Mylar reports unnamed issues as null.
			issue_name: null,
			previousIssue: {
				issue_id: "issue-8",
				issue_number: 8,
				issue_name: null,
			},
			nextIssue: null,
		});

		expect(metadata).toEqual({
			issueId: "issue-9",
			seriesId: "series-1",
			seriesName: undefined,
			seriesYear: undefined,
			issueNumber: 9,
			issueName: undefined,
			issueDate: "2013-01-01",
			coverUrl: undefined,
			coverThumbHash: undefined,
			previousIssue: {
				issueId: "issue-8",
				issueNumber: 8,
				issueName: undefined,
			},
			nextIssue: null,
		});
		expect(metadata.issueName).toBeUndefined();
		expect(metadata.previousIssue?.issueName).toBeUndefined();
	});

	test("ignores extra issue fields from a full document", () => {
		const metadata = toComicCacheMetadata({
			...issue,
			download_status: "Downloaded",
			current_page: 4,
		} as DownloadableIssueBundleMetadata);

		expect(metadata).not.toHaveProperty("download_status");
		expect(metadata).not.toHaveProperty("current_page");
	});
});
