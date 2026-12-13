import { randomUUID } from "node:crypto";
import { link, open, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Single-flight lock for scheduled Mylar → Elasticsearch syncs.
 *
 * The lock is a small JSON file. It is created atomically with `link(2)`, so a
 * reader never sees a half-written lock and only one launch can create it.
 *
 * A lock is stale, and the next launch takes it over, when its owning process
 * no longer exists (for example after `kill -9`) or when its owner stopped
 * refreshing it. The owner touches the file every minute, so a lock whose PID
 * was reused by an unrelated process still goes stale.
 */

/** Default lock path. `docker-entrypoint.sh` clears it on container start. */
export const DEFAULT_SYNC_LOCK_FILE = "/tmp/comics-sync.lock";

const DEFAULT_POLL_MS = 5000;
const DEFAULT_HEARTBEAT_MS = 60 * 1000;
const DEFAULT_STALE_AFTER_MS = 10 * 60 * 1000;
/** Removing a stale lock takes milliseconds; a reclaim marker older than this was abandoned. */
const RECLAIM_STALE_AFTER_MS = 60 * 1000;
const RECLAIM_RETRY_MS = 50;

export type SyncLockHolder = {
	pid: number;
	/** Which kind of sync holds the lock, e.g. `fast` or `full`. */
	mode: string;
	/** When this launch started (including any time spent waiting). */
	startedAt: string;
	token: string;
};

export type AcquireSyncLockOptions = {
	mode: string;
	/** How long to wait for a running sync to finish. `0` skips immediately. */
	waitMs?: number;
	/** How often to re-check a held lock while waiting. */
	pollMs?: number;
	/** Called once, before the first wait on a lock held by a live process. */
	onContended?: (holder: SyncLockHolder) => void;
	/** Injectable for tests. */
	isProcessAlive?: (pid: number) => boolean;
	/** How often the owner refreshes the lock's mtime. */
	heartbeatMs?: number;
	/** A lock not refreshed for this long is stale, whatever its PID says. */
	staleAfterMs?: number;
};

export type AcquireSyncLockResult =
	| { acquired: true; release: () => Promise<void> }
	| { acquired: false; holder: SyncLockHolder };

type LockSnapshot = {
	raw: string;
	/** `null` when the file is corrupt. */
	holder: SyncLockHolder | null;
	mtimeMs: number;
};

function isErrno(error: unknown, code: string): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to someone else.
		return isErrno(error, "EPERM");
	}
}

function parseHolder(raw: string): SyncLockHolder | null {
	try {
		const parsed = JSON.parse(raw) as Partial<SyncLockHolder>;
		if (
			Number.isInteger(parsed.pid) &&
			typeof parsed.token === "string" &&
			typeof parsed.mode === "string" &&
			typeof parsed.startedAt === "string"
		) {
			return parsed as SyncLockHolder;
		}
	} catch {
		// fall through: corrupt lock
	}
	return null;
}

/** Reads the lock file, or `undefined` if there is none. */
async function readLock(path: string): Promise<LockSnapshot | undefined> {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(path, "r");
	} catch (error) {
		if (isErrno(error, "ENOENT")) return undefined;
		throw error;
	}
	try {
		const raw = await handle.readFile("utf8");
		const { mtimeMs } = await handle.stat();
		return { raw, holder: parseHolder(raw), mtimeMs };
	} finally {
		await handle.close();
	}
}

/** Atomically creates `path` as a hard link to the fully written `staging` file. */
async function tryCreate(path: string, staging: string) {
	// The link shares the staging file's mtime, which has to be fresh even
	// after a long wait or the new lock would look stale straight away.
	const now = new Date();
	await utimes(staging, now, now);
	try {
		await link(staging, path);
		return true;
	} catch (error) {
		if (isErrno(error, "EEXIST")) return false;
		throw error;
	}
}

/**
 * Removes the stale lock `stale` unless it has been replaced since it was
 * read. Concurrent reclaimers are serialised by a `.reclaim` marker file, so
 * one launch can't delete a fresh lock another launch created after removing
 * the same stale lock.
 */
async function reclaimStale(path: string, stale: LockSnapshot) {
	const marker = `${path}.reclaim`;
	try {
		await writeFile(marker, "", { flag: "wx", mode: 0o600 });
	} catch (error) {
		if (!isErrno(error, "EEXIST")) throw error;
		const markerStat = await stat(marker).catch(() => undefined);
		if (
			markerStat &&
			Date.now() - markerStat.mtimeMs > RECLAIM_STALE_AFTER_MS
		) {
			await unlink(marker).catch(() => {});
		} else {
			await delay(RECLAIM_RETRY_MS);
		}
		return;
	}
	try {
		const current = await readLock(path);
		// Only reclaimers (which hold the marker) remove a lock, and a lock can't
		// be created while one exists, so it can't change before this unlink.
		if (current?.raw === stale.raw) await unlink(path);
	} finally {
		await unlink(marker).catch(() => {});
	}
}

export async function acquireSyncLock(
	path: string,
	options: AcquireSyncLockOptions,
): Promise<AcquireSyncLockResult> {
	const alive = options.isProcessAlive ?? isProcessAlive;
	const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
	const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
	const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
	const deadline = Date.now() + (options.waitMs ?? 0);
	const holder: SyncLockHolder = {
		pid: process.pid,
		mode: options.mode,
		startedAt: new Date().toISOString(),
		token: randomUUID(),
	};
	const staging = `${path}.${holder.token}.tmp`;
	await writeFile(staging, JSON.stringify(holder), { mode: 0o600 });
	let reportedContention = false;

	try {
		while (true) {
			if (await tryCreate(path, staging)) {
				const heartbeat = setInterval(() => {
					const now = new Date();
					utimes(path, now, now).catch(() => {});
				}, heartbeatMs);
				heartbeat.unref();
				return {
					acquired: true,
					release: async () => {
						clearInterval(heartbeat);
						const current = await readLock(path);
						if (current?.holder?.token === holder.token) await unlink(path);
					},
				};
			}

			const current = await readLock(path);
			if (!current) continue; // released since the create attempt
			const { holder: owner } = current;
			if (
				!owner ||
				!alive(owner.pid) ||
				Date.now() - current.mtimeMs > staleAfterMs
			) {
				await reclaimStale(path, current);
				continue;
			}

			const remaining = deadline - Date.now();
			if (remaining <= 0) return { acquired: false, holder: owner };
			if (!reportedContention) {
				reportedContention = true;
				options.onContended?.(owner);
			}
			await delay(Math.min(pollMs, remaining));
		}
	} finally {
		await unlink(staging).catch(() => {});
	}
}
