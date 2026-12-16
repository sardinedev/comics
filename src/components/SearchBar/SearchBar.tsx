import { SEARCH_RESULT_LIMIT } from "@data/search.constants";
import {
	createOfflineStatusSource,
	type OfflineStatusSource,
	searchDownloadedComics,
} from "@lib/offline/search";
import type { OfflineComicRecord } from "@lib/offline/types";
import {
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "preact/hooks";

type LibraryResult = {
	series_id: string;
	series_name: string;
	series_year: string;
	series_publisher?: string;
	series_cover_url?: string;
};

type CVResult = {
	id: number;
	name: string;
	start_year: string;
	publisher?: string;
	cover_url?: string;
};

type Section = "downloaded" | "library" | "cv";

const SECTION_LABELS: Record<Section, string> = {
	downloaded: "Downloaded comics",
	library: "In your library",
	cv: "ComicVine",
};

/**
 * One keyboard-selectable row of the results listbox: a result, a "See all"
 * link, or the offline "Show more" action.
 */
type SearchOption = {
	key: string;
	section: Section;
	href?: string;
	/** Load the page as a document (no ClientRouter swap), e.g. the offline reader. */
	reload?: boolean;
	result?: { cover?: string; name: string; meta: string };
	label?: string;
};

/** An online source whose request failed while the other one answered. */
type OnlineSource = "library" | "cv";

const SOURCE_LABELS: Record<OnlineSource, string> = {
	library: "Library",
	cv: "ComicVine",
};

/** Names the source that did answer, so an outage never reads as no matches. */
const EMPTY_WHEN_FAILED: Record<OnlineSource, string> = {
	library: "No ComicVine results",
	cv: "No library results",
};

const RESULT_PREVIEW_LIMIT = 5;
/** Offline matches are all local, so reveal them in bounded steps on request. */
const DOWNLOADED_PAGE_SIZE = 20;
/** The amber footer row under a result section ("See all", "Show more"). */
const RESULT_FOOTER_CLASS =
	"flex items-center gap-1.5 border-t border-slate-800 px-4 py-2.5 text-xs font-bold uppercase tracking-widest text-amber-500 transition-colors hover:bg-slate-800/60";
const SEARCH_DEBOUNCE_MS = 250;

async function readSearchResponse<T>(
	url: string,
	signal: AbortSignal,
): Promise<T[]> {
	const response = await fetch(url, { signal });
	if (!response.ok) throw new Error(`Search failed (${response.status})`);
	return response.json() as Promise<T[]>;
}

function issueLabel(comic: OfflineComicRecord): string {
	return `${comic.seriesName} #${comic.issueNumber}`;
}

function joinMeta(...parts: (string | undefined)[]): string {
	return parts.filter(Boolean).join(" · ");
}

function downloadedIssueMeta(comic: OfflineComicRecord): string {
	return joinMeta("Downloaded", comic.issueName, comic.seriesYear);
}

function OptionRow({
	id,
	option,
	active,
	onHover,
	onActivate,
}: {
	id: string;
	option: SearchOption;
	active: boolean;
	onHover: (event: MouseEvent) => void;
	onActivate: () => void;
}) {
	const shared = {
		id,
		role: "option",
		// Focus stays on the combobox; options are chosen with the arrow keys.
		tabIndex: -1,
		"aria-selected": active,
		"data-active": active || undefined,
		onMouseMove: onHover,
	} as const;

	if (!option.result) {
		const footerClass = `${RESULT_FOOTER_CLASS} w-full scroll-mt-14 text-left ${active ? "bg-slate-800" : ""}`;
		// The offline "Show more" is an action, not a destination.
		return option.href ? (
			<a {...shared} href={option.href} class={footerClass}>
				{option.label}
			</a>
		) : (
			// biome-ignore lint/a11y/useKeyWithClickEvents: the combobox input handles Enter for every option.
			<div
				{...shared}
				// Repeated from `shared` so Biome can see the role and focusability.
				role="option"
				tabIndex={-1}
				onClick={onActivate}
				class={`${footerClass} cursor-pointer`}
			>
				{option.label}
			</div>
		);
	}

	const { cover, name, meta } = option.result;
	return (
		<a
			{...shared}
			href={option.href}
			data-astro-reload={option.reload || undefined}
			class={`flex scroll-mt-14 items-center gap-3 px-4 py-3 transition-colors sm:py-2.5 ${active ? "bg-slate-800" : "hover:bg-slate-800/60"}`}
		>
			<div class="h-12 w-8 flex-shrink-0 overflow-hidden bg-slate-800 ring-1 ring-white/5 sm:h-11">
				{cover ? (
					<img
						src={cover}
						alt=""
						class="h-full w-full object-cover"
						loading="lazy"
					/>
				) : (
					<div
						class="h-full w-full"
						style={{
							mask: "url(/icons/image-placeholder.svg) no-repeat center",
							maskSize: "40%",
							backgroundColor: "#334155",
						}}
					/>
				)}
			</div>
			<div class="min-w-0 flex-1">
				<p class="truncate text-sm font-bold leading-tight text-white">
					{name}
				</p>
				<p class="truncate text-xs text-slate-400">{meta}</p>
			</div>
			<div
				aria-hidden="true"
				class={`hidden flex-shrink-0 transition-opacity sm:block ${active ? "opacity-100" : "opacity-0"}`}
				style={{
					mask: "url(/icons/arrow-forward.svg) no-repeat center",
					maskSize: "contain",
					backgroundColor: "#f59e0b",
					width: "14px",
					height: "14px",
				}}
			/>
		</a>
	);
}

function SectionLabel({
	id,
	children,
	loading,
}: {
	id: string;
	children: string;
	loading: boolean;
}) {
	return (
		<div class="flex items-center gap-2 border-b border-slate-800 px-4 py-2">
			<span
				id={id}
				class="text-[10px] font-bold uppercase tracking-widest text-slate-400"
			>
				{children}
			</span>
			{loading && (
				<span
					aria-hidden="true"
					class="flex-shrink-0"
					style={{
						mask: "url(/icons/sync.svg) no-repeat center",
						maskSize: "contain",
						backgroundColor: "#475569",
						width: "10px",
						height: "10px",
					}}
				/>
			)}
		</div>
	);
}

export function SearchBar({
	connectivity,
}: {
	/** Test seam for connectivity without changing browser globals. */
	connectivity?: OfflineStatusSource;
}) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const connectivityRef = useRef<OfflineStatusSource | null>(null);
	connectivityRef.current ??= connectivity ?? createOfflineStatusSource();

	const [query, setQuery] = useState("");
	const [libraryResults, setLibraryResults] = useState<LibraryResult[]>([]);
	const [cvResults, setCvResults] = useState<CVResult[]>([]);
	const [downloadedResults, setDownloadedResults] = useState<
		OfflineComicRecord[]
	>([]);
	const [loadingLibrary, setLoadingLibrary] = useState(false);
	const [loadingCV, setLoadingCV] = useState(false);
	const [loadingDownloaded, setLoadingDownloaded] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [failedSources, setFailedSources] = useState<OnlineSource[]>([]);
	const [offline, setOffline] = useState(
		() => connectivityRef.current?.isOffline() ?? false,
	);
	const [activeIndex, setActiveIndex] = useState(-1);
	const [downloadedLimit, setDownloadedLimit] = useState(RESULT_PREVIEW_LIMIT);

	const shownDownloaded = useMemo(
		() => downloadedResults.slice(0, downloadedLimit),
		[downloadedLimit, downloadedResults],
	);
	const hiddenDownloaded = offline
		? downloadedResults.length - shownDownloaded.length
		: 0;
	const options = useMemo<SearchOption[]>(() => {
		if (offline) {
			const list: SearchOption[] = shownDownloaded.map((comic) => ({
				key: `downloaded-${comic.issueId}`,
				section: "downloaded",
				href: `/comic/${encodeURIComponent(comic.issueId)}/read`,
				// The service worker serves the saved reader only to document loads.
				reload: true,
				result: {
					cover: comic.coverCacheKey,
					name: issueLabel(comic),
					meta: downloadedIssueMeta(comic),
				},
			}));
			if (hiddenDownloaded > 0) {
				list.push({
					key: "downloaded-more",
					section: "downloaded",
					label: `Show ${Math.min(DOWNLOADED_PAGE_SIZE, hiddenDownloaded)} more · ${shownDownloaded.length} of ${downloadedResults.length}`,
				});
			}
			return list;
		}
		const seeAll = `/search?q=${encodeURIComponent(query.trim())}`;
		/** A five-row preview, plus "See all" when the source hit its sentinel. */
		function onlineSection<T>(
			section: OnlineSource,
			results: T[],
			seeAllLabel: string,
			toOption: (result: T) => Omit<SearchOption, "section">,
		): SearchOption[] {
			const list: SearchOption[] = results
				.slice(0, RESULT_PREVIEW_LIMIT)
				.map((result) => ({ ...toOption(result), section }));
			if (results.length === SEARCH_RESULT_LIMIT) {
				list.push({
					key: `${section}-all`,
					section,
					href: seeAll,
					label: seeAllLabel,
				});
			}
			return list;
		}
		return [
			...onlineSection(
				"library",
				libraryResults,
				"See all library results",
				(result) => ({
					key: `library-${result.series_id}`,
					href: `/series/${result.series_id}`,
					result: {
						cover: result.series_cover_url,
						name: result.series_name,
						meta: joinMeta(result.series_year, result.series_publisher),
					},
				}),
			),
			...onlineSection(
				"cv",
				cvResults,
				"See all ComicVine results",
				(result) => ({
					key: `cv-${result.id}`,
					href: `/series/${result.id}`,
					result: {
						cover: result.cover_url,
						name: result.name,
						meta: joinMeta(result.start_year, result.publisher),
					},
				}),
			),
		];
	}, [
		cvResults,
		downloadedResults.length,
		hiddenDownloaded,
		libraryResults,
		offline,
		query,
		shownDownloaded,
	]);
	// Sections render in order, each with its options and their list indexes.
	const groups = useMemo(
		() =>
			(Object.keys(SECTION_LABELS) as Section[]).flatMap((section) => {
				const entries = options.flatMap((option, index) =>
					option.section === section ? [{ option, index }] : [],
				);
				return entries.length > 0 ? [{ section, entries }] : [];
			}),
		[options],
	);
	// Only keyboard moves scroll the list; mouse hover must not nudge it.
	const scrollToActive = useRef(false);
	const baseId = useId();
	const inputId = `${baseId}-input`;
	const listboxId = `${baseId}-listbox`;
	const optionId = (index: number) => `${baseId}-option-${index}`;
	const loading = loadingLibrary || loadingCV || loadingDownloaded;
	const sectionLoading: Record<Section, boolean> = {
		downloaded: loadingDownloaded,
		library: loadingLibrary,
		cv: loadingCV,
	};
	const hasAnyResults = options.length > 0;
	const allOnlineFailed = failedSources.length === 2;
	const alertMessage =
		error ??
		(allOnlineFailed
			? "Online search is unavailable. Try again when connected."
			: failedSources.length === 1
				? `${SOURCE_LABELS[failedSources[0]]} search is unavailable right now. Try again in a moment.`
				: null);
	// One polite region for result counts; the active option is announced
	// through aria-activedescendant, and empty or failed states have their own.
	const resultCount = options.filter((option) => option.result).length;
	const announcement =
		resultCount === 0 || loading
			? ""
			: offline
				? `Showing ${resultCount} of ${downloadedResults.length} downloaded comics`
				: `Showing ${resultCount} result${resultCount === 1 ? "" : "s"}. Use the arrow keys to choose one.`;
	const emptyLabel = offline
		? "No downloaded comics"
		: failedSources.length === 1
			? EMPTY_WHEN_FAILED[failedSources[0]]
			: "No results";

	useEffect(() => {
		return connectivityRef.current?.subscribe((nextOffline) => {
			setOffline(nextOffline);
			setActiveIndex(-1);
		});
	}, []);

	useEffect(() => {
		function openDialog() {
			setQuery("");
			setLibraryResults([]);
			setCvResults([]);
			setDownloadedResults([]);
			setLoadingLibrary(false);
			setLoadingCV(false);
			setLoadingDownloaded(false);
			setError(null);
			setFailedSources([]);
			setActiveIndex(-1);
			setDownloadedLimit(RESULT_PREVIEW_LIMIT);
			setOffline(connectivityRef.current?.isOffline() ?? false);
			dialogRef.current?.showModal();
			requestAnimationFrame(() => inputRef.current?.focus());
		}

		// "open-search" is dispatched by the search button in Header.astro.
		window.addEventListener("open-search", openDialog);
		return () => window.removeEventListener("open-search", openDialog);
	}, []);

	useEffect(() => {
		const trimmedQuery = query.trim();
		setActiveIndex(-1);
		setDownloadedLimit(RESULT_PREVIEW_LIMIT);
		setError(null);
		setFailedSources([]);
		if (!trimmedQuery) {
			setLibraryResults([]);
			setCvResults([]);
			setDownloadedResults([]);
			setLoadingLibrary(false);
			setLoadingCV(false);
			setLoadingDownloaded(false);
			return;
		}

		const abortController = new AbortController();
		let current = true;
		const timer = window.setTimeout(async () => {
			// Arrowing through the old results during the debounce must not carry
			// a selection over to results it never belonged to.
			setActiveIndex(-1);
			if (offline) {
				setLibraryResults([]);
				setCvResults([]);
				setLoadingLibrary(false);
				setLoadingCV(false);
				setLoadingDownloaded(true);
				try {
					const results = await searchDownloadedComics(trimmedQuery);
					if (current) setDownloadedResults(results);
				} catch {
					if (current) {
						setDownloadedResults([]);
						setError("Downloaded comics could not be searched.");
					}
				} finally {
					if (current) setLoadingDownloaded(false);
				}
				return;
			}

			// Clear the previous query's matches so a pending source never shows them.
			setLibraryResults([]);
			setCvResults([]);
			setDownloadedResults([]);
			setLoadingDownloaded(false);
			setLoadingLibrary(true);
			setLoadingCV(true);
			const encodedQuery = encodeURIComponent(trimmedQuery);
			// Each source renders as soon as it settles, so a slow ComicVine
			// timeout never holds back library results.
			function load<T>(
				source: OnlineSource,
				url: string,
				setResults: (results: T[]) => void,
				setLoading: (loading: boolean) => void,
			) {
				return readSearchResponse<T>(url, abortController.signal)
					.then(
						(results) => {
							if (current) setResults(results);
						},
						() => {
							if (!current) return;
							setResults([]);
							setFailedSources((failed) => [...failed, source]);
						},
					)
					.finally(() => {
						if (current) setLoading(false);
					});
			}
			load<LibraryResult>(
				"library",
				`/api/search?q=${encodedQuery}`,
				(results) => {
					setLibraryResults(results);
					// Library rows come first, so they shift any ComicVine selection.
					setActiveIndex(-1);
				},
				setLoadingLibrary,
			);
			load<CVResult>(
				"cv",
				`/api/search/comicvine?q=${encodedQuery}`,
				setCvResults,
				setLoadingCV,
			);
		}, SEARCH_DEBOUNCE_MS);

		return () => {
			current = false;
			window.clearTimeout(timer);
			abortController.abort();
		};
	}, [offline, query]);

	/** Reveals the next offline matches and makes the first new one active. */
	function showMoreDownloaded() {
		setDownloadedLimit((limit) => limit + DOWNLOADED_PAGE_SIZE);
		scrollToActive.current = true;
		setActiveIndex(shownDownloaded.length);
	}

	// Browsers fire mouse events when rows move under a still pointer (e.g.
	// after "Show more"); only a real pointer move may change the selection.
	const lastPointer = useRef<{ x: number; y: number } | null>(null);
	function hoverResult(event: MouseEvent, index: number) {
		// The dialog records each move after its rows see it (bubbling).
		const last = lastPointer.current;
		if (last?.x === event.screenX && last.y === event.screenY) return;
		scrollToActive.current = false;
		setActiveIndex(index);
	}

	// Keep the keyboard-selected result visible as the list grows past the fold.
	// A layout effect scrolls before paint, so the selection never flashes offscreen.
	useLayoutEffect(() => {
		if (!scrollToActive.current || activeIndex < 0) return;
		scrollToActive.current = false;
		dialogRef.current
			?.querySelector("[data-active]")
			?.scrollIntoView({ block: "nearest" });
		// Revealing more keeps the index on the old "Show more" slot, so the new
		// rows (options) must trigger the scroll too.
	}, [activeIndex, options]);

	/** Enter and clicks share one path: links navigate natively, actions run. */
	function activate(index: number) {
		const option = options[index];
		if (option?.href) {
			document.getElementById(optionId(index))?.click();
		} else if (option?.key === "downloaded-more") {
			showMoreDownloaded();
			inputRef.current?.focus();
		}
	}

	/** Moves the selection, scrolling only when it actually changes. */
	function moveSelection(next: number) {
		if (next === activeIndex) return;
		scrollToActive.current = true;
		setActiveIndex(next);
	}

	function onKeyDown(event: KeyboardEvent) {
		if (options.length === 0) return;

		if (event.key === "ArrowDown") {
			event.preventDefault();
			moveSelection(Math.min(activeIndex + 1, options.length - 1));
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			moveSelection(Math.max(activeIndex - 1, 0));
		} else if (event.key === "Enter" && activeIndex >= 0) {
			event.preventDefault();
			activate(activeIndex);
		}
	}

	function onDialogClick(event: MouseEvent) {
		if (event.target === dialogRef.current) dialogRef.current?.close();
	}

	function onDialogKeyDown(event: KeyboardEvent) {
		if (event.key === "Escape") dialogRef.current?.close();
	}

	return (
		<dialog
			ref={dialogRef}
			onClick={onDialogClick}
			onKeyDown={onDialogKeyDown}
			onMouseMove={(event) => {
				lastPointer.current = { x: event.screenX, y: event.screenY };
			}}
			data-scroll="Dialog"
			class="m-0 w-full max-w-none border-0 bg-transparent p-0 backdrop:bg-black/70 backdrop:backdrop-blur-sm"
			style="top: 0; left: 0; height: 100dvh; max-height: 100dvh;"
			aria-label={offline ? "Search downloaded comics" : "Search series"}
		>
			<div class="w-full border-b border-slate-700 bg-slate-900 shadow-2xl shadow-black/60 sm:mx-auto sm:mt-16 sm:max-w-xl sm:border">
				<search class="sticky top-0 z-10 flex items-center border-b border-slate-800 bg-slate-900">
					<label for={inputId} class="sr-only">
						{offline ? "Search downloaded comics" : "Search series"}
					</label>
					<span
						aria-hidden="true"
						class="ml-4 mr-3 flex-shrink-0"
						style={{
							mask: "url(/icons/search.svg) no-repeat center",
							maskSize: "contain",
							backgroundColor: loading ? "#f59e0b" : "#475569",
							width: "16px",
							height: "16px",
							transition: "background-color 150ms",
						}}
					/>
					{/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: the combobox role is spread below, so Biome only sees the implicit searchbox. */}
					<input
						ref={inputRef}
						id={inputId}
						type="search"
						// ARIA in HTML allows combobox on a list-less search input; Preact's
						// types only list searchbox, so the role is spread past them.
						{...({ role: "combobox" } as object)}
						autoComplete="off"
						spellcheck={false}
						placeholder={
							offline ? "Search downloaded comics…" : "Search series…"
						}
						aria-autocomplete="list"
						aria-expanded={hasAnyResults}
						aria-controls={hasAnyResults ? listboxId : undefined}
						aria-activedescendant={
							options[activeIndex] ? optionId(activeIndex) : undefined
						}
						value={query}
						onInput={(event) =>
							setQuery((event.target as HTMLInputElement).value)
						}
						onKeyDown={onKeyDown}
						class="h-14 flex-1 bg-transparent text-base text-white placeholder-slate-400 outline-none sm:text-sm"
					/>
					<kbd class="mr-4 hidden flex-shrink-0 rounded border border-slate-700 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-widest text-slate-400 sm:block">
						Esc
					</kbd>
					<button
						type="button"
						onClick={() => dialogRef.current?.close()}
						class="mr-4 flex-shrink-0 text-xs font-bold uppercase tracking-widest text-slate-400 sm:hidden"
					>
						Cancel
					</button>
				</search>

				{offline && (
					<p
						role="status"
						class="border-b border-amber-500/20 bg-amber-500/10 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-amber-400"
					>
						Offline · Searching downloaded comics only
					</p>
				)}

				<p aria-live="polite" class="sr-only">
					{announcement}
				</p>

				{hasAnyResults && (
					<div id={listboxId} role="listbox" aria-label="Search results">
						{groups.map(({ section, entries }) => {
							const labelId = `${baseId}-${section}`;
							return (
								// biome-ignore lint/a11y/useSemanticElements: a listbox groups its options with role="group"; a fieldset would be form semantics.
								<div key={section} role="group" aria-labelledby={labelId}>
									<SectionLabel id={labelId} loading={sectionLoading[section]}>
										{SECTION_LABELS[section]}
									</SectionLabel>
									{entries.map(({ option, index }) => (
										<OptionRow
											key={option.key}
											id={optionId(index)}
											option={option}
											active={activeIndex === index}
											onHover={(event) => hoverResult(event, index)}
											onActivate={() => activate(index)}
										/>
									))}
								</div>
							);
						})}
					</div>
				)}

				{query.trim() && loading && !hasAnyResults && (
					<p role="status" class="px-4 py-4 text-xs text-slate-400">
						Searching…
					</p>
				)}

				{query.trim() &&
					!loading &&
					!hasAnyResults &&
					!error &&
					!allOnlineFailed && (
						<p role="status" class="px-4 py-4 text-xs text-slate-400">
							{emptyLabel} for <span class="text-slate-300">"{query}"</span>
						</p>
					)}

				{alertMessage && (
					<p role="alert" class="px-4 py-4 text-xs text-red-300">
						{alertMessage}
					</p>
				)}
			</div>
		</dialog>
	);
}
