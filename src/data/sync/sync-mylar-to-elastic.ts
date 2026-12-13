import { syncMylarToElastic } from "./mylar-to-elastic";
import { runScheduledSync } from "./scheduled-sync";
import { DEFAULT_SYNC_LOCK_FILE } from "./sync-lock";

const enrichFromComicVine =
	(process.env.SYNC_ENRICH_COMICVINE ?? "false") === "true";
const cacheCovers = (process.env.SYNC_CACHE_COVERS ?? "true") === "true";
const seriesLimit = process.env.SYNC_SERIES_LIMIT
	? Number(process.env.SYNC_SERIES_LIMIT)
	: undefined;

const outcome = await runScheduledSync({
	mode: enrichFromComicVine ? "full" : "fast",
	lockPath: process.env.SYNC_LOCK_FILE || DEFAULT_SYNC_LOCK_FILE,
	run: () =>
		syncMylarToElastic({
			enrichFromComicVine,
			cacheCovers,
			seriesLimit,
			refresh: "wait_for",
		}),
});

if (outcome === "failed") process.exitCode = 1;
