import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import {
	COMIC_ARCHIVE_CACHE_NAME,
	OFFLINE_ASSET_CACHE_NAME,
	OFFLINE_COVER_CACHE_NAME,
	OFFLINE_DOCUMENT_CACHE_NAME,
} from "@lib/offline/cache-names";
import { describe, expect, test, vi } from "vitest";

const origin = "https://comics.test";
const ISLAND_PAGE =
	'<astro-island component-url="/_astro/reader.js" renderer-url="/_astro/client.js"></astro-island>';
type Route = (request: Request) => Response | Promise<Response>;
type WorkerMessage = { type: string; [key: string]: unknown };
type Listener = (event: unknown) => void;

function worker() {
	const listeners = new Map<string, Listener>();
	const buckets = new Map<string, Map<string, Response>>();
	const key = (request: string | Request) =>
		new URL(typeof request === "string" ? request : request.url, origin).href;
	const cacheStorage = {
		async open(name: string) {
			let entries = buckets.get(name);
			if (!entries) {
				entries = new Map();
				buckets.set(name, entries);
			}
			const records = entries;
			return {
				async match(request: string | Request) {
					return records.get(key(request))?.clone();
				},
				async put(request: string | Request, response: Response) {
					records.set(key(request), response.clone());
				},
				async keys() {
					return [...records.keys()].map((url) => new Request(url));
				},
				async delete(request: string | Request) {
					return records.delete(key(request));
				},
			};
		},
		async match(request: string | Request, options?: { cacheName?: string }) {
			const names = options?.cacheName
				? [options.cacheName]
				: [...buckets.keys()];
			for (const name of names) {
				const hit = buckets.get(name)?.get(key(request));
				if (hit) return hit.clone();
			}
		},
		async keys() {
			return [...buckets.keys()];
		},
		async delete(name: string) {
			return buckets.delete(name);
		},
	};
	/** Per-path overrides; anything else gets the default page or asset. */
	const routes = new Map<string, Route>();
	const fetcher = vi.fn(async (request: Request) => {
		const path = new URL(request.url).pathname;
		const route = routes.get(path);
		if (route) return route(request);
		const { ESSENTIAL_PAGES, OPTIONAL_PAGES } = context.ComicsPwaPolicy;
		if ([...ESSENTIAL_PAGES, ...OPTIONAL_PAGES].includes(path))
			return html(ISLAND_PAGE);
		return new Response(
			path === "/_astro/reader.js" ? 'import "./dependency.js"' : "asset",
			{
				headers: {
					"Content-Type": path.endsWith(".js")
						? "application/javascript"
						: "image/png",
				},
			},
		);
	});
	const context = {
		ComicsPwaPolicy: {} as {
			ESSENTIAL_PAGES: string[];
			OPTIONAL_PAGES: string[];
		},
		URL,
		Request,
		Response,
		Headers,
		caches: cacheStorage,
		fetch: fetcher,
		console: { warn() {} },
		self: {
			location: { origin },
			addEventListener(type: string, listener: Listener) {
				listeners.set(type, listener);
			},
			clients: { claim: async () => {} },
			skipWaiting() {},
		},
		importScripts() {},
	};
	runInNewContext(
		readFileSync(new URL("../public/sw-policy.js", import.meta.url), "utf8"),
		context,
	);
	runInNewContext(
		readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"),
		context,
	);
	/** Posts a message and resolves with the worker's reply and its waitUntil work. */
	function postMessage(data: WorkerMessage) {
		let settle: Promise<unknown> = Promise.resolve();
		const reply = new Promise<WorkerMessage>((resolve) => {
			listeners.get("message")?.({
				data,
				ports: [{ postMessage: resolve }],
				waitUntil(promise: Promise<unknown>) {
					settle = promise;
				},
			});
		});
		return { reply, settled: () => settle };
	}
	return {
		buckets,
		cacheStorage,
		fetcher,
		postMessage,
		routes,
		api: context as typeof context & {
			warmOfflineShell(): Promise<void>;
			warmOptionalPages(): Promise<void>;
			isOfflineShellReady(): Promise<boolean>;
			networkFirstCover(request: Request): Promise<Response>;
			networkFirstDocument(request: Request, url: URL): Promise<Response>;
		},
	};
}

const html = (body: string) =>
	new Response(body, { headers: { "Content-Type": "text/html" } });
const unavailable = () => new Response(null, { status: 503 });
const offline = () => {
	throw new TypeError("offline");
};
const documentRequest = (path: string) =>
	new Request(`${origin}${path}`, { headers: { Accept: "text/html" } });

/** Seeds downloaded archive and cover buckets the worker must never purge. */
async function seedDownloads(
	cacheStorage: ReturnType<typeof worker>["cacheStorage"],
) {
	const archives = await cacheStorage.open(COMIC_ARCHIVE_CACHE_NAME);
	await archives.put("/offline/comics/issue/archive", new Response("cbz"));
	const covers = await cacheStorage.open(OFFLINE_COVER_CACHE_NAME);
	await covers.put("/offline/comics/issue/cover", new Response("cover"));
}

async function expectDownloadsKept(
	cacheStorage: ReturnType<typeof worker>["cacheStorage"],
) {
	const archives = await cacheStorage.open(COMIC_ARCHIVE_CACHE_NAME);
	const covers = await cacheStorage.open(OFFLINE_COVER_CACHE_NAME);
	expect(await archives.match("/offline/comics/issue/archive")).toBeDefined();
	expect(await covers.match("/offline/comics/issue/cover")).toBeDefined();
}

describe("service worker integration", () => {
	test("warms island entries and transitive chunks before reporting readiness", async () => {
		const { api, buckets } = worker();
		await api.warmOfflineShell();
		const assets = buckets.get(OFFLINE_ASSET_CACHE_NAME);
		if (!assets) throw new Error("Missing assets cache");
		for (const name of ["reader", "client", "dependency"])
			expect(assets.has(`${origin}/_astro/${name}.js`)).toBe(true);
		expect(await api.isOfflineShellReady()).toBe(true);
		assets.delete(`${origin}/_astro/dependency.js`);
		expect(await api.isOfflineShellReady()).toBe(false);
	});

	test("does not report ready after an island dependency fails to download", async () => {
		const { api, fetcher } = worker();
		const fetchAsset = fetcher.getMockImplementation();
		if (!fetchAsset) throw new Error("Missing fetch implementation");
		fetcher.mockImplementation(async (request) =>
			request.url.endsWith("dependency.js")
				? unavailable()
				: fetchAsset(request),
		);
		await expect(api.warmOfflineShell()).rejects.toThrow(
			"Could not cache asset",
		);
		expect(await api.isOfflineShellReady()).toBe(false);
	});

	test("serves an original cover URL from the issue's downloaded response", async () => {
		const { api, fetcher, cacheStorage } = worker();
		const cache = await cacheStorage.open(OFFLINE_COVER_CACHE_NAME);
		await cache.put(
			"/offline/comics/issue/cover",
			new Response("cover bytes", {
				headers: { "x-comics-cover-url": `${origin}/covers/issue.jpg` },
			}),
		);
		fetcher.mockRejectedValue(new TypeError("offline"));
		const response = await api.networkFirstCover(
			new Request(`${origin}/covers/issue.jpg`),
		);
		expect(await response.text()).toBe("cover bytes");
		expect(await cache.keys()).toHaveLength(1);
		await expect(
			api.networkFirstCover(new Request(`${origin}/covers/other.jpg`)),
		).rejects.toThrow("offline");
	});
});

describe("offline preparation", () => {
	test("a weekly-release outage does not block reading downloads offline", async () => {
		const { api, buckets, routes, fetcher } = worker();
		routes.set("/new", unavailable);
		await api.warmOfflineShell();
		await api.warmOptionalPages();
		expect(await api.isOfflineShellReady()).toBe(true);
		const pages = buckets.get(OFFLINE_DOCUMENT_CACHE_NAME);
		expect(pages?.has(`${origin}/new`)).toBe(false);
		expect(pages?.has(`${origin}/series`)).toBe(true);

		fetcher.mockImplementation(offline);
		const library = await api.networkFirstDocument(
			documentRequest("/cache"),
			new URL("/cache", origin),
		);
		expect(library.ok).toBe(true);
		const reader = await api.networkFirstDocument(
			documentRequest("/comic/issue/read"),
			new URL("/comic/issue/read", origin),
		);
		expect(await reader.text()).toBe(ISLAND_PAGE);
	});

	test("replies ready before a hanging optional page settles", async () => {
		const { postMessage, routes } = worker();
		let releaseWeekly = () => {};
		routes.set(
			"/new",
			() =>
				new Promise<Response>((resolve) => {
					releaseWeekly = () => resolve(unavailable());
				}),
		);
		const { reply, settled } = postMessage({ type: "WARM_OFFLINE" });
		await expect(reply).resolves.toMatchObject({
			type: "WARM_RESULT",
			ok: true,
		});
		releaseWeekly();
		await settled();
	});

	test("an unsaved optional page opens the saved library offline", async () => {
		const { api, fetcher, routes } = worker();
		routes.set("/", unavailable);
		routes.set("/cache", () => html("<main>Saved comics</main>"));
		await api.warmOfflineShell();
		await api.warmOptionalPages();

		fetcher.mockImplementation(offline);
		const response = await api.networkFirstDocument(
			documentRequest("/"),
			new URL("/", origin),
		);
		expect(await response.text()).toBe("<main>Saved comics</main>");
	});

	test("does not save an optional page whose island chunk failed", async () => {
		const { api, buckets, routes } = worker();
		routes.set("/series", () =>
			html('<astro-island component-url="/_astro/browse.js"></astro-island>'),
		);
		routes.set("/_astro/browse.js", unavailable);
		await api.warmOfflineShell();
		await api.warmOptionalPages();
		expect(
			buckets.get(OFFLINE_DOCUMENT_CACHE_NAME)?.has(`${origin}/series`),
		).toBe(false);
		expect(await api.isOfflineShellReady()).toBe(true);
	});

	test("a missing essential island chunk reports failure, not Ready", async () => {
		const { buckets, cacheStorage, postMessage, routes } = worker();
		await seedDownloads(cacheStorage);
		routes.set("/cache", () =>
			html('<astro-island component-url="/_astro/library.js"></astro-island>'),
		);
		routes.set("/_astro/library.js", unavailable);

		const { reply, settled } = postMessage({ type: "WARM_OFFLINE" });
		await expect(reply).resolves.toMatchObject({ ok: false });
		await settled();
		const status = postMessage({ type: "GET_OFFLINE_STATUS" });
		await expect(status.reply).resolves.toMatchObject({ ready: false });
		// The page is held back until its chunks are saved.
		expect(
			buckets.get(OFFLINE_DOCUMENT_CACHE_NAME)?.has(`${origin}/cache`),
		).toBe(false);
		await expectDownloadsKept(cacheStorage);
	});

	test("a failed re-warm keeps the earlier complete shell and downloads", async () => {
		const { api, cacheStorage, routes } = worker();
		await seedDownloads(cacheStorage);
		await api.warmOfflineShell();
		routes.set("/cache", () =>
			html(
				'<astro-island component-url="/_astro/library-v2.js"></astro-island>',
			),
		);
		routes.set("/_astro/library-v2.js", unavailable);
		await expect(api.warmOfflineShell()).rejects.toThrow(
			"Could not cache asset",
		);
		expect(await api.isOfflineShellReady()).toBe(true);
		await expectDownloadsKept(cacheStorage);
	});

	test("an essential page outage reports failure", async () => {
		const { postMessage, routes } = worker();
		routes.set("/offline/reader", unavailable);
		const { reply } = postMessage({ type: "WARM_OFFLINE" });
		await expect(reply).resolves.toMatchObject({ ok: false });
	});
});
