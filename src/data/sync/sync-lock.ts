import { connect, createServer, type Server, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Single-flight lock for scheduled Mylar → Elasticsearch syncs.
 *
 * The lock is a TCP server listening on a fixed loopback port. Only one socket
 * can listen on an address at a time, so binding is an atomic try-lock, and the
 * kernel frees the port when the owning process exits or is killed. There is
 * no lock file, so there is nothing stale to clean up or reclaim, and a paused
 * owner keeps the lock for as long as it is alive.
 *
 * The owner answers connections with its holder details so a skipped launch
 * can log who is holding the lock.
 */

/** Default lock port. Containers get their own network namespace. */
export const DEFAULT_SYNC_LOCK_PORT = 47321;

const LOCK_HOST = "127.0.0.1";
const DEFAULT_POLL_MS = 5000;
const HOLDER_QUERY_TIMEOUT_MS = 1000;

export type SyncLockHolder = {
	pid: number;
	/** Which kind of sync holds the lock, e.g. `fast` or `full`. */
	mode: string;
	/** When the holder took the lock. */
	startedAt: string;
};

export type AcquireSyncLockOptions = {
	mode: string;
	/** How long to wait for a running sync to finish. `0` skips immediately. */
	waitMs?: number;
	/** How often to retry a held lock while waiting. */
	pollMs?: number;
	/** Called once, before the first wait on a held lock. */
	onContended?: (holder: SyncLockHolder | null) => void;
};

export type AcquireSyncLockResult =
	| { acquired: true; release: () => Promise<void> }
	/** `holder` is `null` when the port is held by something that isn't a sync. */
	| { acquired: false; holder: SyncLockHolder | null };

function isErrno(error: unknown, code: string): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

/** Listens on the lock port. Resolves `null` if the port is already taken. */
function tryListen(port: number, holder: SyncLockHolder) {
	return new Promise<{ server: Server; sockets: Set<Socket> } | null>(
		(resolve, reject) => {
			const sockets = new Set<Socket>();
			const server = createServer((socket) => {
				sockets.add(socket);
				socket.on("close", () => sockets.delete(socket));
				socket.on("error", () => {});
				socket.end(JSON.stringify(holder));
			});
			server.once("error", (error) => {
				if (isErrno(error, "EADDRINUSE")) resolve(null);
				else reject(error);
			});
			server.listen({ port, host: LOCK_HOST, exclusive: true }, () => {
				// Never keep a finished sync process alive just because of the lock.
				server.unref();
				resolve({ server, sockets });
			});
		},
	);
}

function parseHolder(raw: string): SyncLockHolder | null {
	try {
		const parsed = JSON.parse(raw) as Partial<SyncLockHolder>;
		if (
			Number.isInteger(parsed.pid) &&
			typeof parsed.mode === "string" &&
			typeof parsed.startedAt === "string"
		) {
			return parsed as SyncLockHolder;
		}
	} catch {
		// fall through
	}
	return null;
}

/** Asks the current lock owner who it is. Best effort: `null` if it can't say. */
function queryHolder(port: number) {
	return new Promise<SyncLockHolder | null>((resolve) => {
		let raw = "";
		const socket = connect({ port, host: LOCK_HOST });
		socket.setEncoding("utf8");
		socket.setTimeout(HOLDER_QUERY_TIMEOUT_MS, () => socket.destroy());
		socket.on("data", (chunk) => {
			raw += chunk;
			if (raw.length > 4096) socket.destroy();
		});
		socket.on("error", () => {});
		socket.on("close", () => resolve(parseHolder(raw)));
	});
}

export async function acquireSyncLock(
	port: number,
	options: AcquireSyncLockOptions,
): Promise<AcquireSyncLockResult> {
	const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
	const deadline = Date.now() + (options.waitMs ?? 0);
	let reportedContention = false;

	while (true) {
		const holder: SyncLockHolder = {
			pid: process.pid,
			mode: options.mode,
			startedAt: new Date().toISOString(),
		};
		const listening = await tryListen(port, holder);
		if (listening) {
			const { server, sockets } = listening;
			return {
				acquired: true,
				release: () =>
					new Promise<void>((resolve) => {
						// Only fails if the server already stopped, which also frees the port.
						server.close(() => resolve());
						for (const socket of sockets) socket.destroy();
					}),
			};
		}

		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			return { acquired: false, holder: await queryHolder(port) };
		}
		if (!reportedContention) {
			reportedContention = true;
			options.onContended?.(await queryHolder(port));
		}
		await delay(Math.min(pollMs, remaining));
	}
}
