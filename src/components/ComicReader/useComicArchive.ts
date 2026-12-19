import type { ComicCacheMetadataInput } from "@components/ComicCache/comicCache.utils";
import { isQuotaExceededError } from "@lib/offline/storage";
import {
	batch,
	type ReadonlySignal,
	useComputed,
	useSignal,
} from "@preact/signals";
import { useCallback, useEffect, useRef } from "preact/hooks";
import { downloadCbz, extractPages } from "./comicReader.utils";

export type ComicArchivePhase = "downloading" | "extracting" | "ready";

export type UseComicArchiveOptions = {
	issueId: string;
	cacheMetadata?: ComicCacheMetadataInput;
	/**
	 * Resolves the one-based page to open at. It runs alongside the download,
	 * and a rejection fails the load. Its identity is a load dependency, so
	 * memoize it on the inputs it reads.
	 */
	resolveStartPage: () => Promise<number>;
	/**
	 * Called with the page URLs and the resolved start page once the pages are
	 * published, before the reader leaves the loading state. It is never
	 * called for a superseded load.
	 */
	onReady: (pages: string[], startPage: number) => void;
};

export type ComicArchive = {
	/** Object URLs for the pages, in reading order. Owned and revoked by the hook. */
	pages: ReadonlySignal<string[]>;
	phase: ReadonlySignal<ComicArchivePhase>;
	/** Download progress as a ratio in `[0, 1]`. */
	downloadProgress: ReadonlySignal<number>;
	isLoading: ReadonlySignal<boolean>;
	/** Why the comic couldn't be opened. */
	error: ReadonlySignal<string | null>;
	/** Why the comic couldn't be saved for offline reading; reading continues. */
	saveError: ReadonlySignal<string | null>;
	dismissSaveError: () => void;
};

/**
 * Downloads and extracts an issue's archive, and owns the page object URLs.
 *
 * A new issue (or a new `cacheMetadata`/`resolveStartPage`) starts a fresh
 * load. The previous load's URLs are revoked, and its late results, progress
 * and errors are ignored. Unmounting revokes every URL the hook created.
 */
export function useComicArchive({
	issueId,
	cacheMetadata,
	resolveStartPage,
	onReady,
}: UseComicArchiveOptions): ComicArchive {
	const pages = useSignal<string[]>([]);
	const phase = useSignal<ComicArchivePhase>("downloading");
	const downloadProgress = useSignal(0);
	const error = useSignal<string | null>(null);
	const saveError = useSignal<string | null>(null);
	/** Loading until the pages are ready or the load has failed. */
	const isLoading = useComputed(
		() => phase.value !== "ready" && error.value === null,
	);

	const dismissSaveError = useCallback(() => {
		saveError.value = null;
	}, []);

	// The latest callback, so a re-render doesn't restart the load.
	const onReadyRef = useRef(onReady);
	onReadyRef.current = onReady;

	useEffect(() => {
		let cancelled = false;
		let createdUrls: string[] = [];

		// A replaced load must not leave the previous comic's revoked pages on screen.
		batch(() => {
			pages.value = [];
			phase.value = "downloading";
			downloadProgress.value = 0;
			error.value = null;
			saveError.value = null;
		});

		(async () => {
			try {
				const [cbz, startPage] = await Promise.all([
					downloadCbz(
						issueId,
						(ratio) => {
							if (cancelled) return;
							downloadProgress.value = ratio;
						},
						cacheMetadata,
						{
							onSaveError: (saveFailure) => {
								if (cancelled) return;
								saveError.value = isQuotaExceededError(saveFailure)
									? "Storage is full, so this comic wasn’t saved for offline reading. Free space on the Cache page."
									: "This comic couldn’t be saved for offline reading.";
							},
						},
					),
					resolveStartPage(),
				]);
				if (cancelled) return;

				phase.value = "extracting";
				const urls = await extractPages(cbz);
				if (cancelled) {
					for (const url of urls) URL.revokeObjectURL(url);
					return;
				}

				createdUrls = urls;
				pages.value = urls;
				onReadyRef.current(urls, startPage);
				phase.value = "ready";
			} catch (err) {
				if (cancelled) return;
				error.value =
					err instanceof Error ? err.message : "Failed to load comic";
			}
		})();

		return () => {
			cancelled = true;
			for (const url of createdUrls) URL.revokeObjectURL(url);
		};
	}, [issueId, cacheMetadata, resolveStartPage]);

	return {
		pages,
		phase,
		downloadProgress,
		isLoading,
		error,
		saveError,
		dismissSaveError,
	};
}
