import type {
	CacheIssueReference,
	DownloadableIssueBundleMetadata,
} from "@data/elastic/queries";
import type {
	CachedIssueReference,
	ComicCacheMetadataInput,
} from "./comicCache.utils";

/**
 * Projects a server issue reference to the cached adjacency shape. An absent
 * neighbour stays `null` so the end of a series differs from a missing field.
 */
function toCachedIssueReference(
	issue: CacheIssueReference | null,
): CachedIssueReference | null {
	if (!issue) return null;
	return {
		issueId: issue.issue_id,
		issueNumber: issue.issue_number,
		issueName: issue.issue_name ?? undefined,
	};
}

/**
 * Converts a server issue and its canonical series neighbours into
 * browser-cache sidecar metadata.
 *
 * Neighbours are passed through as given, so an unavailable (not downloaded)
 * adjacent issue is kept as a real gap rather than skipped over.
 *
 * @param issue - Issue fields plus true previous/next references from the
 *   server data layer.
 * @returns Metadata shape consumed by the bulk cache island and the reader.
 */
export function toComicCacheMetadata(
	issue: DownloadableIssueBundleMetadata,
): ComicCacheMetadataInput {
	return {
		issueId: issue.issue_id,
		seriesId: issue.series_id,
		seriesName: issue.series_name,
		seriesYear: issue.series_year,
		issueNumber: issue.issue_number,
		issueName: issue.issue_name ?? undefined,
		issueDate: issue.issue_date,
		coverUrl: issue.issue_cover_url,
		coverThumbHash: issue.issue_cover_thumb_hash,
		previousIssue: toCachedIssueReference(issue.previousIssue),
		nextIssue: toCachedIssueReference(issue.nextIssue),
	};
}
