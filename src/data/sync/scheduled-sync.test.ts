import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { unlinkSync, writeFileSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	unlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runScheduledSync } from "./scheduled-sync";
import { acquireSyncLock } from "./sync-lock";

let dir: string;
let lockPath: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "comics-sync-lock-"));
	lockPath = join(dir, "sync.lock");
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

function createLogger() {
	const lines: string[] = [];
	const record =
		(level: string) =>
		(message: string, ...rest: unknown[]) => {
			lines.push(`${level} ${message}`);
			for (const value of rest) {
				lines.push(
					`${level}   ${value instanceof Error ? value.message : JSON.stringify(value)}`,
				);
			}
		};
	return {
		lines,
		logger: {
			info: record("info"),
			warn: record("warn"),
			error: record("error"),
		},
	};
}

/**
 * A fake sync body that resolves when `finish` is called. Bodies sharing a
 * `concurrency` object record how many of them ran at the same time.
 */
function createTrackedBody(concurrency = { active: 0, maxActive: 0 }) {
	let calls = 0;
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const run = async () => {
		calls++;
		concurrency.active++;
		concurrency.maxActive = Math.max(concurrency.maxActive, concurrency.active);
		started.resolve();
		try {
			await gate.promise;
			return { issuesUpserted: 1 };
		} finally {
			concurrency.active--;
		}
	};
	return {
		run,
		calls: () => calls,
		started: started.promise,
		finish: gate.resolve,
	};
}

async function lockExists() {
	return (await readdir(dir)).includes("sync.lock");
}

describe("runScheduledSync", () => {
	it("skips an overlapping fast sync without running its body", async () => {
		const first = createTrackedBody();
		const { lines, logger } = createLogger();
		const secondBody = vi.fn();

		const running = runScheduledSync({
			mode: "full",
			lockPath,
			run: first.run,
			logger,
		});
		await first.started;

		const second = await runScheduledSync({
			mode: "fast",
			lockPath,
			run: secondBody,
			logger,
		});

		expect(second).toBe("skipped");
		expect(secondBody).not.toHaveBeenCalled();
		expect(lines.some((line) => line.includes("event=waiting"))).toBe(false);
		expect(lines).toContainEqual(
			expect.stringMatching(
				/^warn \[sync\] mode=fast event=skipped reason=lock-held holder_pid=\d+ holder_mode=full holder_started_at=\S+$/,
			),
		);

		first.finish();
		await expect(running).resolves.toBe("completed");
		expect(await lockExists()).toBe(false);
	});

	it("makes a full sync wait for a running fast sync, then run it without overlap", async () => {
		const concurrency = { active: 0, maxActive: 0 };
		const fast = createTrackedBody(concurrency);
		const full = createTrackedBody(concurrency);
		const { lines, logger } = createLogger();

		const fastRun = runScheduledSync({
			mode: "fast",
			lockPath,
			run: fast.run,
			logger,
		});
		await fast.started;
		const fullRun = runScheduledSync({
			mode: "full",
			lockPath,
			run: full.run,
			waitMs: 5000,
			pollMs: 10,
			logger,
		});

		await vi.waitFor(() =>
			expect(lines).toContainEqual(
				expect.stringMatching(
					/^info \[sync\] mode=full event=waiting wait_ms=5000 holder_pid=\d+ holder_mode=fast/,
				),
			),
		);
		expect(full.calls()).toBe(0);

		fast.finish();
		await expect(fastRun).resolves.toBe("completed");
		await full.started;
		full.finish();
		await expect(fullRun).resolves.toBe("completed");

		expect(concurrency.maxActive).toBe(1);
		expect(lines.filter((line) => line.includes("event=started"))).toHaveLength(
			2,
		);
	});

	it("gives up on a held lock once the wait window ends", async () => {
		const held = await acquireSyncLock(lockPath, { mode: "fast" });
		if (!held.acquired) throw new Error("expected to hold the lock");
		const { lines, logger } = createLogger();
		const body = vi.fn();

		const outcome = await runScheduledSync({
			mode: "full",
			lockPath,
			run: body,
			waitMs: 50,
			pollMs: 10,
			logger,
		});

		expect(outcome).toBe("skipped");
		expect(body).not.toHaveBeenCalled();
		expect(lines).toContainEqual(
			expect.stringMatching(
				/^warn \[sync\] mode=full event=skipped reason=lock-held/,
			),
		);
		await held.release();
	});

	it("logs a failed sync to stderr and releases the lock for the next launch", async () => {
		const { lines, logger } = createLogger();

		const failed = await runScheduledSync({
			mode: "fast",
			lockPath,
			run: async () => {
				throw new Error("Mylar getIndex: HTTP 503");
			},
			logger,
		});

		expect(failed).toBe("failed");
		expect(lines).toContainEqual(
			expect.stringMatching(
				/^error \[sync\] mode=fast event=failed duration_ms=\d+$/,
			),
		);
		expect(lines).toContainEqual("error   Mylar getIndex: HTTP 503");
		expect(await lockExists()).toBe(false);

		const next = await runScheduledSync({
			mode: "fast",
			lockPath,
			run: async () => ({}),
			logger,
		});
		expect(next).toBe("completed");
	});

	it("reports a lock that can't be released as a failure", async () => {
		const { lines, logger } = createLogger();

		const outcome = await runScheduledSync({
			mode: "fast",
			lockPath,
			run: async () => {
				// Replace the lock with something unreadable as a file.
				await unlink(lockPath);
				await mkdir(lockPath);
			},
			logger,
		});

		expect(outcome).toBe("failed");
		expect(lines).toContainEqual(
			"error [sync] mode=fast event=failed reason=lock-release-error",
		);
	});

	it("reports a lock that can't be created as a failure without running the body", async () => {
		const { lines, logger } = createLogger();
		const body = vi.fn();

		const outcome = await runScheduledSync({
			mode: "fast",
			lockPath: join(dir, "missing", "sync.lock"),
			run: body,
			logger,
		});

		expect(outcome).toBe("failed");
		expect(body).not.toHaveBeenCalled();
		expect(lines).toContainEqual(
			"error [sync] mode=fast event=failed reason=lock-error",
		);
	});
});

describe("acquireSyncLock", () => {
	it("reclaims a lock left by a process that no longer exists", async () => {
		await writeFile(
			lockPath,
			JSON.stringify({
				pid: 999_999,
				mode: "full",
				startedAt: "2026-01-01T00:00:00.000Z",
				token: "dead",
			}),
		);

		const lock = await acquireSyncLock(lockPath, {
			mode: "fast",
			isProcessAlive: () => false,
		});

		expect(lock.acquired).toBe(true);
		const holder = JSON.parse(await readFile(lockPath, "utf8"));
		expect(holder).toMatchObject({ pid: process.pid, mode: "fast" });
		if (lock.acquired) await lock.release();
		expect(await readdir(dir)).toEqual([]);
	});

	it("reclaims a lock its owner stopped refreshing, even if the PID is in use", async () => {
		await writeFile(
			lockPath,
			JSON.stringify({
				pid: process.pid,
				mode: "full",
				startedAt: "2026-01-01T00:00:00.000Z",
				token: "abandoned",
			}),
		);
		const old = new Date(Date.now() - 60_000);
		await utimes(lockPath, old, old);

		const lock = await acquireSyncLock(lockPath, {
			mode: "fast",
			staleAfterMs: 30_000,
		});

		expect(lock.acquired).toBe(true);
		if (lock.acquired) await lock.release();
	});

	it("keeps a running sync's lock fresh, including one taken after a long wait", async () => {
		const timing = { heartbeatMs: 20, staleAfterMs: 250, pollMs: 10 };
		const first = await acquireSyncLock(lockPath, { mode: "fast", ...timing });
		if (!first.acquired) throw new Error("expected to hold the lock");

		const waiting = acquireSyncLock(lockPath, {
			mode: "full",
			waitMs: 5000,
			...timing,
		});
		// Longer than staleAfterMs: only the heartbeat keeps the first lock live.
		await delay(600);
		await first.release();
		const second = await waiting;
		expect(second.acquired).toBe(true);

		// The waiter's lock file was written before the wait, but must not look stale.
		const contender = await acquireSyncLock(lockPath, {
			mode: "fast",
			...timing,
		});
		expect(contender).toMatchObject({
			acquired: false,
			holder: { mode: "full" },
		});
		if (second.acquired) await second.release();
	});

	it("does not delete a fresh lock that replaced the stale one it inspected", async () => {
		const staleLock = {
			pid: 999_999,
			mode: "full",
			startedAt: "2026-01-01T00:00:00.000Z",
			token: "dead",
		};
		const freshLock = { ...staleLock, pid: process.pid, token: "fresh" };
		await writeFile(lockPath, JSON.stringify(staleLock));

		const lock = await acquireSyncLock(lockPath, {
			mode: "fast",
			// Another launch reclaims the stale lock and takes a fresh one right
			// after this launch has read the stale one.
			isProcessAlive: (pid) => {
				if (pid !== staleLock.pid) return true;
				unlinkSync(lockPath);
				writeFileSync(lockPath, JSON.stringify(freshLock));
				return false;
			},
		});

		expect(lock).toMatchObject({ acquired: false, holder: { token: "fresh" } });
		expect(JSON.parse(await readFile(lockPath, "utf8"))).toEqual(freshLock);
		expect(await readdir(dir)).toEqual(["sync.lock"]);
	});

	it("reclaims a corrupt lock file", async () => {
		await writeFile(lockPath, "not json");

		const lock = await acquireSyncLock(lockPath, { mode: "fast" });

		expect(lock.acquired).toBe(true);
		if (lock.acquired) await lock.release();
	});

	it("does not remove a lock it no longer owns", async () => {
		const lock = await acquireSyncLock(lockPath, { mode: "fast" });
		if (!lock.acquired) throw new Error("expected to hold the lock");
		const other = JSON.stringify({
			pid: process.pid,
			mode: "full",
			startedAt: "2026-01-01T00:00:00.000Z",
			token: "other",
		});
		await writeFile(lockPath, other);

		await lock.release();

		expect(await readFile(lockPath, "utf8")).toBe(other);
	});
});

describe("separate processes", () => {
	const lockModule = fileURLToPath(
		new URL("./scheduled-sync.ts", import.meta.url),
	);
	const children: ChildProcess[] = [];

	afterEach(() => {
		for (const child of children) child.kill();
		children.length = 0;
	});

	/** Launches a sync in its own Node process with a fake body. */
	function launch(mode: "fast" | "full", body: "hold" | "throw") {
		const script = `
			import { runScheduledSync } from ${JSON.stringify(lockModule)};
			const outcome = await runScheduledSync({
				mode: ${JSON.stringify(mode)},
				lockPath: ${JSON.stringify(lockPath)},
				run: async () => {
					${body === "throw" ? 'throw new Error("boom");' : 'await new Promise((resolve) => process.stdin.once("data", resolve));'}
				},
			});
			if (outcome === "failed") process.exitCode = 1;
		`;
		const child = spawn(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		children.push(child);
		const output = { stdout: "", stderr: "" };
		child.stdout?.on("data", (chunk) => {
			output.stdout += chunk;
		});
		child.stderr?.on("data", (chunk) => {
			output.stderr += chunk;
		});
		const exit = once(child, "exit").then(([code]) => code as number | null);
		return { child, output, exit };
	}

	it("lets only one of two overlapping launches run, and a crashed launch frees the lock", async () => {
		const holder = launch("full", "hold");
		await vi.waitFor(
			() => expect(holder.output.stdout).toContain("event=started"),
			{
				timeout: 10_000,
				interval: 20,
			},
		);

		const contender = launch("fast", "hold");
		expect(await contender.exit).toBe(0);
		expect(contender.output.stdout).not.toContain("event=started");
		expect(contender.output.stderr).toMatch(
			/event=skipped reason=lock-held holder_pid=\d+ holder_mode=full/,
		);

		holder.child.stdin?.end("done\n");
		expect(await holder.exit).toBe(0);
		expect(holder.output.stdout).toContain("event=completed");

		const failing = launch("fast", "throw");
		expect(await failing.exit).toBe(1);
		expect(failing.output.stderr).toMatch(/event=failed[\s\S]*boom/);
		expect(await lockExists()).toBe(false);
	}, 20_000);
});
