/**
 * In-process fakes for every service the built app talks to during the
 * journeys: Elasticsearch (stateful, in memory) and Mylar (serves a tiny CBZ).
 * Comic Vine and any other host are cut off by `isolate-upstreams.mjs`.
 */
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Issue } from "@data/comics.types";
import { zipSync } from "fflate";

const PAGE_COUNT = 6;

// 1x1 PNG; every page is the same image, only the archive order matters here.
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

const comicArchive = zipSync(
	Object.fromEntries(
		Array.from({ length: PAGE_COUNT }, (_, index) => [
			`page-${String(index + 1).padStart(2, "0")}.png`,
			PNG,
		]),
	),
);

/** Issues whose reader the journeys open. No cover URLs, so nothing fetches art. */
function libraryIssues(): Issue[] {
	return [1, 2, 3].map((number) => ({
		issue_id: `e2e-${number}`,
		issue_number: number,
		issue_name: `Journey ${number}`,
		issue_date: `2024-0${number}-01`,
		issue_page_count: PAGE_COUNT,
		series_id: "e2e-series",
		series_name: "Smoke Test",
		series_year: "2024",
		download_status: "Downloaded",
		reading_state: "reading",
		current_page: 3,
		progress_updated_at: "2024-06-01T00:00:00.000Z",
		last_opened_at: `2024-06-0${number}T00:00:00.000Z`,
		added_to_library_at: `2024-05-0${number}T00:00:00.000Z`,
		synced_at: "2024-06-01T00:00:00.000Z",
	})) as Issue[];
}

type Json = Record<string, unknown>;

/** Parsed JSON body; null when it isn't a JSON object (e.g. NDJSON bulk). */
async function readJson(request: IncomingMessage): Promise<Json | null> {
	let body = "";
	for await (const chunk of request) body += chunk;
	if (!body) return {};
	try {
		return JSON.parse(body) as Json;
	} catch {
		return null;
	}
}

/** Applies the same rules as the painless script in `updateReadingProgress`. */
function applyProgress(issue: Issue, params: Json): boolean {
	const updatedAt = String(params.updated_at);
	if (issue.progress_updated_at && updatedAt <= issue.progress_updated_at) {
		return false;
	}
	const currentPage = Number(params.current_page);
	const totalPages = Number(params.total_pages);
	issue.current_page = currentPage;
	if (totalPages > 0) issue.issue_page_count = totalPages;
	issue.progress_updated_at = updatedAt;
	issue.last_opened_at = updatedAt;
	issue.reading_state =
		totalPages > 0 && currentPage >= totalPages ? "read" : "reading";
	return true;
}

function matches(issue: Issue, query: Json | undefined): boolean {
	const term = query?.term as Record<string, unknown> | undefined;
	if (!term) return true;
	return Object.entries(term).every(
		([field, value]) => issue[field as keyof Issue] === value,
	);
}

export type Upstreams = {
	elasticUrl: string;
	mylarUrl: string;
	issues: Map<string, Issue>;
	/** Requests no fake route handled; journeys assert this stays empty. */
	unhandled: string[];
	close: () => Promise<void>;
};

async function listen(server: Server): Promise<string> {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function startUpstreams(): Promise<Upstreams> {
	const issues = new Map(
		libraryIssues().map((issue) => [issue.issue_id, issue]),
	);
	const unhandled: string[] = [];

	const elastic = createServer(async (request, response) => {
		const send = (status: number, body: Json) => {
			response.writeHead(status, {
				"content-type": "application/json",
				"x-elastic-product": "Elasticsearch",
			});
			response.end(JSON.stringify(body));
		};
		const url = new URL(request.url ?? "/", "http://elastic");
		const body = await readJson(request);
		if (!body) {
			unhandled.push(
				`elasticsearch ${request.method} ${url.pathname} (non-JSON)`,
			);
			return send(400, { error: "unhandled by e2e fake" });
		}
		const doc = url.pathname.match(/^\/issues\/_doc\/(.+)$/);
		const update = url.pathname.match(/^\/issues\/_update\/(.+)$/);

		if (request.method === "GET" && doc) {
			const issue = issues.get(decodeURIComponent(doc[1]));
			return issue
				? send(200, { _id: issue.issue_id, found: true, _source: issue })
				: send(404, { found: false });
		}
		if (request.method === "POST" && update) {
			const issue = issues.get(decodeURIComponent(update[1]));
			if (!issue) return send(404, { result: "not_found" });
			const script = body.script as { params: Json };
			return send(200, {
				result: applyProgress(issue, script.params) ? "updated" : "noop",
			});
		}
		if (url.pathname === "/issues/_pit") return send(200, { id: "e2e-pit" });
		if (url.pathname === "/_pit") return send(200, { succeeded: true });
		if (url.pathname.endsWith("/_search")) {
			let hits = [...issues.values()].filter((issue) =>
				matches(issue, body.query as Json | undefined),
			);
			if (body.collapse) {
				hits = hits.filter(
					(issue, index) =>
						hits.findIndex((other) => other.series_id === issue.series_id) ===
						index,
				);
			}
			const size = typeof body.size === "number" ? body.size : 10;
			return send(200, {
				took: 1,
				hits: {
					total: { value: hits.length, relation: "eq" },
					hits: hits
						.slice(0, size)
						.map((issue) => ({ _id: issue.issue_id, _source: issue })),
				},
				aggregations: {
					total_series: { value: new Set(hits.map((i) => i.series_id)).size },
					publishers: { buckets: [] },
					years: { buckets: [] },
				},
			});
		}
		unhandled.push(`elasticsearch ${request.method} ${url.pathname}`);
		send(400, { error: "unhandled by e2e fake" });
	});

	const mylar = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://mylar");
		if (
			url.pathname === "/api" &&
			url.searchParams.get("cmd") === "downloadIssue" &&
			issues.has(url.searchParams.get("id") ?? "")
		) {
			response.writeHead(200, { "content-type": "application/zip" });
			return response.end(comicArchive);
		}
		unhandled.push(`mylar ${request.method} ${url.pathname}${url.search}`);
		response.writeHead(404).end();
	});

	const [elasticUrl, mylarUrl] = await Promise.all([
		listen(elastic),
		listen(mylar),
	]);
	return {
		elasticUrl,
		mylarUrl,
		issues,
		unhandled,
		close: async () => {
			elastic.closeAllConnections();
			mylar.closeAllConnections();
			await Promise.all([
				new Promise((resolve) => elastic.close(resolve)),
				new Promise((resolve) => mylar.close(resolve)),
			]);
		},
	};
}
