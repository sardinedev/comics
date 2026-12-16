import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("@lib/offline", () => ({ clearOfflineData: vi.fn() }));
vi.mock("@lib/offline/database", () => ({
	isOfflineStorageSupported: () => false,
	offlineComics: { count: async () => 0 },
}));
vi.mock("@lib/offline/progress-sync", () => ({
	syncPendingProgress: vi.fn(async () => {}),
}));
vi.mock("@lib/offline/storage", () => ({ requestPersistentStorage: vi.fn() }));

type Reply = Record<string, unknown>;

/** A worker that answers each message type with a canned reply. */
function fakeWorker(replies: Record<string, Reply>, state = "activated") {
	const listeners: Array<() => void> = [];
	const worker = {
		state,
		postMessage: vi.fn((message: { type: string }, ports?: MessagePort[]) => {
			const reply = replies[message.type];
			if (reply) ports?.[0]?.postMessage(reply);
		}),
		addEventListener: (_type: string, listener: () => void) =>
			listeners.push(listener),
		becomes(next: string) {
			worker.state = next;
			for (const listener of listeners) listener();
		},
	};
	return worker;
}

function registrationWith(
	fields: Record<string, unknown>,
): Record<string, unknown> {
	return { addEventListener() {}, waiting: null, ...fields };
}

const ready = {
	WARM_OFFLINE: { type: "WARM_RESULT", ok: true },
	GET_OFFLINE_STATUS: { type: "OFFLINE_STATUS", ready: true },
};

const register = vi.fn();
const original = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

beforeEach(() => {
	register.mockReset();
	Object.defineProperty(navigator, "serviceWorker", {
		configurable: true,
		value: Object.assign(new EventTarget(), { register, controller: null }),
	});
});

afterEach(() => {
	if (original) Object.defineProperty(navigator, "serviceWorker", original);
	else Reflect.deleteProperty(navigator, "serviceWorker");
});

let instance = 0;

/** A fresh client module per test; it keeps registration state at module level. */
async function load() {
	const { $offline } = await import("@stores/offline.store");
	$offline.setKey("shellStatus", "preparing");
	instance += 1;
	const client: typeof import("./client") = await import(
		/* @vite-ignore */ `./client.ts?instance=${instance}`
	);
	return { $offline, ...client };
}

describe("PWA client preparation", () => {
	test("a failed first install shows failed, and Retry registers again", async () => {
		const installing = fakeWorker({}, "installing");
		register.mockResolvedValueOnce(
			registrationWith({ active: null, installing }),
		);
		const { $offline, initialisePwa, retryOfflinePreparation } = await load();

		const started = initialisePwa();
		await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
		installing.becomes("redundant");
		await started;
		expect($offline.get().shellStatus).toBe("failed");

		register.mockResolvedValueOnce(
			registrationWith({ active: fakeWorker(ready), installing: null }),
		);
		await retryOfflinePreparation();
		expect(register).toHaveBeenCalledTimes(2);
		expect($offline.get().shellStatus).toBe("ready");
	});

	test("an incomplete warm-up shows failed instead of preparing", async () => {
		register.mockResolvedValueOnce(
			registrationWith({
				active: fakeWorker({
					GET_OFFLINE_STATUS: { type: "OFFLINE_STATUS", ready: false },
					WARM_OFFLINE: { type: "WARM_RESULT", ok: false },
				}),
			}),
		);
		const { $offline, initialisePwa } = await load();
		await initialisePwa();
		expect($offline.get().shellStatus).toBe("failed");
	});

	test("Retry re-warms through the existing worker", async () => {
		const active = fakeWorker({
			GET_OFFLINE_STATUS: { type: "OFFLINE_STATUS", ready: false },
			WARM_OFFLINE: { type: "WARM_RESULT", ok: false },
		});
		register.mockResolvedValueOnce(registrationWith({ active }));
		const { $offline, initialisePwa, retryOfflinePreparation } = await load();
		await initialisePwa();
		expect($offline.get().shellStatus).toBe("failed");

		active.postMessage.mockImplementation((_message, ports) =>
			ports?.[0]?.postMessage({ type: "WARM_RESULT", ok: true }),
		);
		await retryOfflinePreparation();
		expect(register).toHaveBeenCalledOnce();
		expect($offline.get().shellStatus).toBe("ready");
	});
});

describe("PWA client updates", () => {
	let PENDING = "";
	beforeEach(async () => {
		({ UPDATE_PENDING_KEY: PENDING } = await import("./client"));
	});
	afterEach(() => localStorage.removeItem(PENDING));

	test("a build found mid-session waits for the next launch", async () => {
		const active = fakeWorker(ready);
		const updateListeners: Array<() => void> = [];
		const registration = registrationWith({
			active,
			installing: null,
			addEventListener: (_type: string, listener: () => void) =>
				updateListeners.push(listener),
		});
		register.mockResolvedValueOnce(registration);
		Object.assign(navigator.serviceWorker, { controller: active });
		const { initialisePwa } = await load();
		await initialisePwa();

		const installing = fakeWorker({}, "installing");
		registration.installing = installing;
		for (const listener of updateListeners) listener();
		installing.becomes("installed");

		expect(localStorage.getItem(PENDING)).toBe("true");
		expect(installing.postMessage).not.toHaveBeenCalled();
	});

	test("a pending build activates when the app next launches", async () => {
		localStorage.setItem(PENDING, "true");
		const waiting = fakeWorker({}, "installed");
		register.mockResolvedValueOnce(
			registrationWith({ active: fakeWorker(ready), waiting }),
		);
		const { initialisePwa } = await load();
		await initialisePwa();

		expect(waiting.postMessage).toHaveBeenCalledWith({
			type: "ACTIVATE_UPDATE",
		});
		expect(localStorage.getItem(PENDING)).toBeNull();
	});
});
