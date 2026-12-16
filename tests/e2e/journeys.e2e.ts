/**
 * Smoke journeys through the production build in real browsers: ClientRouter
 * navigation on the homepage, and opening, resuming and reloading a saved
 * comic offline through the registered service worker. Every upstream is a
 * local fake (see upstreams.ts / isolate-upstreams.mjs).
 */

import { COMIC_ARCHIVE_CACHE_NAME } from "@lib/offline/cache-names";
import {
	OFFLINE_DATABASE_NAME,
	OFFLINE_STORE_NAMES,
} from "@lib/offline/database";
import {
	type Browser,
	type BrowserType,
	chromium,
	type Page,
	webkit,
} from "playwright";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type App, startApp } from "./app";
import { startUpstreams, type Upstreams } from "./upstreams";

let upstreams: Upstreams;
let app: App;
const browsers: Browser[] = [];

beforeAll(async () => {
	upstreams = await startUpstreams();
	app = await startApp(upstreams);
});

afterAll(async () => {
	await Promise.all(browsers.map((browser) => browser.close()));
	await app?.stop();
	await upstreams?.close();
	// Isolation is part of the contract: nothing may reach a real service.
	if (upstreams) expect(upstreams.unhandled).toEqual([]);
	if (app) expect(app.output()).not.toContain("[e2e] blocked upstream");
});

async function signedInPage(type: BrowserType): Promise<Page> {
	let browser = browsers.find((open) => open.browserType() === type);
	if (!browser) {
		browser = await type.launch();
		browsers.push(browser);
	}
	const context = await browser.newContext({
		viewport: { width: 1280, height: 900 },
	});
	await context.addCookies([app.sessionCookie]);
	return context.newPage();
}

function activeSlide(page: Page) {
	return page
		.locator('[data-hero-dot][aria-current="true"]')
		.getAttribute("data-slide-target");
}

function readerPage(page: Page, pageNumber: number) {
	return page
		.locator(`[data-current-page="true"][data-reader-page="${pageNumber}"]`)
		.waitFor();
}

function savedProgress(issueId: string) {
	return () => upstreams.issues.get(issueId)?.current_page;
}

/** Reads one record from the app's IndexedDB database inside the page. */
function readOfflineRecord<T>(
	page: Page,
	store: keyof typeof OFFLINE_STORE_NAMES,
	issueId: string,
): Promise<T | undefined> {
	return page.evaluate(
		({ database, storeName, id }) =>
			new Promise<T | undefined>((resolve, reject) => {
				// Never create the database: the app must run its own upgrade.
				void indexedDB.databases().then((existing) => {
					if (!existing.some(({ name }) => name === database)) {
						return resolve(undefined);
					}
					const open = indexedDB.open(database);
					open.onerror = () => reject(open.error);
					open.onsuccess = () => {
						const db = open.result;
						try {
							if (!db.objectStoreNames.contains(storeName)) {
								db.close();
								return resolve(undefined);
							}
							const get = db
								.transaction(storeName)
								.objectStore(storeName)
								.get(id);
							get.onsuccess = () => {
								db.close();
								resolve(get.result);
							};
							get.onerror = () => reject(get.error);
						} catch (error) {
							db.close();
							reject(error);
						}
					};
				}, reject);
			}),
		{
			database: OFFLINE_DATABASE_NAME,
			storeName: OFFLINE_STORE_NAMES[store],
			id: issueId,
		},
	);
}

/** True once the reader has stored the archive and its record locally. */
async function isSavedOffline(page: Page, issueId: string) {
	const archive = await page.evaluate(
		async ({ cacheName, key }) =>
			Boolean(await (await caches.open(cacheName)).match(key)),
		{
			cacheName: COMIC_ARCHIVE_CACHE_NAME,
			key: `/api/comic/${issueId}/download`,
		},
	);
	return archive && Boolean(await readOfflineRecord(page, "comics", issueId));
}

/** The page the reader last stored in IndexedDB for `issueId`. */
function localProgress(page: Page, issueId: string) {
	return async () =>
		(
			await readOfflineRecord<{ currentPage: number }>(
				page,
				"progress",
				issueId,
			)
		)?.currentPage;
}

/** Waits for the worker to control the page and finish warming the offline shell. */
async function waitForOfflineReady(page: Page) {
	await page.goto(`${app.baseUrl}/`);
	await page.waitForFunction(() => navigator.serviceWorker?.controller);
	await page.locator('[role="status"][data-status="ready"]').waitFor();
}

describe("homepage navigation", () => {
	test("carousel controls work after navigating away and back", async () => {
		const page = await signedInPage(chromium);
		try {
			await page.goto(`${app.baseUrl}/`);
			await page.locator("hero-carousel").waitFor();
			await page.evaluate(() => {
				Object.assign(window, { e2eSameDocument: true });
			});

			await page
				.getByRole("navigation", { name: "Primary" })
				.getByRole("link", { name: "Series" })
				.click();
			await page.waitForURL("**/series");
			await page.getByRole("heading", { level: 1, name: "Series" }).waitFor();
			await page.locator("header a[href='/']").click();
			await page.waitForURL(`${app.baseUrl}/`);
			await page.locator("hero-carousel").waitFor();

			// Still the same document, so this was a ClientRouter swap, not a reload.
			expect(await page.evaluate(() => "e2eSameDocument" in window)).toBe(true);
			expect(await activeSlide(page)).toBe("0");

			await page.getByRole("button", { name: "Next slide" }).click();
			await expect.poll(() => activeSlide(page)).toBe("1");
			await page.getByRole("button", { name: "Go to slide 3" }).click();
			await expect.poll(() => activeSlide(page)).toBe("2");
			await page.getByRole("button", { name: "Previous slide" }).click();
			await expect.poll(() => activeSlide(page)).toBe("1");
		} finally {
			await page.context().close();
		}
	});
});

describe.each([
	{ name: "chromium", type: chromium, issueId: "e2e-1" },
	{ name: "webkit", type: webkit, issueId: "e2e-2" },
])("$name reader", ({ type, issueId }) => {
	test("opens, resumes and reloads a saved comic offline", async () => {
		const page = await signedInPage(type);
		const reader = `${app.baseUrl}/comic/${issueId}/read`;
		try {
			await waitForOfflineReady(page);

			// Opening the reader resumes from the server and saves the comic.
			await page.goto(reader);
			await readerPage(page, 3);
			await page.keyboard.press("ArrowRight");
			await readerPage(page, 4);
			await expect.poll(savedProgress(issueId)).toBe(4);
			await expect.poll(() => isSavedOffline(page, issueId)).toBe(true);

			await page.context().setOffline(true);
			await page.reload();
			await readerPage(page, 4);
			expect(
				await page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
			).toBe(true);

			// Progress made offline survives another offline reload...
			await page.keyboard.press("ArrowRight");
			await readerPage(page, 5);
			await expect.poll(localProgress(page, issueId)).toBe(5);
			await page.reload();
			await readerPage(page, 5);
			expect(savedProgress(issueId)()).toBe(4);

			// ...and syncs once the browser is back online.
			await page.context().setOffline(false);
			await expect.poll(savedProgress(issueId), { timeout: 20_000 }).toBe(5);
		} finally {
			await page.context().close();
		}
	});
});
