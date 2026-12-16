import { clearOfflineData } from "@lib/offline";
import {
	isOfflineStorageSupported,
	offlineComics,
} from "@lib/offline/database";
import { syncPendingProgress } from "@lib/offline/progress-sync";
import { requestPersistentStorage } from "@lib/offline/storage";
import { $offline } from "@stores/offline.store";
import {
	type OfflineShellStatus,
	shouldActivateWaitingWorker,
} from "./lifecycle";

/** Set when a new build is waiting; the next launch activates it. */
export const UPDATE_PENDING_KEY = "comics-pwa:update-pending";
const MESSAGE_TIMEOUT_MS = 30_000;
let registration: ServiceWorkerRegistration | null = null;
let started = false;
let warming: Promise<void> | null = null;
let observingUpdates = false;

interface WorkerReply {
	ok?: boolean;
	ready?: boolean;
	type: string;
	version?: string;
}

function setShellStatus(status: OfflineShellStatus): void {
	$offline.setKey("shellStatus", status);
}

function setOnline(): void {
	$offline.setKey("online", navigator.onLine);
}

function workerFor(
	registration: ServiceWorkerRegistration,
): ServiceWorker | null {
	return navigator.serviceWorker.controller ?? registration.active;
}

function sendMessage(
	worker: ServiceWorker,
	message: { type: string },
): Promise<WorkerReply> {
	return new Promise((resolve, reject) => {
		const channel = new MessageChannel();
		const timeout = window.setTimeout(() => {
			channel.port1.close();
			reject(new Error(`Service worker did not reply to ${message.type}`));
		}, MESSAGE_TIMEOUT_MS);

		channel.port1.onmessage = (event: MessageEvent<WorkerReply>) => {
			window.clearTimeout(timeout);
			channel.port1.close();
			resolve(event.data);
		};
		worker.postMessage(message, [channel.port2]);
	});
}

/** Asks the worker to verify the saved shell, including every island chunk. */
async function isShellVerified(): Promise<boolean> {
	const worker = registration ? workerFor(registration) : null;
	if (!worker) return false;
	try {
		const result = await sendMessage(worker, { type: "GET_OFFLINE_STATUS" });
		return result.type === "OFFLINE_STATUS" && result.ready === true;
	} catch {
		return false;
	}
}

/** The worker replies ok when the essential shell is complete afterwards. */
async function attemptWarmUp(worker: ServiceWorker): Promise<void> {
	let ready = false;
	try {
		const result = await sendMessage(worker, { type: "WARM_OFFLINE" });
		ready = result.type === "WARM_RESULT" && result.ok === true;
	} catch (error) {
		console.warn("[pwa] Offline warm-up did not finish", error);
		// The reply timed out; an earlier complete copy may still be saved.
		ready = await isShellVerified();
	}
	setShellStatus(ready ? "ready" : "failed");
}

function warmOfflineShell(): Promise<void> {
	if (!registration || !navigator.onLine) return Promise.resolve();
	const worker = workerFor(registration);
	if (!worker) {
		setShellStatus("failed");
		return Promise.resolve();
	}
	if (!warming) {
		// A background re-warm keeps an earlier Ready; only a failure clears.
		if ($offline.get().shellStatus === "failed") setShellStatus("preparing");
		warming = attemptWarmUp(worker).finally(() => {
			warming = null;
		});
	}
	return warming;
}

function observeUpdates(
	registration: ServiceWorkerRegistration,
	updateWasPendingAtLaunch: boolean,
): void {
	if (
		shouldActivateWaitingWorker({
			hasWaitingWorker: Boolean(registration.waiting),
			updateWasPendingAtLaunch,
		})
	) {
		let reloading = false;
		navigator.serviceWorker.addEventListener("controllerchange", () => {
			if (reloading) return;
			reloading = true;
			window.location.reload();
		});
		registration.waiting?.postMessage({ type: "ACTIVATE_UPDATE" });
		localStorage.removeItem(UPDATE_PENDING_KEY);
	}

	registration.addEventListener("updatefound", () => {
		const installing = registration.installing;
		if (!installing) return;
		installing.addEventListener("statechange", () => {
			if (
				installing.state === "installed" &&
				navigator.serviceWorker.controller
			) {
				// Activation is intentionally deferred. A future app launch sees this
				// marker and promotes the already-waiting worker.
				localStorage.setItem(UPDATE_PENDING_KEY, "true");
			}
		});
	});
}

/** Covers comics downloaded before persistence was first requested. */
async function persistExistingDownloads(): Promise<void> {
	if (!isOfflineStorageSupported()) return;
	if ((await offlineComics.count()) > 0) await requestPersistentStorage();
}

function bindLogoutPurge(): void {
	for (const form of document.querySelectorAll<HTMLFormElement>(
		"form[data-purge-offline-on-submit]",
	)) {
		if (form.dataset.purgeBound === "true") continue;
		form.dataset.purgeBound = "true";
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			const submitter = (event as SubmitEvent).submitter;
			if (submitter instanceof HTMLButtonElement) submitter.disabled = true;
			try {
				await purgeOfflineContent();
			} finally {
				HTMLFormElement.prototype.submit.call(form);
			}
		});
	}
}

/** Logout-only purge of every downloaded comic, saved progress and cached page. */
export async function purgeOfflineContent(): Promise<void> {
	setShellStatus("preparing");
	await clearOfflineData();
}

export async function initialisePwa(): Promise<void> {
	bindLogoutPurge();
	if (started) return;
	started = true;

	setOnline();
	window.addEventListener("offline", setOnline);
	window.addEventListener("online", () => {
		setOnline();
		void warmOfflineShell();
		void syncPendingProgress();
	});
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "visible") void syncPendingProgress();
	});
	document.addEventListener("astro:page-load", bindLogoutPurge);
	void syncPendingProgress();
	void persistExistingDownloads().catch((error) =>
		console.warn("[pwa] Could not request persistent storage", error),
	);

	if (!("serviceWorker" in navigator)) return;
	await registerWorker(localStorage.getItem(UPDATE_PENDING_KEY) === "true");
}

/**
 * Resolves the registration's active worker, waiting for a first install.
 * Resolves null when that install fails, where `serviceWorker.ready` would
 * never settle.
 */
function activeWorker(
	registration: ServiceWorkerRegistration,
): Promise<ServiceWorker | null> {
	if (registration.active) return Promise.resolve(registration.active);
	const pending = registration.installing ?? registration.waiting;
	if (!pending) return Promise.resolve(null);
	return new Promise((resolve) => {
		pending.addEventListener("statechange", () => {
			if (pending.state === "activated") resolve(pending);
			else if (pending.state === "redundant") resolve(null);
		});
	});
}

async function registerWorker(
	updateWasPendingAtLaunch: boolean,
): Promise<void> {
	try {
		const registered = await navigator.serviceWorker.register("/sw.js", {
			scope: "/",
			updateViaCache: "none",
		});
		registration = registered;
		if (!observingUpdates) {
			observingUpdates = true;
			observeUpdates(
				registered,
				updateWasPendingAtLaunch || Boolean(registered.waiting),
			);
		}

		if (!(await activeWorker(registered))) {
			throw new Error("Service worker installation failed");
		}
		if (await isShellVerified()) setShellStatus("ready");
		if (navigator.onLine) await warmOfflineShell();
	} catch (error) {
		console.warn("[pwa] Service worker registration failed", error);
		setShellStatus("failed");
	}
}

/**
 * Retries a failed preparation from the header's Retry control. Without an
 * active worker (registration or first install failed) it registers again.
 */
export async function retryOfflinePreparation(): Promise<void> {
	if (registration && workerFor(registration)) return warmOfflineShell();
	setShellStatus("preparing");
	await registerWorker(false);
}
