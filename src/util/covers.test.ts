import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { extractPages } from "@components/ComicReader/comicReader.utils";
import { zipSync } from "fflate";
import { afterEach, describe, expect, test, vi } from "vitest";
import { extractCoverFromCbz } from "./covers";

vi.mock("@data/mylar/mylar", () => ({
	mylarDownloadIssue: vi.fn(),
}));

// Minimal magic-number fixtures: JPG_BYTES starts with JPEG SOI (0xFF,0xD8),
// PNG_BYTES starts with the PNG signature header (0x89, "PNG", CR, LF, SUB, LF).
// These are byte-signature stubs only, not complete valid image files.
const JPG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00]);
const PNG_BYTES = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01,
]);

function buildCbz(files: Record<string, Uint8Array>): Uint8Array {
	return zipSync(files);
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetModules();
});

describe("extractCoverFromCbz", () => {
	test("returns the first padded page", async () => {
		const cbz = buildCbz({
			"002.png": PNG_BYTES,
			"001.jpg": JPG_BYTES,
		});

		await expect(extractCoverFromCbz(cbz)).resolves.toEqual(JPG_BYTES);
	});

	test("breaks numeric and case ties consistently regardless of entry order", async () => {
		const entries: [string, Uint8Array][] = [
			["page2.jpg", PNG_BYTES],
			["page02.jpg", PNG_BYTES],
			["Page02.jpg", JPG_BYTES],
		];
		for (const order of [entries, entries.toReversed()]) {
			const cbz = buildCbz(Object.fromEntries(order));
			await expect(extractCoverFromCbz(cbz)).resolves.toEqual(JPG_BYTES);
		}
	});

	test("uses the reader's first page as the cover even for nested, unpadded names", async () => {
		const cbz = buildCbz({
			"Chapter 10/1.png": PNG_BYTES,
			"chapter 2/10.png": PNG_BYTES,
			"chapter 2/._1.png": PNG_BYTES,
			"chapter 2/2.JPG": JPG_BYTES,
		});

		const urls = await extractPages(cbz);
		try {
			const firstPage = new Uint8Array(
				await (await fetch(urls[0])).arrayBuffer(),
			);
			expect(firstPage).toEqual(JPG_BYTES);
			await expect(extractCoverFromCbz(cbz)).resolves.toEqual(firstPage);
		} finally {
			urls.forEach(URL.revokeObjectURL);
		}
	});

	test("ignores metadata and non-image entries", async () => {
		const cbz = buildCbz({
			"ComicInfo.xml": new TextEncoder().encode("<xml/>"),
			"__MACOSX/._001.png": JPG_BYTES,
			"001.png": PNG_BYTES,
		});

		await expect(extractCoverFromCbz(cbz)).resolves.toEqual(PNG_BYTES);
	});

	test("returns null when the archive has no image files", async () => {
		const cbz = buildCbz({
			"ComicInfo.xml": new TextEncoder().encode("<xml/>"),
		});

		await expect(extractCoverFromCbz(cbz)).resolves.toBeNull();
	});

	test.each([
		[0x52, 0x61, 0x72, 0x21],
		[0x50, 0x4b, 0x03, 0x04],
		[1, 2, 3, 4],
	])(
		"returns null for unsupported or corrupt archives (%i)",
		async (...bytes) => {
			await expect(
				extractCoverFromCbz(new Uint8Array(bytes)),
			).resolves.toBeNull();
		},
	);
});

describe("configured covers directory", () => {
	test.each(["relative", "absolute"])(
		"reads and writes covers with a %s COVERS_DIR",
		async (directoryType) => {
			const coversDir = await fs.mkdtemp(
				path.join(os.tmpdir(), "comics-covers-"),
			);
			const configuredDir =
				directoryType === "absolute"
					? coversDir
					: path.relative(process.cwd(), coversDir);
			vi.stubEnv("COVERS_DIR", configuredDir);
			vi.resetModules();

			const covers = await import("./covers");
			const mylar = await import("@data/mylar/mylar");
			const cbz = buildCbz({ "001.jpg": JPG_BYTES });
			vi.mocked(mylar.mylarDownloadIssue).mockResolvedValue(cbz);
			vi.mocked(mylar.mylarDownloadIssue).mockClear();

			expect(covers.getCoverFilePath("123")).toBe(
				path.join(coversDir, "123.jpg"),
			);
			await expect(covers.coverExists("123")).resolves.toBe(false);
			await expect(covers.readCover("123")).resolves.toBeNull();

			await expect(
				covers.extractCoverFromDownloadedIssue("123"),
			).resolves.toEqual({
				success: true,
				url: "/covers/123.jpg",
				source: "cbz",
			});
			await expect(covers.readCover("123")).resolves.toEqual(JPG_BYTES);
			await expect(covers.coverExists("123")).resolves.toBe(true);

			await expect(
				covers.extractCoverFromDownloadedIssue("123"),
			).resolves.toEqual({
				success: true,
				url: "/covers/123.jpg",
				source: "cached",
			});
			expect(mylar.mylarDownloadIssue).toHaveBeenCalledTimes(1);
			await fs.rm(coversDir, { recursive: true, force: true });
		},
	);
});
