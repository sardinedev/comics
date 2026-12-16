# Data Sources

This app pulls comic/series metadata from a mix of upstream APIs and stores (indexes) normalized issue documents in Elasticsearch for fast browsing.

## Code organization (where to look)

Each data source has a dedicated module in `src/data/` that exposes multiple functions to interact with it:

- `src/data/mylar/mylar.ts`: Mylar client + Mylar-specific API helpers
- `src/data/comicvine/comicvine.ts`: Comic Vine client + Comic Vine-specific API helpers
- `src/data/elastic/elastic.ts`: Elasticsearch client + query/index helpers
- `src/util/covers.ts`: Cover image caching and serving helpers

Shared shapes live next to the clients:

- `src/util/comics.types.ts`: normalized `Issue` shape used throughout the app
- `src/data/mylar/mylar.types.ts`, `src/data/comicvine/comicvine.types.ts`: upstream response typings

## Upstream sources

### Mylar (self-hosted)

**API docs**

- https://github.com/mylar3/mylar3/wiki/API-Documentation (API documentation is sparse, it's best to read the source)
- https://github.com/mylar3/mylar3/blob/master/mylar/api.py

**What it provides**

- Your library/collection: series list and series details (including issues).
- Issue download status (`Downloaded`, `Wanted`, `Skipped`).
- Downloaded comic files (CBZ) via `downloadIssue` API.
- Series cover art via `getArt` API.

**Configuration**

- API key: `MYLAR_API_KEY`
- Base URL: `MYLAR_URL` (defaults to `http://192.168.50.190:8090`)

**Implementation**

- `src/data/mylar/mylar.ts`
- Mylar requests have a 10-second deadline that includes reading the response body. Issue archive downloads have 60 seconds.
- JSON commands require a successful HTTP status and a valid Mylar response. The client supports both `success` and `result` envelopes and the plain array returned by `getUpcoming`.
- `getComic` must return exactly one comic with the requested ID. Each issue must have a nonblank string ID and number. Structured `addComic` acknowledgements also require one matching comic and issue IDs, except for the legacy response with both lists empty.
- Sync uses the numeric prefix of an issue number for sorting, so `0`, `1.5` and `12A` become `0`, `1.5` and `12`. A label without a finite numeric prefix leaves the stored number unchanged. Missing optional metadata also leaves existing values intact. Only new documents use the defaults `0` for an unknown number and `1900-01-01` for an unknown date.
- `POST /api/library/add` returns 200 with `accepted` or `already-added` for recognized responses and 502 for upstream failures. The client sends the add command once and reports errors without including request URLs or response bodies.
- Both outcomes only mean Mylar has the series. It becomes browsable once the scheduled sync (hourly in Docker) indexes its issues, so the series page says it is waiting for the next scheduled sync. `GET /api/library/add?seriesId=` reports `{ indexed }` from Elasticsearch, and the button rechecks it when the tab becomes visible again or the connection returns.
- Series pages for unindexed series ask Mylar (`getComic`, 3-second deadline) whether it already has issues for the series, so a reload before indexing shows the waiting state instead of offering the add again. If that check fails, or Mylar has the series without issues (the sync would never index it), the button falls back to "Add to library"; adding again returns `already-added`.

### Comic Vine (public API)

**API docs**

- https://comicvine.gamespot.com/api/documentation

**What it provides**

- Extensive comic metadata: series details, issue details, character details, etc.

**Configuration**

- API key: `COMICVINE_API_KEY`
- Base URL is `https://comicvine.gamespot.com/api`.
- Requests include a `User-Agent` header.

**Implementation**

- `src/data/comicvine/comicvine.ts`

**Rate limiting**

- Support 200 requests per resource, per hour.

**Sync enrichment**

- The nightly sync (`SYNC_ENRICH_COMICVINE=true`) fetches issues one at a time, 20 seconds apart.
- A successful fetch sets `comicvine_enriched_at`, even when the issue has no character credits. Later runs never fetch that issue again. Issues enriched before this field existed are recognised by their stored `characters` array.
- A failed fetch stops the sync. Issues already processed in that series are saved first, and the failed issue stays eligible on the next run.
- Each sync reads the indexed state of a series' issues by ID, so the check has no 10,000-document limit.
- `issue_date_source` records whether `issue_date` is a ComicVine store date or a Mylar date. Later syncs keep a ComicVine date, while a Mylar date keeps following Mylar. Issues enriched before this field existed have no source and follow Mylar, because earlier syncs had already replaced their ComicVine dates.

**Failures**

- Each request has an 8 second timeout (`COMICVINE_TIMEOUT_MS`) and is never retried, so a rate limit is not made worse.
- Helpers throw `ComicvineError` with a `kind`: `timeout`, `rate-limited` (HTTP 420/429 or status 107), `not-found` (HTTP 404 or status 101) or `unavailable`. Zero matches resolve as an empty list, never as an error. Messages omit the request URL because it carries the API key.
- `GET /api/search/comicvine` answers 504 for a timeout, 503 for a rate limit and 502 otherwise, with `{ error, reason }`. `GET /api/search` answers 503 when Elasticsearch fails.
- Pages keep their other sections when Comic Vine fails: search keeps library results, New This Week keeps Recently Added, and a ComicVine-only series keeps its header. The failed section says why instead of showing an empty state. A ComicVine-only series redirects to `/series` only when Comic Vine reports it not found; an outage answers 503 with the reason. The search dialog shows each source as soon as it answers and names the source that failed.

**Images**

- Comic Vine's CDN (Cloudflare) blocks server-to-server requests with HTTP 403.
- Covers are self-hosted locally instead of hotlinking to Comic Vine.
- See [COVER_IMAGES.md](COVER_IMAGES.md) for details.

## Storage / index

### Browsing pages

Search, the series list and series details use 24 results per page. The series API defaults to 20 and caps the page size at 100. Pages start at 1. Missing, malformed, nonpositive or unsafe integer inputs use their defaults. The server renders the effective page without redirecting.

- Browsing is limited to the first 10,000 results per source. Page 417 at size 24 requests only the remaining 16 results. `total` reports the source count, while `totalPages` counts reachable pages.
- A request past the end fetches the last available page once the total is known. Empty results return page 1 with zero pages and require no second query. Library search and ComicVine use the same offset and the larger page count, so the shorter list can end first.
- The series detail query retrieves identity and reading totals across the whole series. Only a series absent from the library falls back to ComicVine.
- Changing sort or filters resets the page to 1. Links retain other query parameters, including repeated keys.

### Elasticsearch (self-hosted)

**What it stores**

- A normalized `Issue` document (see `src/util/comics.types.ts`) used by pages and API routes.
- The index name is defined as `ISSUES_INDEX` in `src/data/elastic/models/issue.model.ts`.

**Configuration**

- API key: `ELASTIC_API_KEY`
- Base URL is currently hard-coded in `src/data/elastic/elastic.ts`.

**Implementation**

- `src/data/elastic/elastic.ts`
- Mappings live in `src/data/elastic/models/`. `npx tsx src/data/elastic/init-indices.ts` creates missing indices and adds new fields to existing ones. Changing or removing a field needs `elasticReindex` in `src/data/elastic/reindex.ts`.

> Note: `src/env.d.ts` declares `ELASTIC_URL` and `ELASTIC_INDEX`, but the current implementation uses hard-coded values. The `ELASTIC_URL` is hard-coded in `src/data/elastic/elastic.ts` and the index name is defined in `src/data/elastic/models/issue.model.ts`. If you want these to be runtime-configurable, wire them through `import.meta.env`.

### Schema migrations (`elasticReindex`)

Breaking mapping changes go through `elasticReindex(name, { mappings, suffix, keepOldIndex })` in
`src/data/elastic/reindex.ts`. It copies the data into `${name}_${suffix}` and atomically points
`name` at it as an alias.

- **First migration:** `name` is a physical index. It has to be deleted for the alias to take its
  name. With `keepOldIndex: true` it is first write-blocked and cloned to `${name}_old_${suffix}`. That
  clone is a physical, read-only index, so the old data survives the swap.
- **Later migrations:** `name` is already an alias to one physical index. That index is copied from
  directly. With `keepOldIndex: true` it is kept and also gets the alias `${name}_old_${suffix}`.
  Unlike a clone backup it stays writable, so don't point writers at it. Without it, the swap
  deletes it. An alias that points to several indices is refused.
- To restore from a clone backup, remove its write block first
  (`PUT ${name}_old_${suffix}/_settings {"index.blocks.write": false}`).

**One migration at a time (migration lock)**

Each run first creates the document `comics_migration_locks/_doc/<name>` with `op_type: create`.
The document records `started_at`, `suffix` and `keep_old_index`. Elasticsearch creates it
atomically, so a second migration of the same name fails before touching any index. That closes
every overlap race between runs, for example one run deleting another's backup or leaving the
public alias on two indices. The lock is released when the run finishes, whether it succeeded or
failed.

If a run crashed, the lock stays behind and later runs report that a migration is in progress
or that a stale lock was left:

1. Confirm that no migration is running.
2. Inspect the lock: `GET comics_migration_locks/_doc/<name>`. `started_at` and `suffix` identify
   the run.
3. Check that run's leftovers: `${name}_${suffix}`, `${name}_old_${suffix}`, and any write block on
   `name`.
4. Remove the lock: `DELETE comics_migration_locks/_doc/<name>`.

The lock only serializes migrations. It does not stop the app or sync jobs from writing, so the
quiescence rules below still apply.

**Write quiescence and catch-up (required)**

The copy is a point-in-time snapshot. Writes made to `name` after the copy starts and before the
swap land only in the old index. Documents that change during the copy are skipped as version
conflicts. Matching document counts do **not** prove that concurrent updates were preserved, because
an update doesn't change the count.

1. Stop every writer for the whole migration: the app (reading progress via
   `/api/comic/[id]/progress`) and any scheduled Mylar sync.
2. Run the migration.
3. Re-run the Mylar sync to catch up library data. Reading progress is not in Mylar, so progress
   written during the migration window is lost unless writers were stopped. With `keepOldIndex`, it
   can be recovered by hand from the backup.

Only validate migrations against a disposable Elasticsearch, never the live library.

## Keeping this doc accurate over time

When code moves, the most reliable way to re-ground this document is to start from `src/data/` (clients) and `src/util/` (utilities) and follow imports.
