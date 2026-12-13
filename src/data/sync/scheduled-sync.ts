import {
	type AcquireSyncLockResult,
	acquireSyncLock,
	type SyncLockHolder,
} from "./sync-lock";

export type SyncMode = "fast" | "full";

/**
 * Single-flight policy: an hourly fast sync skips if any sync is running,
 * while the nightly full sync waits up to 30 minutes for a running sync (e.g.
 * an overrunning 02:00 fast sync) so the nightly ComicVine enrichment isn't lost.
 */
export const FULL_SYNC_LOCK_WAIT_MS = 30 * 60 * 1000;

/**
 * Outcome of one scheduled sync launch.
 *
 * - `completed`: the sync body ran and resolved.
 * - `failed`: the lock could not be taken or released, or the sync body threw.
 * - `skipped`: another sync held the lock for the whole wait window.
 */
export type ScheduledSyncOutcome = "completed" | "failed" | "skipped";

type SyncLogger = Pick<Console, "info" | "warn" | "error">;

export type RunScheduledSyncOptions = {
	mode: SyncMode;
	lockPath: string;
	run: () => Promise<unknown>;
	/** Defaults to the policy for `mode`: fast skips, full waits 30 minutes. */
	waitMs?: number;
	pollMs?: number;
	logger?: SyncLogger;
};

function describeHolder(holder: SyncLockHolder) {
	return `holder_pid=${holder.pid} holder_mode=${holder.mode} holder_started_at=${holder.startedAt}`;
}

/**
 * Runs `run` while holding the sync lock and logs one line per lifecycle
 * event (`waiting`, `skipped`, `started`, `completed`, `failed`) to the
 * container's stdout/stderr. The lock is always released, including on failure.
 */
export async function runScheduledSync(
	options: RunScheduledSyncOptions,
): Promise<ScheduledSyncOutcome> {
	const { mode, logger = console } = options;
	const prefix = `[sync] mode=${mode}`;
	const waitMs =
		options.waitMs ?? (mode === "full" ? FULL_SYNC_LOCK_WAIT_MS : 0);

	let lock: AcquireSyncLockResult;
	try {
		lock = await acquireSyncLock(options.lockPath, {
			mode,
			waitMs,
			pollMs: options.pollMs,
			onContended: (holder) =>
				logger.info(
					`${prefix} event=waiting wait_ms=${waitMs} ${describeHolder(holder)}`,
				),
		});
	} catch (error) {
		logger.error(`${prefix} event=failed reason=lock-error`, error);
		return "failed";
	}

	if (!lock.acquired) {
		logger.warn(
			`${prefix} event=skipped reason=lock-held ${describeHolder(lock.holder)}`,
		);
		return "skipped";
	}

	const startedAt = Date.now();
	logger.info(`${prefix} event=started pid=${process.pid}`);
	let outcome: ScheduledSyncOutcome;
	try {
		const result = await options.run();
		logger.info(
			`${prefix} event=completed duration_ms=${Date.now() - startedAt}`,
			result,
		);
		outcome = "completed";
	} catch (error) {
		logger.error(
			`${prefix} event=failed duration_ms=${Date.now() - startedAt}`,
			error,
		);
		outcome = "failed";
	}

	try {
		await lock.release();
	} catch (error) {
		// A lock left behind blocks later syncs until it goes stale; report it.
		logger.error(`${prefix} event=failed reason=lock-release-error`, error);
		return "failed";
	}
	return outcome;
}
