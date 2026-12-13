# Cover images

Cover images use a hybrid approach based on whether an issue has been downloaded:

### Downloaded issues (extracted from CBZ)

For issues with `status: "Downloaded"`:

1. The reader and cover extractor use the same first page from the CBZ archive.
2. That image is extracted from the CBZ via Mylar's `downloadIssue` API and cached under `COVERS_DIR` using a stable filename (e.g. `{issueId}.jpg`).
3. Elasticsearch stores this cover filename (relative path like `{issueId}.jpg`) in the normalized `Issue` document (not the original CBZ location).
4. The `/covers/[...path]` route reads from `COVERS_DIR` and serves the cached image for downloaded issues.
5. UI components build cover `src` URLs pointing at `/covers/...` when an issue is marked as downloaded.
6. Astro's `<Image>` component handles resizing and format conversion on-demand.

### Page order and supported archives

The reader supports CBZ (ZIP) archives containing JPEG, PNG, WebP or GIF images. It ignores non-image entries, hidden files and directories, and `__MACOSX` folders at any depth. Full paths sort in natural order without regard to case, so `Part2/2.JPG` precedes `Part2/10.jpg` and `Part10/001.jpg`. When paths differ only by case or number padding, the original path breaks the tie. Existing cached covers stay in place until regenerated.

CBR (RAR) archives are unsupported. In Mylar, convert this issue to CBZ (ZIP) or replace it with a CBZ copy. If you have a saved copy, delete it in Downloads, then download the issue again. Renaming the extension does not convert the archive. The download endpoint returns HTTP 415 for RAR. If a ZIP is corrupt, remove any saved copy and download it again. Cover extraction falls back to remote artwork when it cannot read a page.

### Non-downloaded issues (ComicVine direct)

For issues with `status: "Wanted"` or `"Skipped"`:

1. Elasticsearch stores the original ComicVine URL.
2. Browser fetches directly from ComicVine (CDN allows browser requests).
3. No server-side caching (since we can't reliably fetch from ComicVine server-side).

### Configuration

- `COVERS_DIR`: Local directory for cached covers (default: `data/covers`)

### Implementation

- `src/util/comicArchive.ts` selects and orders pages for both the reader and cover extractor.
- `src/util/covers.ts` extracts and caches covers.
- `src/pages/covers/[...path].ts`: Route handler for serving covers

### Dependencies

- `fflate` extracts CBZ files asynchronously.
