import { mylarAddSeries } from "@data/mylar/mylar";
import type { APIRoute } from "astro";

function json(body: unknown, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function isValidIdentifier(value: unknown, maxLength: number): value is string {
	if (
		typeof value !== "string" ||
		value.trim().length === 0 ||
		value.length > maxLength
	) {
		return false;
	}
	for (const character of value) {
		const code = character.charCodeAt(0);
		if (code <= 31 || code === 127) return false;
	}
	return true;
}

export const POST: APIRoute = async ({ request }) => {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return json({ error: "Request body must be valid JSON" }, 400);
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return json({ error: "Request body must be an object" }, 400);
	}
	const { seriesId } = body as { seriesId?: unknown };
	if (!isValidIdentifier(seriesId, 128)) {
		return json({ error: "seriesId must be a non-empty string" }, 400);
	}

	const normalisedSeriesId = seriesId.trim();
	try {
		const status = await mylarAddSeries(normalisedSeriesId);
		return json({ status, seriesId: normalisedSeriesId }, 200);
	} catch (error) {
		console.error("Failed to add series to library", error);
		return json({ error: "Failed to add series to library" }, 502);
	}
};
