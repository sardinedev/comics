import { getAllSeries } from "@data/elastic/queries";
import { seriesApiParams } from "@lib/browsing";
import type { APIRoute } from "astro";

export const GET: APIRoute = async ({ url }) => {
	const { page, pageSize } = seriesApiParams(url.searchParams);

	try {
		const series = await getAllSeries(page, pageSize);

		return new Response(JSON.stringify(series), {
			status: 200,
			headers: {
				"Content-Type": "application/json",
			},
		});
	} catch (error) {
		console.error("Failed to fetch series:", error);
		return new Response(JSON.stringify({ error: "Failed to fetch series" }), {
			status: 502,
			headers: { "Content-Type": "application/json" },
		});
	}
};
