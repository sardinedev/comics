import * as fs from "node:fs/promises";
import * as path from "node:path";
import { mylarDownloadIssue } from "@data/mylar/mylar";
import { env } from "@lib/env";
import sharp from "sharp";
import { rgbaToThumbHash } from "thumbhash";
import { archiveType, readComicPages, UNSUPPORTED_RAR } from "./comicArchive";

const COVERS_DIR = path.resolve(env("COVERS_DIR") ?? "data/covers");

/**
 * Returns the local file path for a cached cover.
 * @param issueId The issue ID
 * @returns Absolute file path
 */
export function getCoverFilePath(issueId: string): string {
	return path.join(COVERS_DIR, `${issueId}.jpg`);
}

/**
 * Returns the local URL path for serving a cover.
 * @param issueId The issue ID
 * @returns URL path like "/covers/12345.jpg"
 */
export function getCoverUrl(issueId: string): string {
	return `/covers/${issueId}.jpg`;
}

/**
 * Checks if a cover file exists on disk.
 * @param issueId The issue ID
 * @returns true if the cover file exists
 */
export async function coverExists(issueId: string): Promise<boolean> {
	try {
		await fs.access(getCoverFilePath(issueId));
		return true;
	} catch {
		return false;
	}
}

/**
 * Ensures the covers directory exists.
 */
async function ensureCoversDir(): Promise<void> {
	await fs.mkdir(COVERS_DIR, { recursive: true });
}

/**
 * Saves cover bytes to disk.
 * @param issueId The issue ID
 * @param data The image data
 */
async function saveCover(issueId: string, data: Uint8Array): Promise<void> {
	await ensureCoversDir();
	const filePath = getCoverFilePath(issueId);
	await fs.writeFile(filePath, data);
}

/**
 * Reads a cached cover from disk.
 * @param issueId The issue ID
 * @returns Uint8Array or null if not found
 */
export async function readCover(issueId: string): Promise<Uint8Array | null> {
	try {
		const filePath = getCoverFilePath(issueId);
		const buffer = await fs.readFile(filePath);
		return new Uint8Array(buffer);
	} catch {
		return null;
	}
}

/**
 * Result type for cover caching operations with detailed error info.
 */
export type CoverCacheResult =
	| {
			success: true;
			url: string;
			source: "cached" | "cbz" | "series-art";
	  }
	| {
			success: false;
			reason: string;
	  };

/** Use the same first page as the reader, falling back to remote art on failure. */
export async function extractCoverFromCbz(
	archiveData: Uint8Array,
): Promise<Uint8Array | null> {
	try {
		const [cover] = await readComicPages(archiveData);
		return cover[1];
	} catch (error) {
		console.error("Error extracting cover from CBZ:", error);
		return null;
	}
}

/**
 * Extracts and caches a cover from a downloaded issue's CBZ file.
 * Downloads the issue from Mylar, extracts the first page, and caches it.
 *
 * @param issueId The ComicVine issue ID
 * @returns Result object with success/failure and reason
 */
export async function extractCoverFromDownloadedIssue(
	issueId: string,
): Promise<CoverCacheResult> {
	// Check if already cached
	if (await coverExists(issueId)) {
		return { success: true, url: getCoverUrl(issueId), source: "cached" };
	}

	// Download the archive from Mylar
	console.info(
		`Downloading issue ${issueId} from Mylar for cover extraction...`,
	);
	const archiveData = await mylarDownloadIssue(issueId);

	if (!archiveData) {
		return {
			success: false,
			reason:
				"Failed to download issue from Mylar (not downloaded or not found)",
		};
	}

	if (archiveType(archiveData) === "rar") {
		return { success: false, reason: UNSUPPORTED_RAR };
	}

	// Extract the cover
	const coverData = await extractCoverFromCbz(archiveData);

	if (!coverData) {
		return {
			success: false,
			reason: "Failed to extract cover image from CBZ archive",
		};
	}

	// Save to cache
	try {
		await saveCover(issueId, coverData);
		console.info(`Cached cover for issue ${issueId} (extracted from CBZ)`);
		return { success: true, url: getCoverUrl(issueId), source: "cbz" };
	} catch (error) {
		return {
			success: false,
			reason: `Failed to save cover to disk: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/**
 * Generates a ThumbHash placeholder for a cached cover image.
 * Resizes the image to fit within 100x100 (preserving aspect ratio),
 * then encodes to a compact base64 hash for use as a loading placeholder.
 *
 * @param issueId The ComicVine issue ID
 * @returns Base64 thumbhash string, or null if generation fails
 */
export async function generateThumbHash(
	issueId: string,
): Promise<string | null> {
	try {
		const filePath = getCoverFilePath(issueId);
		const { data, info } = await sharp(filePath)
			.resize(100, 100, { fit: "inside" })
			.raw()
			.ensureAlpha()
			.toBuffer({ resolveWithObject: true });

		const hash = rgbaToThumbHash(info.width, info.height, new Uint8Array(data));
		return Buffer.from(hash).toString("base64");
	} catch {
		return null;
	}
}

/**
 * Ensures a cover is cached locally for a downloaded issue.
 * For downloaded issues, extracts from CBZ.
 * Returns null if caching fails (caller should fall back to ComicVine URL).
 *
 * @param issueId The ComicVine issue ID
 * @returns The local cover URL path, or null if not available
 */
export async function ensureCoverCached(
	issueId: string,
): Promise<string | null> {
	if (await coverExists(issueId)) {
		return getCoverUrl(issueId);
	}

	// Try to extract from CBZ
	const result = await extractCoverFromDownloadedIssue(issueId);
	if (result.success) {
		return result.url;
	}

	console.warn(`Failed to cache cover for issue ${issueId}: ${result.reason}`);
	return null;
}
