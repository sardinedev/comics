import {
	ComicvineError,
	type ComicvineFailure,
	comicvineFailure,
	searchVolumes,
} from "@data/comicvine/comicvine";
import { SEARCH_RESULT_LIMIT } from "@data/search.constants";
import type { APIRoute } from "astro";

/** A gateway status per failure, so clients never read an outage as no matches. */
const FAILURE_STATUS: Record<ComicvineFailure, number> = {
	timeout: 504,
	"rate-limited": 503,
	"not-found": 502,
	unavailable: 502,
};

function json(data: unknown, status = 200) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

export const GET: APIRoute = async ({ request, url }) => {
	const q = url.searchParams.get("q")?.trim();

	if (!q || q.length < 2) return json([]);

	try {
		// The client's abort (a newer keystroke) also stops the upstream request.
		const { results } = await searchVolumes(
			q,
			SEARCH_RESULT_LIMIT,
			0,
			request.signal,
		);
		return json(
			results.map((v) => ({
				id: v.id,
				name: v.name,
				start_year: v.start_year,
				publisher: v.publisher?.name,
				cover_url: v.image?.thumb_url,
			})),
		);
	} catch (error) {
		// ComicvineError is already logged by the client; anything else is ours.
		if (!(error instanceof ComicvineError)) {
			console.error("[ComicVine search]:", error);
		}
		const reason = comicvineFailure(error);
		return json(
			{ error: "ComicVine search is unavailable", reason },
			FAILURE_STATUS[reason],
		);
	}
};
