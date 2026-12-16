/** Cache bucket containing downloaded comic archives and their metadata. */
export const COMIC_ARCHIVE_CACHE_NAME = "comic-reader-v2";

/** Cache bucket for downloaded covers, shared with the service worker. */
export const OFFLINE_COVER_CACHE_NAME = "comics-offline-covers-v1";

/**
 * The service worker keeps one page and one asset bucket per build, named
 * `<prefix><build id>`. An upgrade reclaims older generations; covers and
 * archives are not generations and survive every upgrade. Mirrors the
 * prefixes in public/sw.js; tests/pwa-worker.test.ts fails if they drift.
 */
export const OFFLINE_ASSET_CACHE_PREFIX = "comics-offline-assets-";
export const OFFLINE_DOCUMENT_CACHE_PREFIX = "comics-offline-pages-";

/**
 * Prefixes of every cache bucket this app owns, including every shell generation
 * and the worker's metadata bucket. Logout purges all of them.
 */
export const OFFLINE_CACHE_PREFIXES = [
	"comic-reader-",
	"comics-offline-",
] as const;
