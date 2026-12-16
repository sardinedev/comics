/* global ComicsPwaPolicy */

importScripts("/sw-policy.js");

// Rewritten per deploy by the build (src/lib/pwa/serviceWorkerBuildId.ts), so
// every build gets its own page/asset cache generation.
const BUILD_ID = "development";
const PAGE_CACHE_PREFIX = "comics-offline-pages-";
const ASSET_CACHE_PREFIX = "comics-offline-assets-";
const PAGE_CACHE = `${PAGE_CACHE_PREFIX}${BUILD_ID}`;
const ASSET_CACHE = `${ASSET_CACHE_PREFIX}${BUILD_ID}`;
// Records which cache generations are active, installing, or retired but still
// needed by pages that were open at activation.
const META_CACHE = "comics-offline-meta";
const GENERATIONS_KEY = "/__pwa/generations";
const CURRENT_GENERATION = { assets: ASSET_CACHE, pages: PAGE_CACHE };
// The fixed-name caches of workers that predate build ids and kept no record.
const LEGACY_GENERATION = {
	assets: `${ASSET_CACHE_PREFIX}v1`,
	pages: `${PAGE_CACHE_PREFIX}v1`,
};
// Downloaded covers and archives (comic-reader-*) are deliberately outside the
// shell generations: upgrades never touch them, only explicit logout does.
const COVER_CACHE = "comics-offline-covers-v1";

const {
	ESSENTIAL_PAGES,
	OPTIONAL_PAGES,
	STATIC_ASSETS,
	extractStaticAssetUrls,
	getDocumentFallbackPath,
	isCacheableAssetResponse,
	isCacheableDocumentResponse,
	isDocumentRequest,
	isOfflineCoverRequest,
	isStaticAssetRequest,
} = ComicsPwaPolicy;

// A new build saves its complete essential shell before it can activate. If
// that fails the install fails, and the current worker and caches stay put.
self.addEventListener("install", (event) => {
	event.waitUntil(installGeneration());
});

self.addEventListener("activate", (event) => {
	event.waitUntil(activateGeneration());
});

self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	if (url.origin !== self.location.origin) return;

	if (isDocumentRequest(event.request)) {
		event.respondWith(networkFirstDocument(event.request, url));
		return;
	}

	if (isStaticAssetRequest(event.request, url)) {
		event.respondWith(cacheFirstAsset(event.request));
		return;
	}

	if (isOfflineCoverRequest(event.request, url)) {
		event.respondWith(networkFirstCover(event.request));
	}
});

self.addEventListener("message", (event) => {
	const message = event.data;
	if (!message || typeof message.type !== "string") return;

	if (message.type === "ACTIVATE_UPDATE") {
		self.skipWaiting();
		return;
	}

	// Every page load sends one of these, so it is also when retired assets
	// are reclaimed once the pages that needed them are gone.
	event.waitUntil(reclaimRetiredAssets());

	if (message.type === "WARM_OFFLINE") {
		// Reply as soon as the essential shell settles; optional browsing pages
		// follow in the background so a slow upstream cannot delay readiness.
		// A failed attempt still reports ok when an earlier complete copy remains.
		event.waitUntil(
			warmOfflineShell().then(
				() => {
					reply(event, { type: "WARM_RESULT", ok: true, version: BUILD_ID });
					return warmOptionalPages();
				},
				async (error) => {
					console.warn("[pwa] Offline warm-up failed", error);
					const ok = await isOfflineShellReady().catch(() => false);
					reply(event, { type: "WARM_RESULT", ok, version: BUILD_ID });
				},
			),
		);
		return;
	}

	if (message.type === "GET_OFFLINE_STATUS") {
		event.waitUntil(
			isOfflineShellReady().then((ready) =>
				reply(event, { type: "OFFLINE_STATUS", ready, version: BUILD_ID }),
			),
		);
		return;
	}
});

// An expired session never purges downloads here: redirects to /login are
// returned as-is and never cached. Only explicit logout purges (the page does it).
async function networkFirstDocument(request, url) {
	try {
		const response = await fetch(request);
		if (isCacheableDocumentResponse(url, response)) {
			const cache = await caches.open(PAGE_CACHE);
			await cacheDocument(cache, url, response.clone());
		}
		return response;
	} catch (error) {
		const cached = await caches.match(request, { cacheName: PAGE_CACHE });
		if (cached) return cached;
		const fallbackPath = getDocumentFallbackPath(url.pathname);
		if (fallbackPath !== url.pathname) {
			const readerShell = await caches.match(
				new URL(fallbackPath, self.location.origin).href,
				{ cacheName: PAGE_CACHE },
			);
			if (readerShell) return readerShell;
		}
		throw error;
	}
}

async function cacheFirstAsset(request) {
	const cached = await caches.match(request, { cacheName: ASSET_CACHE });
	if (cached) return cached;

	try {
		const response = await fetch(request);
		if (isCacheableAssetResponse(response)) {
			const cache = await caches.open(ASSET_CACHE);
			await cache.put(request, response.clone());
			return response;
		}
		// A page from an earlier build asks for a chunk this deploy dropped.
		return (await matchRetiredAsset(request)) ?? response;
	} catch (error) {
		const retired = await matchRetiredAsset(request);
		if (retired) return retired;
		throw error;
	}
}

async function matchRetiredAsset(request) {
	for (const name of (await readGenerations()).retired) {
		const cached = await caches.match(request, { cacheName: name });
		if (cached) return cached;
	}
}

async function matchDownloadedCover(request) {
	const cache = await caches.open(COVER_CACHE);
	const exact = await cache.match(request);
	if (exact) return exact;
	// Cover bytes belong to an issue's synthetic key. Match the recorded source
	// URL too, so cached server-rendered pages can reuse the same downloaded bytes.
	for (const key of await cache.keys()) {
		const response = await cache.match(key);
		if (response?.headers.get("x-comics-cover-url") === request.url)
			return response;
	}
}

async function networkFirstCover(request) {
	try {
		const response = await fetch(request);
		if (response.ok) return response;
		return (await matchDownloadedCover(request)) ?? response;
	} catch (error) {
		const cached = await matchDownloadedCover(request);
		if (cached) return cached;
		throw error;
	}
}

async function fetchShellDocument(path) {
	const url = new URL(path, self.location.origin);
	const request = new Request(url.href, {
		credentials: "include",
		headers: { Accept: "text/html" },
	});
	const response = await fetch(request);
	if (!isCacheableDocumentResponse(url, response)) {
		throw new Error(`Could not cache ${url.pathname}: ${response.status}`);
	}
	const assetUrls = extractStaticAssetUrls(await response.clone().text(), url);
	return { assetUrls, response, url };
}

/**
 * Saves `paths` for offline use. Documents are stored only after every asset
 * they need, so a failure leaves any earlier complete copy in place instead of
 * a page with missing island chunks.
 */
async function warmPages(paths, extraAssetPaths = []) {
	const pages = await Promise.all(paths.map(fetchShellDocument));
	const assetUrls = new Set(
		extraAssetPaths.map((path) => new URL(path, self.location.origin).href),
	);
	for (const page of pages) {
		for (const assetUrl of page.assetUrls) assetUrls.add(assetUrl);
	}

	await cacheShellAssets(assetUrls);
	const pageCache = await caches.open(PAGE_CACHE);
	for (const { response, url } of pages) {
		await cacheDocument(pageCache, url, response);
	}
}

/** Saves everything needed to read downloads offline. */
function warmOfflineShell() {
	return warmPages(ESSENTIAL_PAGES, STATIC_ASSETS);
}

/** Best-effort, page by page: a failure is logged and never affects readiness. */
function warmOptionalPages() {
	return Promise.all(
		OPTIONAL_PAGES.map((path) =>
			warmPages([path]).catch((error) =>
				console.warn(`[pwa] Could not save ${path} for offline use`, error),
			),
		),
	);
}

async function isOfflineShellReady() {
	const pageCache = await caches.open(PAGE_CACHE);
	const assetCache = await caches.open(ASSET_CACHE);
	const pageMatches = await Promise.all(
		ESSENTIAL_PAGES.map((path) =>
			pageCache.match(new URL(path, self.location.origin).href),
		),
	);
	const assetMatches = await Promise.all(
		STATIC_ASSETS.map((path) =>
			assetCache.match(new URL(path, self.location.origin).href),
		),
	);
	if (![...pageMatches, ...assetMatches].every(Boolean)) return false;
	const queue = [];
	for (let i = 0; i < pageMatches.length; i++) {
		queue.push(
			...extractStaticAssetUrls(
				await pageMatches[i].text(),
				new URL(ESSENTIAL_PAGES[i], self.location.origin),
			),
		);
	}
	const visited = new Set();
	while (queue.length) {
		const url = queue.shift();
		if (visited.has(url)) continue;
		visited.add(url);
		const response = await assetCache.match(url);
		if (!response) return false;
		const contentType = response.headers.get("content-type") || "";
		if (/javascript|text\/css|text\/html/.test(contentType)) {
			queue.push(
				...extractStaticAssetUrls(
					await response.text(),
					new URL(url),
					contentType,
				),
			);
		}
	}
	return true;
}

async function cacheDocument(cache, url, response) {
	const headers = new Headers(response.headers);
	// The offline copy is private to one signed-in user and keyed by its exact
	// URL. Removing Vary prevents a warm-up fetch and a later browser navigation
	// from missing one another solely because their Accept headers differ.
	headers.delete("vary");
	await cache.put(
		new Request(url.href),
		new Response(response.body, {
			headers,
			status: response.status,
			statusText: response.statusText,
		}),
	);
}

async function cacheShellAssets(initialUrls) {
	const assetCache = await caches.open(ASSET_CACHE);
	const queue = [...initialUrls];
	const visited = new Set();

	while (queue.length > 0) {
		const assetUrl = queue.shift();
		if (!assetUrl || visited.has(assetUrl)) continue;
		visited.add(assetUrl);

		const request = new Request(assetUrl, { credentials: "include" });
		let response = await assetCache.match(request);
		if (!response) {
			response = await fetch(request);
			if (!isCacheableAssetResponse(response)) {
				throw new Error(
					`Could not cache asset ${assetUrl}: ${response.status}`,
				);
			}
			await assetCache.put(request, response.clone());
		}

		const contentType = response.headers.get("content-type") || "";
		if (
			contentType.includes("javascript") ||
			contentType.includes("text/css") ||
			contentType.includes("text/html")
		) {
			const source = await response.text();
			for (const dependency of extractStaticAssetUrls(
				source,
				new URL(assetUrl),
				contentType,
			)) {
				if (!visited.has(dependency)) queue.push(dependency);
			}
		}
	}
}

/**
 * Registers this build as installing, then saves its shell. A failed install
 * removes its own caches unless another generation still uses them (a rollback
 * shares its cache names with the earlier build it restores).
 */
async function installGeneration() {
	await updateGenerations((record) => ({
		...record,
		pending: [...withoutCurrent(record.pending), CURRENT_GENERATION],
	}));
	try {
		await warmOfflineShell();
	} catch (error) {
		const record = await updateGenerations((latest) => ({
			...latest,
			pending: withoutCurrent(latest.pending),
		}));
		await deleteUnusedGeneration(CURRENT_GENERATION, record);
		throw error;
	}
}

/**
 * Takes over from the previous build. Its pages are dropped at once (this
 * build saved its own shell during install), but its assets are retired, not
 * deleted, while any window that was open before activation remains, because
 * those pages may still lazy-load chunks this deploy no longer serves. Only
 * recorded generations are touched, so a newer build installing meanwhile
 * keeps its caches.
 */
async function activateGeneration() {
	const openWindows = await matchWindows();
	let previous = LEGACY_GENERATION;
	const record = await updateGenerations((latest) => {
		previous = latest.active ?? LEGACY_GENERATION;
		return {
			active: CURRENT_GENERATION,
			pending: withoutCurrent(latest.pending),
			retired: [...new Set([...latest.retired, previous.assets])].filter(
				(name) => name !== ASSET_CACHE,
			),
			clients: [
				...new Set([...latest.clients, ...openWindows.map(({ id }) => id)]),
			],
		};
	});
	if (!namesInUse(record).has(previous.pages)) {
		await caches.delete(previous.pages);
	}
	await self.clients.claim();
	await reclaimRetiredAssets();
}

/**
 * Deletes abandoned installs (failed, or a waiting build superseded by a newer
 * one) once no other worker is installing or waiting, and retired asset
 * generations once every page that predates them has closed. A retired cache
 * that an installing rollback reuses stays until that install settles.
 */
async function reclaimRetiredAssets() {
	let record = await readGenerations();
	// Only the active worker receives page messages. A logout purge deletes the
	// record, so re-adopt it or the next upgrade could not retire this build.
	if (!record.active) {
		record = await updateGenerations((latest) => ({
			...latest,
			active: latest.active ?? CURRENT_GENERATION,
		}));
	}
	const abandoned = withoutCurrent(record.pending);
	if (abandoned.length > 0 && !hasOtherWorker()) {
		const isAbandoned = ({ assets }) =>
			abandoned.some((generation) => generation.assets === assets);
		// Remove only what was seen as abandoned: a build that registered since
		// is a live install, and its caches must survive.
		record = await updateGenerations((latest) => ({
			...latest,
			pending: latest.pending.filter((generation) => !isAbandoned(generation)),
		}));
		if (!hasOtherWorker()) {
			for (const generation of abandoned) {
				await deleteUnusedGeneration(generation, record);
			}
		}
	}
	if (record.retired.length === 0) return;
	const open = new Set((await matchWindows()).map(({ id }) => id));
	if (record.clients.some((id) => open.has(id))) return;

	const reclaimed = [];
	record = await updateGenerations((latest) => {
		const pendingAssets = new Set(latest.pending.map(({ assets }) => assets));
		for (const name of latest.retired) {
			if (!pendingAssets.has(name) && name !== ASSET_CACHE)
				reclaimed.push(name);
		}
		const retired = latest.retired.filter((name) => !reclaimed.includes(name));
		return {
			...latest,
			retired,
			clients: retired.length ? latest.clients : [],
		};
	});
	await Promise.all(reclaimed.map((name) => caches.delete(name)));
}

function hasOtherWorker() {
	const { installing, waiting } = self.registration ?? {};
	return Boolean(installing || waiting);
}

function withoutCurrent(generations) {
	return generations.filter(({ assets }) => assets !== ASSET_CACHE);
}

function namesInUse({ active, pending, retired }) {
	const names = new Set(retired);
	for (const generation of active ? [active, ...pending] : pending) {
		names.add(generation.assets);
		names.add(generation.pages);
	}
	return names;
}

async function deleteUnusedGeneration(generation, record) {
	const inUse = namesInUse(record);
	await Promise.all(
		[generation.assets, generation.pages]
			.filter((name) => !inUse.has(name))
			.map((name) => caches.delete(name)),
	);
}

function matchWindows() {
	return self.clients.matchAll({ includeUncontrolled: true, type: "window" });
}

const NO_GENERATIONS = { active: null, pending: [], retired: [], clients: [] };

// Read fresh each time: another worker and logout also change it.
async function readGenerations() {
	const meta = await caches.open(META_CACHE);
	const record = await meta.match(GENERATIONS_KEY);
	if (!record) return NO_GENERATIONS;
	try {
		return { ...NO_GENERATIONS, ...(await record.json()) };
	} catch {
		return NO_GENERATIONS;
	}
}

async function updateGenerations(update) {
	const record = update(await readGenerations());
	const meta = await caches.open(META_CACHE);
	await meta.put(
		GENERATIONS_KEY,
		new Response(JSON.stringify(record), {
			headers: { "Content-Type": "application/json" },
		}),
	);
	return record;
}

function reply(event, message) {
	if (event.ports?.[0]) {
		event.ports[0].postMessage(message);
		return;
	}
	if (event.source && "postMessage" in event.source)
		event.source.postMessage(message);
}
