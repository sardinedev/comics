import {
	COMIC_CACHE_NAME,
	getComicMetadataUrl,
} from "@components/ComicCache/comicCache.utils";
import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("@lib/offline/database", () => ({
	offlineComics: {
		get: vi.fn(async () => undefined),
		put: vi.fn(async () => undefined),
		delete: vi.fn(async () => undefined),
	},
}));

import {
	downloadCbz,
	extractPages,
	getMimeType,
	isImageFile,
} from "./comicReader.utils";

/** Build a small in-memory CBZ archive containing fake "image" files. */
function buildCbz(files: Record<string, Uint8Array>): Uint8Array {
	return zipSync(files);
}

const PNG_BYTES = new Uint8Array([
	// 8-byte PNG signature followed by junk — enough for our tests, which
	// never decode the image, only check that the blob URL exists.
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03,
]);

describe("isImageFile", () => {
	test.each([
		["page.jpg", true],
		["page.JPEG", true],
		["page.png", true],
		["page.webp", true],
		["page.gif", true],
		["page.txt", false],
		["page", false],
		["", false],
	])("isImageFile(%j) === %s", (name, expected) => {
		expect(isImageFile(name)).toBe(expected);
	});
});

describe("getMimeType", () => {
	test.each([
		["page.png", "image/png"],
		["page.webp", "image/webp"],
		["page.gif", "image/gif"],
		["page.jpg", "image/jpeg"],
		["page.jpeg", "image/jpeg"],
		["unknown", "image/jpeg"],
	])("getMimeType(%j) === %j", (name, expected) => {
		expect(getMimeType(name)).toBe(expected);
	});
});

describe("extractPages", () => {
	test("orders page bytes naturally across nested folders, mixed case and padding", async () => {
		const cbz = buildCbz({
			"Part10/001.png": Uint8Array.of(4),
			"./Part2/./10.JPG": Uint8Array.of(3),
			"part2/2.Jpeg": Uint8Array.of(2),
			"Part2/001.webp": Uint8Array.of(1),
			"1/__MACOSX/preview.jpg": PNG_BYTES,
			"1/.thumbnails/preview.jpg": PNG_BYTES,
			"1\\._001.JPG": PNG_BYTES,
		});

		const urls = await extractPages(cbz);
		try {
			const pages = await Promise.all(
				urls.map(async (url) => {
					const response = await fetch(url);
					return new Uint8Array(await response.arrayBuffer())[0];
				}),
			);
			expect(pages).toEqual([1, 2, 3, 4]);
		} finally {
			urls.forEach(URL.revokeObjectURL);
		}
	});

	test("explains how to replace an unsupported cached RAR", async () => {
		const rar = Uint8Array.of(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0);
		await expect(extractPages(rar)).rejects.toThrow(
			/CBR.*RAR.*CBZ.*ZIP.*delete.*Downloads.*download.*again/i,
		);
	});

	test("identifies a broken ZIP as corrupt", async () => {
		const zip = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);
		await expect(extractPages(zip)).rejects.toThrow(/CBZ.*corrupt/i);
	});

	test("returns blob URLs sorted by filename", async () => {
		const cbz = buildCbz({
			"002.png": PNG_BYTES,
			"001.png": PNG_BYTES,
			"003.png": PNG_BYTES,
		});

		const urls = await extractPages(cbz);

		expect(urls).toHaveLength(3);
		for (const url of urls) {
			expect(url.startsWith("blob:")).toBe(true);
		}
		// Cleanup
		urls.forEach(URL.revokeObjectURL);
	});

	test("filters out non-image entries and __MACOSX metadata", async () => {
		const cbz = buildCbz({
			"001.png": PNG_BYTES,
			"ComicInfo.xml": new TextEncoder().encode("<xml/>"),
			"__MACOSX/._001.png": PNG_BYTES,
		});

		const urls = await extractPages(cbz);

		expect(urls).toHaveLength(1);
		urls.forEach(URL.revokeObjectURL);
	});

	test("rejects when archive contains no images", async () => {
		const cbz = buildCbz({
			"ComicInfo.xml": new TextEncoder().encode("<xml/>"),
		});

		await expect(extractPages(cbz)).rejects.toThrow(/no pages/i);
	});

	test("rejects on corrupt archive", async () => {
		const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
		await expect(extractPages(garbage)).rejects.toThrow(/corrupt|unreadable/i);
	});
});

describe("downloadCbz", () => {
	// Scope cache writes to a unique URL per test so they don't bleed across
	// runs in the shared comic bundle Cache Storage buckets.
	const issueId = `test-${crypto.randomUUID()}`;
	const cbz = buildCbz({ "001.png": PNG_BYTES });

	let fetchSpy: ReturnType<typeof vi.spyOn>;
	const metadataFor = (id: string) => ({
		issueId: id,
		seriesId: "series-test",
		seriesName: "Test Series",
		issueNumber: 1,
		previousIssue: null,
		nextIssue: null,
	});

	beforeEach(() => {
		fetchSpy = vi.spyOn(globalThis, "fetch");
	});

	afterEach(async () => {
		fetchSpy.mockRestore();
		// Clear any cache entries we wrote across all variants of this test's URL.
		if (typeof caches !== "undefined") {
			const cache = await caches.open(COMIC_CACHE_NAME);
			for (const id of [issueId, `${issueId}-err`, `${issueId}-no-len`]) {
				await cache.delete(`/api/comic/${id}/download`);
				await cache.delete(getComicMetadataUrl(id));
			}
		}
	});

	test("fetches, reports progress, and caches on miss", async () => {
		const totalLength = cbz.byteLength;
		fetchSpy.mockResolvedValueOnce(
			new Response(cbz.buffer as ArrayBuffer, {
				status: 200,
				headers: { "Content-Length": String(totalLength) },
			}),
		);

		const progress: number[] = [];
		const out = await downloadCbz(
			issueId,
			(r) => progress.push(r),
			metadataFor(issueId),
		);

		expect(out).toEqual(cbz);
		expect(fetchSpy).toHaveBeenCalledWith(`/api/comic/${issueId}/download`, {
			cache: "no-store",
		});
		expect(progress.at(-1)).toBeCloseTo(1, 5);

		// Second call should hit the cache (no new fetch) and jump to 100%.
		const hitProgress: number[] = [];
		const out2 = await downloadCbz(issueId, (r) => hitProgress.push(r));
		expect(out2).toEqual(cbz);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(hitProgress).toEqual([1]);
	});

	test("succeeds without Content-Length (skips progress updates)", async () => {
		// Stream a body with no Content-Length header. The reader should still
		// collect the full archive; only the progress callback should be skipped.
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(cbz);
				controller.close();
			},
		});
		fetchSpy.mockResolvedValueOnce(new Response(stream, { status: 200 }));

		const progress: number[] = [];
		const noLengthId = `${issueId}-no-len`;
		const out = await downloadCbz(
			noLengthId,
			(r) => progress.push(r),
			metadataFor(noLengthId),
		);

		expect(out).toEqual(cbz);
		expect(progress).toEqual([]);
	});

	test("throws when the response is not OK", async () => {
		fetchSpy.mockResolvedValueOnce(
			new Response(JSON.stringify({ error: "boom" }), {
				status: 500,
				headers: { "Content-Type": "application/json" },
			}),
		);

		const errorId = `${issueId}-err`;
		await expect(
			downloadCbz(errorId, () => {}, metadataFor(errorId)),
		).rejects.toThrow("boom");
	});
});
