import {
	type ComicCacheMetadataInput,
	type DownloadIssueOptions,
	downloadIssueToCache,
} from "@components/ComicCache/comicCache.utils";
import { getMimeType, readComicPages } from "@util/comicArchive";

export { getMimeType, isImageFile } from "@util/comicArchive";

/**
 * Downloads the CBZ archive for an issue, with progress reporting and
 * transparent caching for offline reading.
 *
 * Behavior:
 * - Returns the cached archive immediately on cache hit (progress jumps to 1).
 * - On cache miss, streams the response body to report download progress,
 *   then stores the archive in the cache for future offline reads. A failed
 *   save or storage check (for example, storage is full or IndexedDB is
 *   denied) goes to `options.onSaveError` and never blocks reading.
 * - Falls back to {@link Response.arrayBuffer} when the response has no
 *   readable stream body.
 *
 * @param issueId - Elasticsearch issue id used to build the download URL.
 * @param onProgress - Called with a ratio in `[0, 1]` as bytes are received.
 * @param metadata - Optional cache sidecar data written when the archive is stored.
 * @param options - `onSaveError` receives a failed save instead of rejecting.
 * @returns The full CBZ archive bytes.
 * @throws If the network response is not OK or the body cannot be read.
 */
export async function downloadCbz(
	issueId: string,
	onProgress: (ratio: number) => void,
	metadata?: ComicCacheMetadataInput,
	options?: DownloadIssueOptions,
): Promise<Uint8Array> {
	return downloadIssueToCache(issueId, onProgress, metadata, options);
}

/** Create object URLs in reading order. The caller revokes them on cleanup. */
export async function extractPages(cbz: Uint8Array): Promise<string[]> {
	const pages = await readComicPages(cbz);
	return pages.map(([name, data]) => {
		// fflate types its output as ArrayBufferLike, but returns ordinary buffers.
		const blob = new Blob([data as BlobPart], { type: getMimeType(name) });
		return URL.createObjectURL(blob);
	});
}
