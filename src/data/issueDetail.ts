import type { Issue } from "@data/comics.types";
import {
	type ComicvineFailure,
	getComicIssueDetails,
	settleComicvine,
} from "@data/comicvine/comicvine";
import type { ComicvineSingleIssueResponse } from "@data/comicvine/comicvine.types";
import { getIssue } from "@data/elastic/queries";

/** Where an issue's detail page gets its data, or why it has none. */
export type IssueDetail =
	| { kind: "library"; issue: Issue }
	| { kind: "external"; issue: ComicvineSingleIssueResponse }
	| { kind: "missing" }
	| { kind: "unavailable"; reason: ComicvineFailure };

// Comic Vine issue ids are numeric; anything else can't be an external issue.
const COMICVINE_ID = /^\d+$/;

/**
 * Loads an issue from the library, falling back to Comic Vine only on a
 * genuine library miss. A Comic Vine outage is reported, never read as a miss.
 *
 * @throws When Elasticsearch fails, so the caller can answer 503.
 */
export async function loadIssueDetail(id: string): Promise<IssueDetail> {
	const issue = await getIssue(id);
	if (issue) return { kind: "library", issue };
	if (!COMICVINE_ID.test(id)) return { kind: "missing" };

	const external = await settleComicvine(getComicIssueDetails(id));
	if (external.data) return { kind: "external", issue: external.data };
	if (external.error && external.error !== "not-found") {
		return { kind: "unavailable", reason: external.error };
	}
	return { kind: "missing" };
}
