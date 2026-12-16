import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runScheduledSync } from "./scheduled-sync";
import { acquireSyncLock } from "./sync-lock";

let lockPort: number;

/** Finds a loopback port that is free right now. */
async function freePort() {
	const server = createServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as { port: number };
	server.close();
	await once(server, "close");
	return port;
}

beforeEach(async () => {
	lockPort = await freePort();
});

/** True when nothing holds the lock port. */
async function lockIsFree() {
	const lock = await acquireSyncLock(lockPort, { mode: "probe" });
	if (lock.acquired) await lock.release();
	return lock.acquired;
}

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

describe("runScheduledSync", () => {
	it("skips an overlapping fast sync without running its body", async () => {
		const first = createTrackedBody();
		const { lines, logger } = createLogger();
		const secondBody = vi.fn();

		const running = runScheduledSync({
			mode: "full",
			lockPort,
			run: first.run,
			logger,
		});
		await first.started;

		const second = await runScheduledSync({
			mode: "fast",
			lockPort,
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
		expect(lines).toContainEqual(
			expect.stringMatching(
				/^info \[sync\] mode=full event=completed duration_ms=\d+ stats=\{"issuesUpserted":1\}$/,
			),
		);
		expect(await lockIsFree()).toBe(true);
	});

	it("makes a full sync wait for a running fast sync, then run it without overlap", async () => {
		const concurrency = { active: 0, maxActive: 0 };
		const fast = createTrackedBody(concurrency);
		const full = createTrackedBody(concurrency);
		const { lines, logger } = createLogger();

		const fastRun = runScheduledSync({
			mode: "fast",
			lockPort,
			run: fast.run,
			logger,
		});
		await fast.started;
		const fullRun = runScheduledSync({
			mode: "full",
			lockPort,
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
		const held = await acquireSyncLock(lockPort, { mode: "fast" });
		if (!held.acquired) throw new Error("expected to hold the lock");
		const { lines, logger } = createLogger();
		const body = vi.fn();

		const outcome = await runScheduledSync({
			mode: "full",
			lockPort,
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
			lockPort,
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

		const next = await runScheduledSync({
			mode: "fast",
			lockPort,
			run: async () => ({}),
			logger,
		});
		expect(next).toBe("completed");
	});

	it("reports a lock that can't be opened as a failure without running the body", async () => {
		const { lines, logger } = createLogger();
		const body = vi.fn();

		const outcome = await runScheduledSync({
			mode: "fast",
			lockPort: 70_000,
			run: body,
			logger,
		});

		expect(outcome).toBe("failed");
		expect(body).not.toHaveBeenCalled();
		expect(lines).toContainEqual(
			"error [sync] mode=fast event=failed reason=lock-error",
		);
	});

	it("skips with an unknown holder when something else uses the port", async () => {
		const other: Server = createServer((socket) => socket.end("hello"));
		other.listen(lockPort, "127.0.0.1");
		await once(other, "listening");
		const { lines, logger } = createLogger();

		try {
			const outcome = await runScheduledSync({
				mode: "fast",
				lockPort,
				run: vi.fn(),
				logger,
			});

			expect(outcome).toBe("skipped");
			expect(lines).toContainEqual(
				"warn [sync] mode=fast event=skipped reason=lock-held holder=unknown",
			);
		} finally {
			other.close();
		}
	});
});

describe("separate processes", () => {
	const lockModule = fileURLToPath(
		new URL("./scheduled-sync.ts", import.meta.url),
	);
	const children: ChildProcess[] = [];

	afterEach(() => {
		for (const child of children) child.kill("SIGKILL");
		children.length = 0;
	});

	/** Launches a sync in its own Node process with a fake body. */
	function launch(mode: "fast" | "full", body: "hold" | "throw") {
		const script = `
			import { runScheduledSync } from ${JSON.stringify(lockModule)};
			const outcome = await runScheduledSync({
				mode: ${JSON.stringify(mode)},
				lockPort: ${lockPort},
				run: async () => {
					${body === "throw" ? 'throw new Error("boom");' : 'await new Promise((resolve) => process.stdin.once("data", resolve));'}
				},
			});
			if (outcome === "failed") process.exitCode = 1;
		`;
		const child = spawn(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
		children.push(child);
		const output = { stdout: "", stderr: "" };
		child.stdout?.on("data", (chunk) => {
			output.stdout += chunk;
		});
		child.stderr?.on("data", (chunk) => {
			output.stderr += chunk;
		});
		// `close` fires after stdout/stderr have drained, unlike `exit`.
		const closed = once(child, "close").then(([code]) => code as number | null);
		const started = () =>
			vi.waitFor(() => expect(output.stdout).toContain("event=started"), {
				timeout: 10_000,
				interval: 20,
			});
		return { child, output, closed, started };
	}

	it("lets only one of two overlapping launches run, and frees the lock after success, failure or a kill", async () => {
		const holder = launch("full", "hold");
		await holder.started();

		const contender = launch("fast", "hold");
		expect(await contender.closed).toBe(0);
		expect(contender.output.stdout).not.toContain("event=started");
		expect(contender.output.stderr).toMatch(
			/event=skipped reason=lock-held holder_pid=\d+ holder_mode=full/,
		);

		holder.child.stdin?.end("done\n");
		expect(await holder.closed).toBe(0);
		expect(holder.output.stdout).toContain("event=completed");

		const failing = launch("fast", "throw");
		expect(await failing.closed).toBe(1);
		expect(failing.output.stderr).toMatch(/event=failed[\s\S]*boom/);
		expect(await lockIsFree()).toBe(true);

		const killed = launch("fast", "hold");
		await killed.started();
		expect(await lockIsFree()).toBe(false);
		killed.child.kill("SIGKILL");
		await killed.closed;
		expect(await lockIsFree()).toBe(true);
	}, 30_000);
});
