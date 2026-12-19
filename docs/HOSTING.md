# Hosting

The webapp is built as a docker container and deployed to a private VPS. The following services are used by the webapp and hosted in the same VPS:

- Elasticsearch: for storing and indexing comic issue data.
- Mylar: for managing the comic book collection and tracking issues.

The app also talks to Comic Vine (public API) for weekly releases and as a fallback for issue details.

## Runtime dependencies

- **Elasticsearch**: required for most browsing pages (series listing, issue pages when the issue is in the library).
- **Mylar**: required for sync/seed flows, adding series to your library, and downloading cover artwork.
- **Comic Vine**: required for `/new` (weekly comics) and as a fallback when an issue is not found in Elasticsearch.

## Persistent storage

The app stores cover images in `COVERS_DIR` (default: `data/covers`, resolved relative to the app directory). In Docker, `COVERS_DIR` is `/app/data/covers`; this directory must be persisted across container replacements.

### Docker volume configuration

The `docker-compose.yml` includes a named volume for covers:

```yaml
volumes:
  - covers_data:/app/data/covers
```

Keep the volume destination aligned with `COVERS_DIR` when using a custom path.

### TrueNAS / host path

For TrueNAS or other setups where you want a host-mounted path:

```yaml
volumes:
  - /mnt/pool/appdata/comics/covers:/app/data/covers
```

Create the directory first:

```bash
mkdir -p /mnt/pool/appdata/comics/covers
```

## Networking

- The web container must be able to reach Mylar and Elasticsearch over the VPS network.
- If Elasticsearch/Mylar are bound to localhost, ensure the container can still connect (e.g. host networking, bridge + proper bind address, or putting services on the same Docker network).
- If you put Cloudflare in front of the webapp, confirm your origin (the VPS) only exposes the ports you intend.

## Deployment

This repo includes a `Dockerfile` and a minimal `docker-compose.yml` for running the Astro server container.

The `Dockerfile` is a multi-stage build on the Node version pinned in `package.json` `engines` and `.nvmrc`:

- **build**: `npm ci` from `package-lock.json` (manifests are copied first, so the dependency layer stays cached until they change), then `npm run build`.
- **runtime**: `npm ci --omit=dev` from the same lockfile, plus `dist/` from the build stage. It contains no sources and none of the dev tools (TypeScript, Vitest, Biome, Playwright). The entrypoint starts cron for the bundled sync (`dist/sync/sync-mylar-to-elastic.mjs`) and the web server (`dist/server/entry.mjs`).

`.env*` files are excluded from the build context, because Astro would inline their values into `dist/`. Pass configuration as container env vars at runtime instead.

`docker-compose.yml` runs the built image as it runs in production. It has no source bind mounts, because the runtime image only serves the built `dist/`. For development, use `npm run dev`.

Typical lifecycle:

- Build an image from the repo.
- Run the container with the required env vars.
- On updates: rebuild/pull the new image and restart the container.
- For debugging: check container logs and verify connectivity to Mylar/Elasticsearch from inside the container.

## Scheduled sync

`docker-entrypoint.sh` starts `crond` inside the container with two jobs that run `dist/sync/sync-mylar-to-elastic.mjs`:

| Job  | Schedule                                 | What it does                            |
| ---- | ---------------------------------------- | --------------------------------------- |
| fast | hourly except 03:00 (`0 0-2,4-23 * * *`) | Mylar → Elasticsearch, covers cached    |
| full | 03:00 (`0 3 * * *`)                      | Same as fast, plus ComicVine enrichment |

### Single-flight policy

Only one sync runs at a time. Before doing any work, each launch takes a lock by listening on loopback port `47321` inside the container (`SYNC_LOCK_PORT` overrides it). Only one process can listen on a port at once:

- **fast** skips straight away if another sync holds the lock. The next hourly run syncs the library again.
- **full** waits up to 30 minutes for the running sync to finish (for example a 02:00 fast sync that overran), so the nightly enrichment isn't lost. If the lock is still held after that, it skips.
- There is no fast sync at 03:00: the full sync does the same work, and the two would otherwise collide every night.
- The lock is released when the sync finishes, whether it succeeded or failed.
- If a sync process is killed or crashes, the kernel closes its port, so there is no stale lock to clean up. A sync that hangs keeps the lock until it exits; the skipped/waiting lines name its PID and start time.
- Manual runs inside the container (`docker exec … node dist/sync/sync-mylar-to-elastic.mjs`) share the same lock.

### Logs

Sync output goes to the container's stdout/stderr, so `docker logs <container>` shows it. Each launch logs one line per event:

```text
[sync] mode=full event=waiting wait_ms=1800000 holder_pid=812 holder_mode=fast holder_started_at=…
[sync] mode=fast event=skipped reason=lock-held holder_pid=812 holder_mode=full holder_started_at=…   (stderr)
[sync] mode=fast event=started pid=812
[sync] mode=fast event=completed duration_ms=41250 stats={"seriesSeen":…,"issuesUpserted":…}
[sync] mode=fast event=failed duration_ms=1200 MylarRequestError: …   (stderr, exit code 1)
```

`event=failed reason=lock-error` means the lock port couldn't be opened for a reason other than another sync holding it. `holder=unknown` in a skipped line means something other than a sync is using the port. To find sync activity, filter on the prefix: `docker logs <container> 2>&1 | grep '\[sync\]'`.

## CDN

The webapp uses Cloudflare as a CDN to cache static assets.

## Offline app updates

`npm run build` stamps `dist/client/sw.js` with a build id, which is a hash of the path and contents of every file in `dist/client`, icons and manifest included. Rebuilding the same code gives the same id, so the service worker only updates when the shipped client output changes. Each build keeps its own page cache (`comics-offline-pages-<id>`) and asset cache (`comics-offline-assets-<id>`).

After a deploy:

1. **Install.** Browsers fetch the changed worker. The new worker saves the saved-library page, the reader shell and every chunk they need into its own caches. If any of these fail, the install fails and the running build stays in place.
2. **Waiting.** The new worker waits while the app is open. Nothing reloads mid-read.
3. **Next launch.** The next time the app is opened, the waiting worker activates and the page reloads once. Pages from the previous build are dropped right away. The previous build's assets stay until every window that was open at activation has closed, so a reader left open in another tab can still load its chunks. Builds that never activated, because their install failed or a newer build replaced them while they were waiting, are deleted once no other worker is installing or waiting. A rollback reuses its earlier cache names, so the restored build's cache is never reclaimed while it is in use.

Downloaded archives (`comic-reader-*`), downloaded covers (`comics-offline-covers-v1`) and queued reading progress (IndexedDB) are never touched by an update. Only signing out purges them.
