/** Whether the offline shell needed to read downloads is saved on this device. */
export type OfflineShellStatus = "preparing" | "ready" | "failed";

export type PwaUiStatus =
	| "offline"
	| "preparing"
	| "ready"
	| "failed"
	| "unavailable";

export interface PwaUiStateInput {
	online: boolean;
	shell: OfflineShellStatus;
	supported: boolean;
}

export function derivePwaUiStatus({
	online,
	shell,
	supported,
}: PwaUiStateInput): PwaUiStatus {
	if (!online) return "offline";
	if (!supported) return "unavailable";
	return shell;
}

export function shouldActivateWaitingWorker({
	hasWaitingWorker,
	updateWasPendingAtLaunch,
}: {
	hasWaitingWorker: boolean;
	updateWasPendingAtLaunch: boolean;
}): boolean {
	return hasWaitingWorker && updateWasPendingAtLaunch;
}
