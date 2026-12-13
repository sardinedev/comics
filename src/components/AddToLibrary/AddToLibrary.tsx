import { Icon } from "@components/Icon/Icon";
import { useStore } from "@nanostores/preact";
import { $isOffline } from "@stores/offline.store";
import { useCallback, useEffect, useId, useRef, useState } from "preact/hooks";
import { addSeriesToLibrary, isSeriesIndexed } from "./addToLibrary.utils";

type AddState =
	| "idle"
	| "submitting"
	| "accepted"
	| "already-added"
	| "indexed"
	| "failed"
	| "auth-required";

const LABELS: Record<AddState, string> = {
	idle: "Add to library",
	submitting: "Adding…",
	accepted: "Sent to Mylar",
	"already-added": "In Mylar",
	indexed: "In library",
	failed: "Retry add",
	"auth-required": "Add to library",
};

const ICONS: Record<AddState, string> = {
	idle: "add",
	submitting: "add",
	accepted: "sync",
	"already-added": "sync",
	indexed: "tick",
	failed: "add",
	"auth-required": "add",
};

const AWAITING_SYNC =
	"It appears in your library after the next scheduled sync.";

const MESSAGES: Partial<Record<AddState, string>> = {
	submitting: "Sending this series to Mylar…",
	accepted: `Mylar accepted this series. ${AWAITING_SYNC}`,
	"already-added": `Mylar already has this series. ${AWAITING_SYNC}`,
	indexed: "Now in your library.",
	failed: "Couldn’t add this series. Try again.",
	"auth-required": "Sign in again to add this series.",
};

/** States where Mylar has the series but the sync has not indexed it yet. */
const AWAITING_INDEX = new Set<AddState>(["accepted", "already-added"]);
/** States the button can act on; the others are settled or in flight. */
const ACTIONABLE = new Set<AddState>(["idle", "failed", "auth-required"]);

type AddToLibraryProps = {
	seriesId: string;
	/** Mylar already has issues for the series, so the page only awaits the sync. */
	inMylar?: boolean;
};

export function AddToLibrary({ seriesId, inMylar = false }: AddToLibraryProps) {
	const [state, setState] = useState<AddState>(
		inMylar ? "already-added" : "idle",
	);
	const offline = useStore($isOffline);
	const statusId = useId();
	const checking = useRef(false);

	const onClick = useCallback(async () => {
		setState("submitting");
		setState(await addSeriesToLibrary(seriesId));
	}, [seriesId]);

	// The sync runs on a schedule, so recheck when the reader returns to the tab
	// or reconnects instead of polling.
	useEffect(() => {
		if (!AWAITING_INDEX.has(state)) return;
		const recheck = async () => {
			if (
				checking.current ||
				document.visibilityState !== "visible" ||
				$isOffline.get()
			)
				return;
			checking.current = true;
			try {
				if (await isSeriesIndexed(seriesId)) setState("indexed");
			} finally {
				checking.current = false;
			}
		};
		document.addEventListener("visibilitychange", recheck);
		const unlisten = $isOffline.listen((isOffline) => {
			if (!isOffline) void recheck();
		});
		return () => {
			document.removeEventListener("visibilitychange", recheck);
			unlisten();
		};
	}, [state, seriesId]);

	// Adding needs Mylar, so offline the action waits rather than queueing.
	const unavailable = offline && ACTIONABLE.has(state);
	const statusMessage = unavailable ? null : MESSAGES[state];
	const isDisabled = offline || !ACTIONABLE.has(state);

	return (
		<div class="flex flex-wrap items-center gap-3">
			<button
				type="button"
				onClick={onClick}
				disabled={isDisabled}
				aria-describedby={statusMessage ? statusId : undefined}
				data-add-to-library-state={state}
				class="group flex min-h-11 items-center gap-2 bg-amber-500 px-5 py-2.5 text-sm font-bold uppercase tracking-widest text-slate-950 transition-colors hover:bg-amber-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-500 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-300"
			>
				<Icon name={ICONS[state]} />
				{unavailable ? "Available when online" : LABELS[state]}
			</button>
			{statusMessage && (
				<p
					id={statusId}
					role={state === "failed" ? "alert" : "status"}
					aria-live="polite"
					class={`text-xs font-bold uppercase tracking-widest ${
						state === "failed" ? "text-red-400" : "text-amber-500"
					}`}
				>
					{statusMessage}
					{state === "indexed" && (
						<>
							{" "}
							<a
								href={location.pathname + location.search}
								// Astro's ClientRouter would treat this as a same-page swap.
								data-astro-reload
								class="underline transition-colors hover:text-amber-400"
							>
								Reload to browse it
							</a>
						</>
					)}
				</p>
			)}
		</div>
	);
}
