import { retryOfflinePreparation } from "@lib/pwa/client";
import { derivePwaUiStatus, type PwaUiStatus } from "@lib/pwa/lifecycle";
import { useStore } from "@nanostores/preact";
import { $offline } from "@stores/offline.store";

const STATUS_LABELS: Record<PwaUiStatus, { short: string; long: string }> = {
	offline: { short: "Offline", long: "Offline" },
	preparing: { short: "Saving", long: "Preparing offline" },
	ready: { short: "Ready", long: "Ready offline" },
	failed: { short: "Failed", long: "Offline failed" },
	unavailable: { short: "Online", long: "Online only" },
};

const NEUTRAL_PILL = "border-slate-700 bg-slate-800 text-slate-300";
const PROBLEM_PILL = "border-red-900/80 bg-red-950 text-red-300";

const STATUS_CLASSES: Record<PwaUiStatus, string> = {
	offline: "border-amber-500/50 bg-amber-500/10 text-amber-400",
	preparing: NEUTRAL_PILL,
	ready: NEUTRAL_PILL,
	failed: PROBLEM_PILL,
	unavailable: PROBLEM_PILL,
};

/** A 48px touch target wrapping a compact header pill. */
const HEADER_ACTION =
	"group inline-flex h-12 shrink-0 items-center focus-visible:outline-none";
const ACTION_PILL =
	"inline-flex h-7 items-center border px-2 text-[10px] font-bold uppercase tracking-widest transition-colors group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-amber-500";

function describeUnsynced(pending: number, failed: number): string {
	const waiting = `${pending} reading progress ${pending === 1 ? "update" : "updates"} waiting to sync`;
	return failed > 0 ? `${waiting}, ${failed} failed` : waiting;
}

/**
 * Header connectivity pill, unsynced progress count and sign-in prompt. A
 * failed offline preparation offers Retry next to the pill.
 */
export function SyncStatus() {
	const { online, shellStatus, pendingProgress, failedProgress, authRequired } =
		useStore($offline);
	const status = derivePwaUiStatus({
		online,
		shell: shellStatus,
		supported: "serviceWorker" in navigator,
	});
	const unsynced = pendingProgress + failedProgress;
	const label = STATUS_LABELS[status];

	return (
		<>
			{authRequired && (
				<a href="/login" class={HEADER_ACTION}>
					<span
						class={`${ACTION_PILL} border-amber-500/50 bg-amber-500/10 text-amber-500 group-hover:border-amber-400 group-hover:text-amber-400`}
					>
						Sign in to sync
					</span>
				</a>
			)}
			<span
				hidden={unsynced === 0}
				role="status"
				aria-live="polite"
				aria-atomic="true"
				aria-label={describeUnsynced(pendingProgress, failedProgress)}
				class={`inline-flex h-7 min-w-7 items-center justify-center px-2 text-[10px] font-black tabular-nums ${
					failedProgress > 0
						? "bg-red-900 text-red-200"
						: "bg-amber-500 text-slate-950"
				}`}
			>
				{unsynced}
			</span>
			<div
				role="status"
				aria-live="polite"
				aria-atomic="true"
				data-status={status}
				class={`mr-1 inline-flex h-7 shrink-0 items-center gap-1.5 border px-2 text-[10px] font-bold uppercase tracking-widest ${STATUS_CLASSES[status]}`}
			>
				<span class="h-1.5 w-1.5 bg-current" aria-hidden="true"></span>
				<span class="sm:hidden">{label.short}</span>
				<span class="hidden sm:inline">{label.long}</span>
			</div>
			{status === "failed" && (
				<button
					type="button"
					onClick={() => void retryOfflinePreparation()}
					class={HEADER_ACTION}
				>
					<span
						class={`${ACTION_PILL} ${NEUTRAL_PILL} group-hover:border-amber-500 group-hover:text-amber-500`}
					>
						Retry<span class="sr-only"> offline setup</span>
					</span>
				</button>
			)}
		</>
	);
}
