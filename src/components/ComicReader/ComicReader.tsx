import { Icon } from "@components/Icon/Icon";
import {
	type SaveReadingProgressResult,
	saveReadingProgress,
} from "@lib/offline/progress-sync";
import { isQuotaExceededError } from "@lib/offline/storage";
import { useComputed, useSignal } from "@preact/signals";
import type {
	ComponentChildren,
	TargetedFocusEvent,
	TargetedMouseEvent,
	TargetedPointerEvent,
} from "preact";
import { useEffect, useId, useRef } from "preact/hooks";
import {
	clampZoomTranslation,
	classifySwipe,
	DOUBLE_TAP_MAX_DELAY_MS,
	getHalfPageZoomTarget,
	getHorizontalPanEdge,
	getPointZoomRegion,
	getTapZone,
	getZoomBounds,
	isDoublePageSpread,
	isDoubleTap,
	isTapGesture,
} from "./comicReader.gestures";
import type {
	ActiveGesture,
	ComicReaderProps,
	GesturePoint,
	ImageMetrics,
	ReaderZoomState,
} from "./comicReader.types";
import { downloadCbz, extractPages } from "./comicReader.utils";
import { resolveReaderStartPage } from "./offlineReader";

function defaultZoomState(): ReaderZoomState {
	return { region: null, scale: 1, translateX: 0, translateY: 0 };
}

/** Keyboard focus ring shared by the reader's buttons and links. */
const FOCUS_RING =
	"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-500";

/*
 * ReaderLayout draws edge to edge (viewport-fit=cover). The reader root
 * defines each edge's spacing once: the usual 16px or the device's safe-area
 * inset, whichever is larger. Edge-anchored overlays use these variables.
 */
const READER_EDGES =
	"[--edge-top:max(1rem,env(safe-area-inset-top))] [--edge-bottom:max(1rem,env(safe-area-inset-bottom))] [--edge-left:max(1rem,env(safe-area-inset-left))] [--edge-right:max(1rem,env(safe-area-inset-right))]";
const EDGE_X = "pl-(--edge-left) pr-(--edge-right)";

const HUD_PAGE_BUTTON = `flex h-10 w-10 items-center justify-center text-white/70 transition-colors hover:text-white focus-visible:text-white aria-disabled:pointer-events-none aria-disabled:text-white/20 ${FOCUS_RING}`;

/** Outcome of the latest progress save, as far as the reader needs to know. */
type ProgressSaveState = SaveReadingProgressResult["status"] | "unsaved";

function DismissButton({
	label = "Dismiss",
	onDismiss,
}: {
	label?: string;
	onDismiss: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onDismiss}
			class={`flex h-10 w-10 shrink-0 items-center justify-center text-white/80 hover:text-white focus-visible:text-white ${FOCUS_RING}`}
			aria-label={label}
		>
			<Icon name="close" />
		</button>
	);
}

/** A dismissible, non-blocking notice shown over the reader. */
function ReaderNotice({
	role,
	children,
	action,
	onDismiss,
}: {
	role: "status" | "alert";
	children: ComponentChildren;
	action?: ComponentChildren;
	onDismiss: () => void;
}) {
	return (
		<div
			role={role}
			class="pointer-events-auto mx-auto flex w-full max-w-xl items-center justify-between gap-2 border-b border-slate-700 bg-black/80 py-1 pl-4 pr-1 backdrop-blur-sm"
		>
			<p
				class={`text-sm ${role === "alert" ? "text-red-400" : "text-slate-300"}`}
			>
				{children}
			</p>
			<div class="flex shrink-0 items-center">
				{action}
				<DismissButton onDismiss={onDismiss} />
			</div>
		</div>
	);
}

export function ComicReader({
	issueId,
	initialPage,
	initialProgressUpdatedAt,
	nextIssue,
	hasUndownloadedNextIssue = false,
	offlineMode = false,
	cacheMetadata,
}: ComicReaderProps) {
	const currentPage = useSignal(0);
	const downloadProgress = useSignal(0);
	const error = useSignal<string | null>(null);
	const saveError = useSignal<string | null>(null);
	const progressSaveState = useSignal<ProgressSaveState>("queued");
	const progressNoticeDismissed = useSignal(false);
	const isRetryingProgress = useSignal(false);
	const imageMetrics = useSignal<ImageMetrics | null>(null);
	const isFullscreen = useSignal(false);
	const isPanning = useSignal(false);
	const isLoading = useSignal(true);
	const pages = useSignal<string[]>([]);
	const phase = useSignal<"downloading" | "extracting" | "ready">(
		"downloading",
	);
	const showHomeScreenHint = useSignal(false);
	const showUI = useSignal(true);
	/** The final-page panel was dismissed to see the artwork. */
	const endPanelDismissed = useSignal(false);
	const supportsFullscreen = useSignal(false);
	const zoom = useSignal<ReaderZoomState>(defaultZoomState());

	const pageLabel = useComputed(
		() => `${currentPage.value + 1} / ${pages.value.length}`,
	);
	const isFirstPage = useComputed(() => currentPage.value === 0);
	/** No later page to turn to (also true for an empty archive). */
	const isAtEnd = useComputed(
		() => currentPage.value >= pages.value.length - 1,
	);
	const isLastPage = useComputed(
		() =>
			pages.value.length > 0 && currentPage.value === pages.value.length - 1,
	);

	const keyboardHelpId = useId();
	const scrollViewportRef = useRef<HTMLDivElement>(null);
	const pageRefs = useRef<(HTMLDivElement | null)[]>([]);
	const imageRefs = useRef<(HTMLImageElement | null)[]>([]);

	const lastSavedPageRef = useRef<number | null>(null);
	/** Identifies the newest save so slower, older responses are ignored. */
	const progressSaveIdRef = useRef(0);
	const activeGestureRef = useRef<ActiveGesture | null>(null);
	const lastTapRef = useRef<GesturePoint | null>(null);
	const pendingTapTimeoutRef = useRef<number | null>(null);
	const scrollRafRef = useRef<number | null>(null);
	const suppressClickRef = useRef(false);
	const suppressClickTimeoutRef = useRef<number | null>(null);
	/** A pointer press on a reader control is waiting for its click. */
	const pointerPressRef = useRef(false);
	/** Set while the reader itself moves focus to the pages. */
	const movingFocusToPagesRef = useRef(false);

	/** A dismissed notice stays hidden until the save outcome changes. */
	function setProgressSaveState(state: ProgressSaveState) {
		if (progressSaveState.value === state) return;
		progressSaveState.value = state;
		progressNoticeDismissed.value = false;
	}

	/**
	 * Saves the current page locally; saving also syncs it when online. If this
	 * device can't store it, it is saved online only, and a failure leaves the
	 * page unsaved so the next page turn (or Retry) tries again.
	 */
	function persistProgress() {
		if (pages.value.length === 0) return;
		if (lastSavedPageRef.current === currentPage.value) return;
		const savingPage = currentPage.value;
		const saveId = ++progressSaveIdRef.current;
		lastSavedPageRef.current = savingPage;
		saveReadingProgress({
			issueId,
			currentPage: savingPage + 1,
			totalPages: pages.value.length,
		}).then(
			(result) => {
				if (saveId !== progressSaveIdRef.current) return;
				isRetryingProgress.value = false;
				setProgressSaveState(result.status);
			},
			(saveFailure) => {
				// A newer save replaced this one and owns the outcome.
				if (saveId !== progressSaveIdRef.current) return;
				console.warn("[reader] Could not save reading progress", saveFailure);
				lastSavedPageRef.current = null;
				isRetryingProgress.value = false;
				setProgressSaveState("unsaved");
			},
		);
	}

	function retryProgressSave() {
		isRetryingProgress.value = true;
		persistProgress();
	}

	function clearPendingTap() {
		if (pendingTapTimeoutRef.current !== null) {
			window.clearTimeout(pendingTapTimeoutRef.current);
			pendingTapTimeoutRef.current = null;
		}
		lastTapRef.current = null;
	}

	function resetZoom() {
		zoom.value = defaultZoomState();
		isPanning.value = false;
	}

	function measureImage() {
		const container = scrollViewportRef.current;
		const image = imageRefs.current[currentPage.value];
		if (
			!container ||
			!image ||
			image.naturalWidth <= 0 ||
			image.naturalHeight <= 0
		)
			return;

		const rect = container.getBoundingClientRect();
		const metrics: ImageMetrics = {
			container: {
				width: rect.width || container.clientWidth || window.innerWidth,
				height: rect.height || container.clientHeight || window.innerHeight,
			},
			natural: {
				width: image.naturalWidth,
				height: image.naturalHeight,
			},
		};

		imageMetrics.value = metrics;

		if (!zoom.value.region) return;
		if (!isDoublePageSpread(metrics.natural)) {
			resetZoom();
			return;
		}

		zoom.value = getHalfPageZoomTarget(metrics, zoom.value.region);
	}

	function getPointerPoint(
		event: TargetedPointerEvent<HTMLDivElement>,
	): GesturePoint {
		return { x: event.clientX, y: event.clientY, time: event.timeStamp };
	}

	function suppressNextClick() {
		suppressClickRef.current = true;
		if (suppressClickTimeoutRef.current !== null) {
			window.clearTimeout(suppressClickTimeoutRef.current);
		}
		suppressClickTimeoutRef.current = window.setTimeout(() => {
			suppressClickRef.current = false;
			suppressClickTimeoutRef.current = null;
		}, 700);
	}

	function ignoreSuppressedClick(
		event: TargetedMouseEvent<HTMLDivElement>,
	): boolean {
		if (!suppressClickRef.current) return false;
		event.preventDefault();
		event.stopPropagation();
		suppressClickRef.current = false;
		return true;
	}

	function getTapX(point: GesturePoint): { x: number; width: number } | null {
		const viewport = scrollViewportRef.current;
		if (!viewport) return null;
		const rect = viewport.getBoundingClientRect();
		return {
			x: point.x - rect.left,
			width: rect.width || window.innerWidth,
		};
	}

	function handleSingleTap(point: GesturePoint) {
		const tap = getTapX(point);
		if (!tap) return;
		const zone = getTapZone(tap.x, tap.width);

		if (zoom.value.region) {
			if (zone === "controls") toggleUI();
			return;
		}

		if (zone === "previous") goPrev();
		else if (zone === "next") goNext();
		else toggleUI();
	}

	function handleDoubleTap(point: GesturePoint) {
		const tap = getTapX(point);
		const metrics = imageMetrics.value;
		if (!tap || !metrics) return;

		if (!isDoublePageSpread(metrics.natural)) {
			if (zoom.value.region) resetZoom();
			return;
		}

		const region = getPointZoomRegion(tap.x, tap.width);
		if (zoom.value.region === region) {
			resetZoom();
			return;
		}

		zoom.value = getHalfPageZoomTarget(metrics, region);
		showUI.value = false;
	}

	function handleTap(point: GesturePoint) {
		if (isDoubleTap(lastTapRef.current, point)) {
			clearPendingTap();
			handleDoubleTap(point);
			return;
		}

		lastTapRef.current = point;
		if (pendingTapTimeoutRef.current !== null) {
			window.clearTimeout(pendingTapTimeoutRef.current);
		}

		pendingTapTimeoutRef.current = window.setTimeout(() => {
			pendingTapTimeoutRef.current = null;
			lastTapRef.current = null;
			handleSingleTap(point);
		}, DOUBLE_TAP_MAX_DELAY_MS);
	}

	function scrollPageIntoView(pageIndex: number) {
		const viewport = scrollViewportRef.current;
		const page = pageRefs.current[pageIndex];
		if (!viewport || !page) return;

		viewport.scrollTo({
			left: page.offsetLeft,
			top: 0,
			behavior: "auto",
		});
	}

	/** Turning the page also brings back a dismissed final-page panel. */
	function setCurrentPage(pageIndex: number) {
		// The panel unmounts when leaving the last page; keep focus in the reader.
		if (document.activeElement?.closest("[data-reader-end-panel]"))
			focusPages();
		currentPage.value = pageIndex;
		endPanelDismissed.value = false;
	}

	function goToPage(pageIndex: number) {
		if (pages.value.length === 0) return;
		const nextPage = Math.max(0, Math.min(pageIndex, pages.value.length - 1));
		if (nextPage === currentPage.value) return;
		clearPendingTap();
		setCurrentPage(nextPage);
		resetZoom();
		window.requestAnimationFrame(() => scrollPageIntoView(nextPage));
	}

	function syncCurrentPageFromScroll() {
		const viewport = scrollViewportRef.current;
		if (!viewport || pages.value.length === 0 || zoom.value.region) return;

		const viewportCenter = viewport.scrollLeft + viewport.clientWidth / 2;
		let nearestPage = currentPage.value;
		let nearestDistance = Number.POSITIVE_INFINITY;

		for (let index = 0; index < pages.value.length; index += 1) {
			const page = pageRefs.current[index];
			if (!page) continue;
			const pageCenter = page.offsetLeft + page.offsetWidth / 2;
			const distance = Math.abs(pageCenter - viewportCenter);
			if (distance < nearestDistance) {
				nearestDistance = distance;
				nearestPage = index;
			}
		}

		if (nearestPage !== currentPage.value) {
			clearPendingTap();
			setCurrentPage(nearestPage);
		}
	}

	function handleScroll() {
		if (scrollRafRef.current !== null) return;
		scrollRafRef.current = window.requestAnimationFrame(() => {
			scrollRafRef.current = null;
			syncCurrentPageFromScroll();
		});
	}

	useEffect(() => {
		supportsFullscreen.value =
			typeof document.documentElement.requestFullscreen === "function";
		lastSavedPageRef.current = null;
		saveError.value = null;
		progressSaveIdRef.current += 1;
		isRetryingProgress.value = false;
		setProgressSaveState("queued");

		let cancelled = false;
		let createdUrls: string[] = [];

		(async () => {
			try {
				const [cbz, savedStartPage] = await Promise.all([
					downloadCbz(
						issueId,
						(ratio) => {
							downloadProgress.value = ratio;
						},
						cacheMetadata,
						{
							onSaveError: (saveFailure) => {
								if (cancelled) return;
								saveError.value = isQuotaExceededError(saveFailure)
									? "Storage is full, so this comic wasn’t saved for offline reading. Free space on the Cache page."
									: "This comic couldn’t be saved for offline reading.";
							},
						},
					),
					resolveReaderStartPage(
						issueId,
						initialPage,
						initialProgressUpdatedAt,
					),
				]);
				if (cancelled) return;

				phase.value = "extracting";
				const urls = await extractPages(cbz);
				if (cancelled) {
					for (const url of urls) URL.revokeObjectURL(url);
					return;
				}

				createdUrls = urls;
				pageRefs.current = new Array<HTMLDivElement | null>(urls.length).fill(
					null,
				);
				imageRefs.current = new Array<HTMLImageElement | null>(
					urls.length,
				).fill(null);
				pages.value = urls;
				const startPage = Math.max(
					0,
					Math.min(savedStartPage - 1, urls.length - 1),
				);
				setCurrentPage(startPage);
				phase.value = "ready";
				isLoading.value = false;
				showUI.value = false;
			} catch (err) {
				if (cancelled) return;
				error.value =
					err instanceof Error ? err.message : "Failed to load comic";
				isLoading.value = false;
			}
		})();

		return () => {
			cancelled = true;
			for (const url of createdUrls) URL.revokeObjectURL(url);
		};
	}, [issueId, initialPage, initialProgressUpdatedAt, cacheMetadata]);

	useEffect(() => {
		if (isLoading.value || pages.value.length === 0) return;
		window.requestAnimationFrame(() => {
			scrollPageIntoView(currentPage.value);
			measureImage();
		});
	}, [isLoading.value, pages.value.length]);

	useEffect(() => {
		if (!isLoading.value && pages.value.length > 0) persistProgress();
	}, [currentPage.value, isLoading.value, pages.value.length]);

	useEffect(() => {
		window.requestAnimationFrame(measureImage);
	}, [currentPage.value]);

	useEffect(() => {
		const onResize = () => measureImage();
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	useEffect(() => {
		return () => {
			clearPendingTap();
			if (scrollRafRef.current !== null) {
				window.cancelAnimationFrame(scrollRafRef.current);
			}
			if (suppressClickTimeoutRef.current !== null) {
				window.clearTimeout(suppressClickTimeoutRef.current);
			}
		};
	}, []);

	useEffect(() => {
		const handler = (e: KeyboardEvent) => {
			// Leave browser/OS shortcuts (Cmd+F, Alt+Arrow…) alone.
			if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;

			if (e.key === " ") {
				// Space belongs to a focused control (it activates buttons), so it
				// only turns the page from the pages themselves or the bare document.
				const target = e.target;
				if (target !== scrollViewportRef.current && target !== document.body)
					return;
				e.preventDefault();
				goNext();
			} else if (e.key === "ArrowRight") {
				e.preventDefault();
				goNext();
			} else if (e.key === "ArrowLeft") {
				e.preventDefault();
				goPrev();
			} else if (e.key === "Escape") {
				if (document.fullscreenElement) {
					e.preventDefault();
					exitFullscreen();
				} else {
					navigateBack();
				}
			} else if (e.key === "f" || e.key === "F") {
				toggleFullscreen();
			}
		};
		window.addEventListener("keydown", handler);
		return () => window.removeEventListener("keydown", handler);
	}, []);

	useEffect(() => {
		const handler = () => {
			isFullscreen.value = !!document.fullscreenElement;
		};
		document.addEventListener("fullscreenchange", handler);
		return () => document.removeEventListener("fullscreenchange", handler);
	}, []);

	function toggleFullscreen() {
		if (!supportsFullscreen.value) return;
		if (!document.fullscreenElement) {
			document.documentElement.requestFullscreen().catch((err) => {
				console.warn("Failed to enter fullscreen", err);
			});
		} else {
			exitFullscreen();
		}
	}

	function exitFullscreen() {
		document.exitFullscreen().catch((err) => {
			console.warn("Failed to exit fullscreen", err);
		});
	}

	function goNext() {
		goToPage(currentPage.value + 1);
	}

	function goPrev() {
		goToPage(currentPage.value - 1);
	}

	function navigateBack() {
		window.location.href = offlineMode ? "/cache" : `/comic/${issueId}`;
	}

	/** Bringing the controls back also brings back a dismissed final-page panel. */
	function showControls() {
		showUI.value = true;
		endPanelDismissed.value = false;
	}

	function toggleUI() {
		if (showUI.value) showUI.value = false;
		else showControls();
	}

	/**
	 * Moves focus to the pages from inside the reader. That isn't the user
	 * arriving by keyboard, so it must not reveal the controls.
	 */
	function focusPages() {
		movingFocusToPagesRef.current = true;
		scrollViewportRef.current?.focus({ preventScroll: true });
		movingFocusToPagesRef.current = false;
	}

	/** Hides the final-page panel; focus moves to the pages, not <body>. */
	function dismissEndPanel() {
		endPanelDismissed.value = true;
		focusPages();
	}

	function handleViewportClick(event: TargetedMouseEvent<HTMLDivElement>) {
		if (ignoreSuppressedClick(event)) return;
		if (event.button !== 0) return;

		handleTap({ x: event.clientX, y: event.clientY, time: event.timeStamp });
	}

	function handleViewportKeyDown(event: KeyboardEvent) {
		if (event.key !== "Enter" || event.target !== event.currentTarget) return;
		event.preventDefault();
		toggleUI();
	}

	/**
	 * Reaching the pages by keyboard from outside the reader reveals the
	 * controls; coming back from a control keeps the user's show/hide choice.
	 */
	function handleViewportFocus(event: TargetedFocusEvent<HTMLDivElement>) {
		if (movingFocusToPagesRef.current) return;
		const viewport = event.currentTarget;
		const from = event.relatedTarget;
		if (from instanceof Node && viewport.parentElement?.contains(from)) return;
		if (viewport.matches(":focus-visible")) showControls();
	}

	function isReaderControl(target: EventTarget | null) {
		return target instanceof Element && !!target.closest("button, a");
	}

	/**
	 * A pointer press on a reader control doesn't focus it (a focus-revealed
	 * HUD bar stays put until the click lands). Once that click has run, focus
	 * returns to the pages so Space keeps turning pages, not re-pressing a
	 * control that held focus before.
	 */
	function holdFocusDuringPointerPress(
		event: TargetedMouseEvent<HTMLDivElement>,
	) {
		pointerPressRef.current = isReaderControl(event.target);
		if (pointerPressRef.current) event.preventDefault();
	}

	function returnFocusAfterPointerPress(
		event: TargetedMouseEvent<HTMLDivElement>,
	) {
		const pointerPressed = pointerPressRef.current;
		pointerPressRef.current = false;
		// Keyboard activation fires a click with detail 0; it keeps focus.
		if (!pointerPressed || event.detail === 0) return;
		if (isReaderControl(event.target)) focusPages();
	}

	function handlePointerDown(event: TargetedPointerEvent<HTMLDivElement>) {
		if (event.pointerType === "mouse" || !event.isPrimary) return;

		suppressNextClick();
		const point = getPointerPoint(event);
		const bounds =
			zoom.value.region && imageMetrics.value
				? getZoomBounds(imageMetrics.value, zoom.value.scale)
				: null;

		activeGestureRef.current = {
			pointerId: event.pointerId,
			start: point,
			zoomStart: zoom.value,
			edgeAtStart: bounds
				? getHorizontalPanEdge(zoom.value.translateX, bounds)
				: null,
		};
		isPanning.value = !!zoom.value.region;

		if (zoom.value.region) {
			event.preventDefault();
			try {
				event.currentTarget.setPointerCapture(event.pointerId);
			} catch {
				// Synthetic browser-test events may not create a capturable pointer.
			}
		}
	}

	function handlePointerMove(event: TargetedPointerEvent<HTMLDivElement>) {
		const active = activeGestureRef.current;
		const metrics = imageMetrics.value;
		if (
			!active ||
			active.pointerId !== event.pointerId ||
			!active.zoomStart.region ||
			!metrics
		)
			return;

		const point = getPointerPoint(event);
		const bounds = getZoomBounds(metrics, active.zoomStart.scale);
		const translation = clampZoomTranslation(
			active.zoomStart.translateX + point.x - active.start.x,
			active.zoomStart.translateY + point.y - active.start.y,
			bounds,
		);

		zoom.value = {
			...zoom.value,
			translateX: translation.translateX,
			translateY: translation.translateY,
		};
		event.preventDefault();
	}

	function finishPointerGesture(event: TargetedPointerEvent<HTMLDivElement>) {
		const active = activeGestureRef.current;
		if (!active || active.pointerId !== event.pointerId) return;

		const end = getPointerPoint(event);
		const swipe = classifySwipe(active.start, end);
		const wasZoomed = !!active.zoomStart.region;
		activeGestureRef.current = null;
		isPanning.value = false;

		if (wasZoomed) {
			try {
				event.currentTarget.releasePointerCapture(event.pointerId);
			} catch {
				// Synthetic browser-test events may not hold pointer capture.
			}
		}

		if (wasZoomed) {
			if (swipe === "previous" && active.edgeAtStart === "left") goPrev();
			else if (swipe === "next" && active.edgeAtStart === "right") goNext();
			else if (isTapGesture(active.start, end)) handleTap(end);
			return;
		}

		if (isTapGesture(active.start, end)) handleTap(end);
	}

	function cancelPointerGesture(event: TargetedPointerEvent<HTMLDivElement>) {
		if (activeGestureRef.current?.pointerId !== event.pointerId) return;
		activeGestureRef.current = null;
		isPanning.value = false;
	}

	if (isLoading.value) {
		return (
			<div
				class="flex h-dvh w-dvw flex-col items-center justify-center gap-6"
				role="status"
				aria-live="polite"
			>
				<p class="text-sm font-bold uppercase tracking-widest text-slate-400">
					{phase.value === "downloading" ? "Downloading…" : "Extracting pages…"}
				</p>
				<div
					class="h-1 w-64 overflow-hidden bg-slate-800"
					role="progressbar"
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={Math.round(downloadProgress.value * 100)}
					aria-label={
						phase.value === "downloading"
							? "Download progress"
							: "Extraction progress"
					}
				>
					<div
						class="h-full bg-amber-500 transition-[width] duration-200"
						style={{ width: `${Math.round(downloadProgress.value * 100)}%` }}
					/>
				</div>
				<p class="text-xs tabular-nums text-slate-400">
					{Math.round(downloadProgress.value * 100)}%
				</p>
			</div>
		);
	}

	if (error.value) {
		return (
			<div
				class="flex h-dvh w-dvw flex-col items-center justify-center gap-4"
				role="alert"
			>
				<p class="text-sm text-red-400">{error.value}</p>
				<a
					href={offlineMode ? "/cache" : `/comic/${issueId}`}
					class="text-sm font-semibold text-amber-500 hover:underline"
				>
					{offlineMode ? "Back to saved comics" : "Back to issue"}
				</a>
			</div>
		);
	}

	const progressNotice = progressNoticeDismissed.value
		? null
		: progressSaveState.value;
	const isZoomed = !!zoom.value.region;
	const currentImageTransform = zoom.value.region
		? `translate3d(${zoom.value.translateX}px, ${zoom.value.translateY}px, 0) scale(${zoom.value.scale})`
		: undefined;
	const showEndPanel =
		isLastPage.value &&
		!endPanelDismissed.value &&
		(!!nextIssue || hasUndownloadedNextIssue);
	const hudHiddenClass = showUI.value
		? ""
		: "opacity-0 has-[:focus-visible]:opacity-100";
	const hudControlsClass = showUI.value
		? "pointer-events-auto"
		: "group-has-[:focus-visible]:pointer-events-auto";

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: delegated focus handling for the reader's own buttons; it has no action of its own.
		// biome-ignore lint/a11y/useKeyWithClickEvents: keyboard activation keeps focus on the control by design, so there is no key equivalent.
		<div
			class={`relative h-dvh w-dvw select-none bg-black ${READER_EDGES}`}
			onMouseDown={holdFocusDuringPointerPress}
			onClick={returnFocusAfterPointerPress}
		>
			<div
				ref={scrollViewportRef}
				role="application"
				aria-label="Comic reader pages"
				aria-describedby={keyboardHelpId}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: role="application" is the focus target for the page-turn and controls shortcuts.
				tabIndex={0}
				class={`peer flex h-full w-full snap-x outline-none snap-mandatory bg-black [-webkit-overflow-scrolling:touch] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${
					isZoomed
						? "overflow-hidden touch-none"
						: "cursor-pointer touch-pan-x overflow-x-auto overflow-y-hidden overscroll-x-contain"
				}`}
				data-reader-gesture-layer="true"
				data-reader-scroll-viewport="true"
				onClick={handleViewportClick}
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={finishPointerGesture}
				onPointerCancel={cancelPointerGesture}
				onKeyDown={handleViewportKeyDown}
				onFocus={handleViewportFocus}
				onScroll={handleScroll}
				style={{
					display: "flex",
					height: "100%",
					overflowX: isZoomed ? "hidden" : "auto",
					overflowY: "hidden",
					scrollSnapType: "x mandatory",
					width: "100%",
				}}
			>
				{pages.value.map((pageUrl, index) => {
					const isCurrentPage = index === currentPage.value;
					const shouldLoadEagerly = Math.abs(index - currentPage.value) <= 1;
					return (
						<div
							key={pageUrl}
							ref={(element) => {
								pageRefs.current[index] = element;
							}}
							class="flex h-full w-full shrink-0 snap-center items-center justify-center overflow-hidden"
							aria-hidden={isCurrentPage ? undefined : true}
							data-current-page={isCurrentPage ? "true" : undefined}
							data-reader-page={index + 1}
							style={{
								height: "100%",
								minWidth: "100%",
								scrollSnapAlign: "center",
								width: "100%",
							}}
						>
							<img
								ref={(element) => {
									imageRefs.current[index] = element;
								}}
								src={pageUrl}
								alt={`Page ${index + 1}`}
								class="max-h-full max-w-full object-contain will-change-transform"
								draggable={false}
								data-current-page={isCurrentPage ? "true" : undefined}
								data-zoom-region={
									isCurrentPage ? (zoom.value.region ?? undefined) : undefined
								}
								loading={shouldLoadEagerly ? "eager" : "lazy"}
								decoding="async"
								onLoad={() => {
									if (isCurrentPage) measureImage();
								}}
								style={
									isCurrentPage
										? {
												transform: currentImageTransform,
												transformOrigin: "center center",
												transition: isPanning.value
													? "none"
													: "transform 150ms ease-in-out",
											}
										: undefined
								}
							/>
						</div>
					);
				})}
			</div>
			{/* Focus frame for the pages: an outline on the scroller itself would be painted under the page images. */}
			<div
				aria-hidden="true"
				data-reader-focus-frame="true"
				class="pointer-events-none absolute inset-0 z-10 hidden outline-2 -outline-offset-2 outline-amber-500 peer-focus-visible:block"
			/>
			<p id={keyboardHelpId} class="sr-only">
				Arrow keys or Space turn pages. Enter shows or hides the controls.
				{supportsFullscreen.value && " F toggles fullscreen."} Escape closes the
				reader.
			</p>

			{/* Hover-only edge arrows for pointers; keyboard and assistive tech use the HUD's page buttons. */}
			<button
				type="button"
				onClick={goPrev}
				disabled={isFirstPage.value}
				tabIndex={-1}
				aria-hidden="true"
				class="pointer-events-auto absolute left-[calc(var(--edge-left)-0.25rem)] top-1/2 z-20 hidden h-10 w-10 -translate-y-1/2 items-center justify-center text-white/70 opacity-0 transition-opacity hover:text-white disabled:pointer-events-none disabled:opacity-0 [@media(hover:hover)]:flex [@media(hover:hover)]:hover:opacity-100"
				aria-label="Previous page"
			>
				<Icon name="chevron-left" />
			</button>
			<button
				type="button"
				onClick={goNext}
				disabled={isAtEnd.value}
				tabIndex={-1}
				aria-hidden="true"
				class="pointer-events-auto absolute right-[calc(var(--edge-right)-0.25rem)] top-1/2 z-20 hidden h-10 w-10 -translate-y-1/2 items-center justify-center text-white/70 opacity-0 transition-opacity hover:text-white disabled:pointer-events-none disabled:opacity-0 [@media(hover:hover)]:flex [@media(hover:hover)]:hover:opacity-100"
				aria-label="Next page"
			>
				<Icon name="chevron-right" />
			</button>

			{/*
			 * The HUD stays mounted so its controls remain in the tab order and
			 * accessibility tree; while hidden, a bar reappears when it holds focus.
			 */}
			<div
				class={`group pointer-events-none absolute inset-x-0 top-0 z-20 bg-gradient-to-b from-black/80 to-transparent pb-12 pt-(--edge-top) ${hudHiddenClass}`}
			>
				<div class={`flex items-center gap-4 ${EDGE_X} ${hudControlsClass}`}>
					<button
						type="button"
						onClick={
							supportsFullscreen.value
								? toggleFullscreen
								: () => {
										showHomeScreenHint.value = !showHomeScreenHint.value;
									}
						}
						class={`flex h-10 w-10 items-center justify-center text-white/80 hover:text-white focus-visible:text-white [@media(display-mode:standalone)]:hidden ${FOCUS_RING}`}
						aria-label={
							isFullscreen.value ? "Exit fullscreen" : "Enter fullscreen"
						}
					>
						<Icon
							name={isFullscreen.value ? "fullscreen-exit" : "fullscreen"}
						/>
					</button>
					<button
						type="button"
						onClick={navigateBack}
						class={`ml-auto flex h-10 w-10 items-center justify-center text-white/80 hover:text-white focus-visible:text-white ${FOCUS_RING}`}
						aria-label="Close reader"
					>
						<Icon name="close" />
					</button>
				</div>
			</div>

			{/*
			 * Bottom stack: the iOS fullscreen hint and the final-page panel sit
			 * above the page controls (never over them); the panel can be
			 * dismissed to see the whole page.
			 */}
			<div class="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex flex-col">
				{showHomeScreenHint.value && (
					<div class={`pb-2 ${EDGE_X}`}>
						<div class="pointer-events-auto rounded-xl bg-slate-900/95 p-4 shadow-xl">
							<p class="mb-1 text-sm font-semibold text-white">
								Fullscreen on iOS
							</p>
							<p class="text-sm text-slate-400">
								Tap <span class="font-medium text-white">Share</span> →{" "}
								<span class="font-medium text-white">Add to Home Screen</span>{" "}
								to read without browser chrome.
							</p>
							<button
								type="button"
								onClick={() => {
									showHomeScreenHint.value = false;
								}}
								class={`mt-3 text-xs font-semibold text-amber-500 ${FOCUS_RING}`}
							>
								Got it
							</button>
						</div>
					</div>
				)}
				{showEndPanel && (
					<div class={`pb-2 ${EDGE_X}`} data-reader-end-panel="true">
						<div
							class={`mx-auto flex max-w-xl items-center justify-between gap-2 border-t border-slate-700 bg-black/80 py-2 pl-4 pr-1 backdrop-blur-sm ${
								// The unavailable notice stays tap-through, as before; only its
								// Dismiss button takes pointer input.
								nextIssue ? "pointer-events-auto" : ""
							}`}
						>
							{nextIssue ? (
								<>
									<div class="min-w-0 flex-1">
										<p class="text-[10px] font-bold uppercase tracking-[0.2em] text-amber-500">
											Next issue?
										</p>
										<p class="truncate text-sm font-semibold text-white">
											{nextIssue.seriesName} #{nextIssue.issueNumber}
										</p>
										{nextIssue.issueName && (
											<p class="truncate text-xs text-slate-400">
												{nextIssue.issueName}
											</p>
										)}
									</div>
									<a
										href={`/comic/${nextIssue.id}/read`}
										class={`shrink-0 bg-amber-500 px-4 py-2 text-xs font-bold uppercase tracking-widest text-slate-950 transition-colors hover:bg-amber-400 ${FOCUS_RING}`}
									>
										Read next
									</a>
								</>
							) : (
								<p class="min-w-0 flex-1 py-2 text-center text-sm font-semibold text-white">
									Next issue isn’t downloaded
								</p>
							)}
							<div class="pointer-events-auto">
								<DismissButton
									label={nextIssue ? "Dismiss next issue" : "Dismiss notice"}
									onDismiss={dismissEndPanel}
								/>
							</div>
						</div>
					</div>
				)}
				<div
					class={`group bg-gradient-to-t from-black/80 to-transparent ${showEndPanel || showHomeScreenHint.value ? "pt-2" : "pt-12"} pb-(--edge-bottom) ${hudHiddenClass}`}
				>
					<div
						class={`mx-auto flex items-center justify-center gap-4 ${EDGE_X} ${hudControlsClass}`}
					>
						<button
							type="button"
							onClick={goPrev}
							aria-disabled={isFirstPage.value}
							class={HUD_PAGE_BUTTON}
							aria-label="Previous page"
						>
							<Icon name="chevron-left" />
						</button>
						<p
							class="min-w-20 text-center text-sm font-semibold tabular-nums text-white/80"
							aria-live="polite"
							aria-atomic="true"
						>
							{pageLabel}
						</p>
						<button
							type="button"
							onClick={goNext}
							aria-disabled={isAtEnd.value}
							class={HUD_PAGE_BUTTON}
							aria-label="Next page"
						>
							<Icon name="chevron-right" />
						</button>
					</div>
				</div>
			</div>
			<div
				class={`pointer-events-none absolute inset-x-0 top-[calc(var(--edge-top)+3rem)] z-30 flex flex-col gap-2 ${EDGE_X}`}
			>
				{saveError.value && (
					<ReaderNotice
						role="status"
						onDismiss={() => {
							saveError.value = null;
						}}
					>
						{saveError.value}
					</ReaderNotice>
				)}
				{progressNotice === "saved-online" && (
					<ReaderNotice
						role="status"
						onDismiss={() => {
							progressNoticeDismissed.value = true;
						}}
					>
						This device can’t store your place, so it’s saved online only.
					</ReaderNotice>
				)}
				{progressNotice === "unsaved" && (
					<ReaderNotice
						role="alert"
						onDismiss={() => {
							progressNoticeDismissed.value = true;
						}}
						action={
							<button
								type="button"
								onClick={retryProgressSave}
								disabled={isRetryingProgress.value}
								class={`flex h-10 items-center px-3 text-xs font-bold uppercase tracking-widest text-amber-500 transition-colors hover:text-amber-400 disabled:text-slate-600 ${FOCUS_RING}`}
							>
								{isRetryingProgress.value ? "Retrying…" : "Retry"}
							</button>
						}
					>
						Your place couldn’t be saved. Retry, or turn the page to try again.
					</ReaderNotice>
				)}
			</div>
		</div>
	);
}
