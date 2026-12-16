import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import {
	COMIC_ARCHIVE_CACHE_NAME,
	OFFLINE_ASSET_CACHE_PREFIX,
	OFFLINE_COVER_CACHE_NAME,
	OFFLINE_DOCUMENT_CACHE_PREFIX,
} from "@lib/offline/cache-names";
import { stampBuildId } from "@lib/pwa/serviceWorkerBuildId";
import { describe, expect, test, vi } from "vitest";

const origin = "https://comics.test";
const ISLAND_PAGE =
	'<astro-island component-url="/_astro/reader.js" renderer-url="/_astro/client.js"></astro-island>';
type Route = (request: Request) => Response | Promise<Response>;
type WorkerMessage = { type: string; [key: string]: unknown };
type Listener = (event: unknown) => void;
type Buckets = Map<string, Map<string, Response>>;

const workerSource = readFileSync(
	new URL("../public/sw.js", import.meta.url),
	"utf8",
);
const ASSETS = `${OFFLINE_ASSET_CACHE_PREFIX}development`;
const PAGES = `${OFFLINE_DOCUMENT_CACHE_PREFIX}development`;

/**
 * Loads the worker into a sandbox. Pass the same `buckets` and `windows` to a
 * second call to simulate a new build taking over from an earlier one.
 */
function worker({
	buildId,
	buckets = new Map(),
	windows = new Set<string>(),
	registration = { installing: null, waiting: null },
}: {
	buildId?: string;
	buckets?: Buckets;
	windows?: Set<string>;
	/** Other workers as the running one sees them, e.g. a newer build waiting. */
	registration?: { installing: unknown; waiting: unknown };
} = {}) {
	const listeners = new Map<string, Listener>();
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
		// Queued reading progress lives in IndexedDB; the worker must never use it.
		indexedDB: new Proxy(
			{},
			{
				get() {
					throw new Error("The service worker touched IndexedDB");
				},
			},
		),
		self: {
			location: { origin },
			addEventListener(type: string, listener: Listener) {
				listeners.set(type, listener);
			},
			clients: {
				claim: async () => {},
				async matchAll() {
					return [...windows].map((id) => ({ id }));
				},
			},
			registration,
			skipWaiting() {},
		},
		importScripts() {},
	};
	runInNewContext(
		readFileSync(new URL("../public/sw-policy.js", import.meta.url), "utf8"),
		context,
	);
	runInNewContext(
		buildId ? stampBuildId(workerSource, buildId) : workerSource,
		context,
	);
	/** Dispatches a lifecycle event and resolves when its waitUntil work ends. */
	function dispatch(type: "install" | "activate") {
		const { waitUntil, settled } = collectWaitUntil();
		listeners.get(type)?.({ waitUntil });
		return settled();
	}
	/** Posts a message and resolves with the worker's reply and its waitUntil work. */
	function postMessage(data: WorkerMessage) {
		const { waitUntil, settled } = collectWaitUntil();
		const reply = new Promise<WorkerMessage>((resolve) => {
			listeners.get("message")?.({
				data,
				ports: [{ postMessage: resolve }],
				waitUntil,
			});
		});
		return { reply, settled };
	}
	return {
		dispatch,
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
			cacheFirstAsset(request: Request): Promise<Response>;
		},
	};
}

/** An extendable event's waitUntil, plus a promise for all the work it got. */
function collectWaitUntil() {
	const work: Promise<unknown>[] = [];
	return {
		waitUntil: (promise: Promise<unknown>) => work.push(promise),
		settled: () => Promise.all(work),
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
		const assets = buckets.get(ASSETS);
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
		const pages = buckets.get(PAGES);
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
		expect(buckets.get(PAGES)?.has(`${origin}/series`)).toBe(false);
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
		expect(buckets.get(PAGES)?.has(`${origin}/cache`)).toBe(false);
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

describe("build upgrades", () => {
	const OLD_ASSETS = `${OFFLINE_ASSET_CACHE_PREFIX}build-a`;
	const OLD_PAGES = `${OFFLINE_DOCUMENT_CACHE_PREFIX}build-a`;
	const NEW_ASSETS = `${OFFLINE_ASSET_CACHE_PREFIX}build-b`;
	const NEW_PAGES = `${OFFLINE_DOCUMENT_CACHE_PREFIX}build-b`;
	const NEW_PAGE =
		'<astro-island component-url="/_astro/reader-b.js"></astro-island>';

	/** Build A installed and active, with downloads saved and a reader open. */
	async function installedBuildA() {
		const windows = new Set(["reader-tab"]);
		const old = worker({ buildId: "build-a", windows });
		await old.dispatch("install");
		await old.dispatch("activate");
		await seedDownloads(old.cacheStorage);
		return { buckets: old.buckets, windows };
	}

	/** Build B, whose server no longer serves build A's chunks. */
	function buildB(buckets: Buckets, windows: Set<string>) {
		const next = worker({ buildId: "build-b", buckets, windows });
		for (const path of ["/cache", "/offline/reader"])
			next.routes.set(path, () => html(NEW_PAGE));
		for (const path of ["/_astro/reader.js", "/_astro/dependency.js"])
			next.routes.set(path, () => new Response(null, { status: 404 }));
		return next;
	}

	test("each build uses its own page and asset generation", async () => {
		const { buckets } = await installedBuildA();
		expect(buckets.get(OLD_PAGES)?.has(`${origin}/cache`)).toBe(true);
		expect(buckets.get(OLD_ASSETS)?.has(`${origin}/_astro/reader.js`)).toBe(
			true,
		);
	});

	test("a new build saves its complete shell before it can activate", async () => {
		const { buckets, windows } = await installedBuildA();
		const next = buildB(buckets, windows);
		await next.dispatch("install");
		expect(buckets.get(NEW_PAGES)?.has(`${origin}/cache`)).toBe(true);
		expect(buckets.get(NEW_ASSETS)?.has(`${origin}/_astro/reader-b.js`)).toBe(
			true,
		);
		// Nothing of the running build changes until activation.
		expect(buckets.has(OLD_PAGES)).toBe(true);
		expect(buckets.has(OLD_ASSETS)).toBe(true);
	});

	test("a failed install leaves the running build and downloads untouched", async () => {
		const { buckets, windows } = await installedBuildA();
		const next = buildB(buckets, windows);
		next.routes.set("/_astro/reader-b.js", unavailable);
		await expect(next.dispatch("install")).rejects.toThrow(
			"Could not cache asset",
		);
		expect(buckets.get(OLD_PAGES)?.has(`${origin}/cache`)).toBe(true);
		expect(buckets.get(OLD_ASSETS)?.has(`${origin}/_astro/reader.js`)).toBe(
			true,
		);
		await expectDownloadsKept(next.cacheStorage);
	});

	test("an open reader keeps its old chunks until it closes", async () => {
		const { buckets, windows } = await installedBuildA();
		const next = buildB(buckets, windows);
		await next.dispatch("install");
		await next.dispatch("activate");

		expect(buckets.has(OLD_PAGES)).toBe(false);
		expect(await next.api.isOfflineShellReady()).toBe(true);
		// The reader opened under build A lazy-loads a chunk build B dropped.
		const chunk = await next.api.cacheFirstAsset(
			new Request(`${origin}/_astro/dependency.js`),
		);
		expect(chunk.ok).toBe(true);
		await next.postMessage({ type: "GET_OFFLINE_STATUS" }).settled();
		expect(buckets.has(OLD_ASSETS)).toBe(true);

		windows.delete("reader-tab");
		windows.add("relaunched-tab");
		await next.postMessage({ type: "GET_OFFLINE_STATUS" }).settled();
		expect(buckets.has(OLD_ASSETS)).toBe(false);
		expect(buckets.has(NEW_ASSETS)).toBe(true);
		await expectDownloadsKept(next.cacheStorage);
	});

	test("reclaims at activation when no earlier page is open", async () => {
		const { buckets, windows } = await installedBuildA();
		windows.clear();
		const next = buildB(buckets, windows);
		await next.dispatch("install");
		await next.dispatch("activate");
		const shellCaches = [...buckets.keys()].filter(
			(name) =>
				name.startsWith(OFFLINE_ASSET_CACHE_PREFIX) ||
				name.startsWith(OFFLINE_DOCUMENT_CACHE_PREFIX),
		);
		expect(shellCaches.sort()).toEqual([NEW_ASSETS, NEW_PAGES]);
		await expectDownloadsKept(next.cacheStorage);
	});

	test("a rollback to an earlier build never reclaims its live cache", async () => {
		const { buckets, windows } = await installedBuildA();
		const b = buildB(buckets, windows);
		await b.dispatch("install");
		await b.dispatch("activate");

		const rollback = worker({ buildId: "build-a", buckets, windows });
		await rollback.dispatch("install");
		await rollback.dispatch("activate");
		windows.clear();
		await rollback.postMessage({ type: "GET_OFFLINE_STATUS" }).settled();

		expect(buckets.has(OLD_ASSETS)).toBe(true);
		expect(buckets.has(NEW_ASSETS)).toBe(false);
		expect(await rollback.api.isOfflineShellReady()).toBe(true);
	});

	test("activation leaves a newer build's install caches alone", async () => {
		const { buckets, windows } = await installedBuildA();
		windows.clear();
		const b = buildB(buckets, windows);
		await b.dispatch("install");
		const c = worker({ buildId: "build-c", buckets, windows });
		await c.dispatch("install");

		// B activates while C, from a newer deploy, is still waiting.
		const view = worker({
			buildId: "build-b",
			buckets,
			windows,
			registration: { installing: null, waiting: {} },
		});
		await view.dispatch("activate");
		await view.postMessage({ type: "GET_OFFLINE_STATUS" }).settled();
		expect(buckets.has(OLD_ASSETS)).toBe(false);
		expect(buckets.has(`${OFFLINE_DOCUMENT_CACHE_PREFIX}build-c`)).toBe(true);
		expect(buckets.has(`${OFFLINE_ASSET_CACHE_PREFIX}build-c`)).toBe(true);
	});

	test("an abandoned install is reclaimed once no other worker is pending", async () => {
		const { buckets, windows } = await installedBuildA();
		const b = buildB(buckets, windows);
		await b.dispatch("install");
		// B waited and was superseded by C before it ever activated.
		const c = worker({ buildId: "build-c", buckets, windows });
		await c.dispatch("install");
		await c.dispatch("activate");

		expect(buckets.has(NEW_PAGES)).toBe(false);
		expect(buckets.has(NEW_ASSETS)).toBe(false);
		expect(await c.api.isOfflineShellReady()).toBe(true);
		await expectDownloadsKept(c.cacheStorage);
	});

	test("a pending rollback keeps the earlier build's chunks available", async () => {
		const { buckets, windows } = await installedBuildA();
		const b = buildB(buckets, windows);
		await b.dispatch("install");
		await b.dispatch("activate");

		// A rollback to build A fails to install while A's reader is still open.
		const rollback = worker({ buildId: "build-a", buckets, windows });
		rollback.routes.set("/cache", unavailable);
		await expect(rollback.dispatch("install")).rejects.toThrow();
		const chunk = await b.api.cacheFirstAsset(
			new Request(`${origin}/_astro/dependency.js`),
		);
		expect(chunk.ok).toBe(true);
		expect(buckets.has(OLD_ASSETS)).toBe(true);
	});

	test("migrating from the fixed v1 worker only retires the v1 caches", async () => {
		const buckets: Buckets = new Map();
		const legacy = worker({ buckets });
		const v1 = `${OFFLINE_ASSET_CACHE_PREFIX}v1`;
		await (await legacy.cacheStorage.open(v1)).put("/_astro/old.js", html(""));
		await (
			await legacy.cacheStorage.open(`${OFFLINE_DOCUMENT_CACHE_PREFIX}v1`)
		).put("/cache", html(""));
		await seedDownloads(legacy.cacheStorage);

		const windows = new Set<string>();
		const next = buildB(buckets, windows);
		await next.dispatch("install");
		const newer = worker({ buildId: "build-c", buckets, windows });
		await newer.dispatch("install");
		const view = worker({
			buildId: "build-b",
			buckets,
			windows,
			registration: { installing: null, waiting: {} },
		});
		await view.dispatch("activate");

		expect(buckets.has(v1)).toBe(false);
		expect(buckets.has(`${OFFLINE_DOCUMENT_CACHE_PREFIX}v1`)).toBe(false);
		expect(buckets.has(`${OFFLINE_ASSET_CACHE_PREFIX}build-c`)).toBe(true);
		expect(buckets.has(`${OFFLINE_DOCUMENT_CACHE_PREFIX}build-c`)).toBe(true);
		await expectDownloadsKept(view.cacheStorage);
	});

	test("an upgrade after logout and sign-in still retires the running build", async () => {
		const { buckets, windows } = await installedBuildA();
		const running = worker({ buildId: "build-a", buckets, windows });
		// Logout purges every comics-offline-* bucket, including the record.
		for (const name of [...buckets.keys()])
			if (name.startsWith("comics-offline-")) buckets.delete(name);
		// After signing in again, the page warms the running build A.
		await running.postMessage({ type: "WARM_OFFLINE" }).settled();

		const next = buildB(buckets, windows);
		await next.dispatch("install");
		await next.dispatch("activate");
		const chunk = await next.api.cacheFirstAsset(
			new Request(`${origin}/_astro/dependency.js`),
		);
		expect(chunk.ok).toBe(true);
		expect(buckets.has(OLD_ASSETS)).toBe(true);
	});
});
