import { searchLibrarySeries } from "@data/elastic/queries";
import { SEARCH_RESULT_LIMIT } from "@data/search.constants";
import type { APIRoute } from "astro";

function json(data: unknown, status = 200) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

export const GET: APIRoute = async ({ url }) => {
	const q = url.searchParams.get("q")?.trim();

	if (!q || q.length < 2) return json([]);

	try {
		const { items } = await searchLibrarySeries(q, 1, SEARCH_RESULT_LIMIT);
		return json(items);
	} catch (error) {
		console.error("[Library search]:", error);
		return json({ error: "Library search is unavailable" }, 503);
	}
};
