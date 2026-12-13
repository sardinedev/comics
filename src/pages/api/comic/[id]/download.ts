import { getIssue } from "@data/elastic/queries";
import { mylarDownloadIssue } from "@data/mylar/mylar";
import { archiveType, CORRUPT_ZIP, UNSUPPORTED_RAR } from "@util/comicArchive";
import type { APIRoute } from "astro";

export const GET: APIRoute = async ({ params }) => {
	const { id } = params;

	if (!id) {
		return new Response(JSON.stringify({ error: "Missing issue ID" }), {
			status: 400,
			headers: { "Content-Type": "application/json" },
		});
	}

	let issue: Awaited<ReturnType<typeof getIssue>>;
	try {
		issue = await getIssue(id);
	} catch (error) {
		console.error("Failed to load issue for download:", error);
		return new Response(JSON.stringify({ error: "Failed to load issue" }), {
			status: 503,
			headers: { "Content-Type": "application/json" },
		});
	}

	if (!issue) {
		return new Response(JSON.stringify({ error: "Issue not found" }), {
			status: 404,
			headers: { "Content-Type": "application/json" },
		});
	}

	if (issue.download_status !== "Downloaded") {
		return new Response(JSON.stringify({ error: "Issue not downloaded" }), {
			status: 404,
			headers: { "Content-Type": "application/json" },
		});
	}

	const data = await mylarDownloadIssue(id);
	if (!data) {
		return new Response(
			JSON.stringify({ error: "Failed to fetch from Mylar" }),
			{
				status: 502,
				headers: { "Content-Type": "application/json" },
			},
		);
	}

	const format = archiveType(data);
	if (format !== "zip") {
		const error =
			format === "rar"
				? UNSUPPORTED_RAR
				: "Unsupported archive format. Use a CBZ (ZIP) copy of this issue.";
		return new Response(JSON.stringify({ error }), {
			status: 415,
			headers: { "Content-Type": "application/json" },
		});
	}
	if (data.length < 4) {
		return new Response(JSON.stringify({ error: CORRUPT_ZIP }), {
			status: 422,
			headers: { "Content-Type": "application/json" },
		});
	}

	const body = new Uint8Array(data).buffer;
	return new Response(body, {
		status: 200,
		headers: {
			"Content-Type": "application/octet-stream",
			"Content-Length": String(data.length),
			"Content-Disposition": `attachment; filename="${id.replace(/[^A-Za-z0-9._-]/g, "_")}.cbz"`,

			"Cache-Control": "private, max-age=86400",
		},
	});
};
