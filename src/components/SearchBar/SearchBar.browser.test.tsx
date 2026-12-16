import type { OfflineStatusSource } from "@lib/offline/search";
import type { OfflineComicRecord } from "@lib/offline/types";
import { afterEach, describe, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-preact";
import "../../styles/global.css";

vi.mock("@lib/offline/search", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@lib/offline/search")>();
	return { ...actual, searchDownloadedComics: vi.fn() };
});

const { searchDownloadedComics } = await import("@lib/offline/search");
const { SearchBar } = await import("./SearchBar");
const mockedSearchDownloadedComics = vi.mocked(searchDownloadedComics);

function comic(
	issueId: string,
	issueNumber: number,
	overrides: Partial<OfflineComicRecord> = {},
): OfflineComicRecord {
	return {
		issueId,
		seriesId: "series-saga",
		seriesName: "Saga",
		issueNumber,
		archiveCacheKey: `/api/comic/${issueId}/download`,
		sizeBytes: 1024,
		cachedAt: "2026-08-16T10:00:00.000Z",
		updatedAt: "2026-08-16T10:00:00.000Z",
		...overrides,
	};
}

function connectivity(initiallyOffline: boolean): {
	source: OfflineStatusSource;
	setOffline: (offline: boolean) => void;
} {
	let offline = initiallyOffline;
	const listeners = new Set<(offline: boolean) => void>();
	return {
		source: {
			isOffline: () => offline,
			subscribe: (listener) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		},
		setOffline: (nextOffline) => {
			offline = nextOffline;
			for (const listener of listeners) listener(offline);
		},
	};
}

async function press(key: string, times = 1) {
	for (let step = 0; step < times; step++) {
		await userEvent.keyboard(`{${key}}`);
	}
}

function openSearch() {
	window.dispatchEvent(new CustomEvent("open-search"));
}

afterEach(() => {
	vi.resetAllMocks();
	vi.unstubAllGlobals();
});

describe("SearchBar", () => {
	test("searches only downloaded metadata while offline", async () => {
		const networkFetch = vi.fn();
		vi.stubGlobal("fetch", networkFetch);
		mockedSearchDownloadedComics.mockResolvedValue([
			comic("issue/1", 1, {
				issueName: "Chapter One",
				seriesYear: "2012",
				coverCacheKey: "/covers/saga-1.jpg",
			}),
		]);
		const status = connectivity(true);
		await render(<SearchBar connectivity={status.source} />);
		openSearch();

		await expect
			.element(page.getByText("Offline · Searching downloaded comics only"))
			.toBeInTheDocument();
		await page
			.getByRole("combobox", { name: "Search downloaded comics" })
			.fill("Saga");

		const result = page.getByRole("option", { name: /Saga #1/ });
		await expect.element(result).toBeInTheDocument();
		await expect
			.element(result)
			.toHaveAttribute("href", "/comic/issue%2F1/read");
		await expect.element(result).toMatchTextContent("Downloaded");
		expect(
			(result.element() as HTMLElement)
				.querySelector("img")
				?.getAttribute("src"),
		).toBe("/covers/saga-1.jpg");
		expect(mockedSearchDownloadedComics).toHaveBeenCalledWith("Saga");
		expect(networkFetch).not.toHaveBeenCalled();
	});

	test("shows an offline empty state", async () => {
		const status = connectivity(true);
		mockedSearchDownloadedComics.mockResolvedValue([]);
		await render(<SearchBar connectivity={status.source} />);
		openSearch();
		const searchbox = page.getByRole("combobox", {
			name: "Search downloaded comics",
		});
		await searchbox.fill("Batman");
		await expect
			.element(page.getByText(/No downloaded comics for/))
			.toBeInTheDocument();
	});

	test("shows local search errors", async () => {
		const status = connectivity(true);
		mockedSearchDownloadedComics.mockRejectedValue(
			new Error("IndexedDB failed"),
		);
		await render(<SearchBar connectivity={status.source} />);
		openSearch();
		await page
			.getByRole("combobox", { name: "Search downloaded comics" })
			.fill("Saga");
		await expect
			.element(
				page
					.getByRole("alert")
					.getByText("Downloaded comics could not be searched."),
			)
			.toBeInTheDocument();
	});

	test("preserves both online search sources and keyboard highlighting", async () => {
		const networkFetch = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith("/api/search/comicvine")) {
				return Promise.resolve(
					new Response(
						JSON.stringify([
							{
								id: 200,
								name: "Saga Deluxe",
								start_year: "2013",
							},
						]),
						{ status: 200 },
					),
				);
			}
			return Promise.resolve(
				new Response(
					JSON.stringify([
						{
							series_id: "100",
							series_name: "Saga",
							series_year: "2012",
						},
					]),
					{ status: 200 },
				),
			);
		});
		vi.stubGlobal("fetch", networkFetch);
		const status = connectivity(false);
		await render(<SearchBar connectivity={status.source} />);
		openSearch();

		const searchbox = page.getByRole("combobox", { name: "Search series" });
		await searchbox.fill("Saga");
		const libraryResult = page.getByRole("option", { name: /^Saga 2012/ });
		const comicVineResult = page.getByRole("option", {
			name: /^Saga Deluxe 2013/,
		});
		await expect.element(libraryResult).toBeInTheDocument();
		await expect.element(comicVineResult).toBeInTheDocument();
		await expect.element(libraryResult).toHaveAttribute("href", "/series/100");
		await searchbox.click();
		await userEvent.keyboard("{ArrowDown}");
		await expect.element(libraryResult).toHaveClass(/bg-slate-800/);
		await userEvent.keyboard("{ArrowDown}");
		await expect.element(comicVineResult).toHaveClass(/bg-slate-800/);
		expect(networkFetch).toHaveBeenCalledTimes(2);
		expect(mockedSearchDownloadedComics).not.toHaveBeenCalled();
	});

	test("switches an open dialog to local search when PWA status goes offline", async () => {
		const networkFetch = vi.fn(() =>
			Promise.resolve(new Response(JSON.stringify([]), { status: 200 })),
		);
		vi.stubGlobal("fetch", networkFetch);
		mockedSearchDownloadedComics.mockResolvedValue([comic("issue-2", 2)]);
		const status = connectivity(false);
		await render(<SearchBar connectivity={status.source} />);
		openSearch();
		await page.getByRole("combobox", { name: "Search series" }).fill("Saga");
		status.setOffline(true);

		await expect
			.element(page.getByRole("combobox", { name: "Search downloaded comics" }))
			.toBeInTheDocument();
		await expect
			.element(page.getByRole("option", { name: /Saga #2/ }))
			.toBeInTheDocument();
		expect(mockedSearchDownloadedComics).toHaveBeenCalledWith("Saga");
	});

	test("shows an explicit online error when both remote sources fail", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.reject(new Error("offline"))),
		);
		const status = connectivity(false);
		await render(<SearchBar connectivity={status.source} />);
		openSearch();
		await page.getByRole("combobox", { name: "Search series" }).fill("Saga");

		await expect
			.element(
				page
					.getByRole("alert")
					.getByText("Online search is unavailable. Try again when connected."),
			)
			.toBeInTheDocument();
	});

	describe("when one online source fails", () => {
		function stubSources({
			library,
			comicVine,
		}: {
			library: Response | Error;
			comicVine: Response | Error;
		}) {
			vi.stubGlobal(
				"fetch",
				vi.fn((input: RequestInfo | URL) => {
					const result = String(input).startsWith("/api/search/comicvine")
						? comicVine
						: library;
					return result instanceof Error
						? Promise.reject(result)
						: Promise.resolve(result);
				}),
			);
		}

		async function search() {
			await render(<SearchBar connectivity={connectivity(false).source} />);
			openSearch();
			await page.getByRole("combobox", { name: "Search series" }).fill("Saga");
		}

		test("keeps library results when ComicVine times out", async () => {
			stubSources({
				library: Response.json([
					{ series_id: "100", series_name: "Saga", series_year: "2012" },
				]),
				comicVine: Response.json(
					{ error: "ComicVine search is unavailable", reason: "timeout" },
					{ status: 504 },
				),
			});
			await search();

			await expect
				.element(page.getByRole("option", { name: /^Saga 2012/ }))
				.toHaveAttribute("href", "/series/100");
			await expect
				.element(page.getByRole("alert"))
				.toHaveTextContent(
					"ComicVine search is unavailable right now. Try again in a moment.",
				);
			await expect
				.element(page.getByText(/No results/))
				.not.toBeInTheDocument();
		});

		test("shows library results while ComicVine is still pending", async () => {
			vi.stubGlobal(
				"fetch",
				vi.fn((input: RequestInfo | URL) =>
					String(input).startsWith("/api/search/comicvine")
						? new Promise<Response>(() => {})
						: Promise.resolve(
								Response.json([
									{
										series_id: "100",
										series_name: "Saga",
										series_year: "2012",
									},
								]),
							),
				),
			);
			await search();

			await expect
				.element(page.getByRole("option", { name: /^Saga 2012/ }))
				.toBeInTheDocument();
			await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
		});

		test("drops the previous query's matches while a source is pending", async () => {
			vi.stubGlobal(
				"fetch",
				vi.fn((input: RequestInfo | URL) => {
					const url = String(input);
					if (url.startsWith("/api/search/comicvine")) {
						return url.includes("Batman")
							? Promise.resolve(
									Response.json([
										{ id: 300, name: "Batman", start_year: "2016" },
									]),
								)
							: new Promise<Response>(() => {});
					}
					return Promise.resolve(Response.json([]));
				}),
			);
			await render(<SearchBar connectivity={connectivity(false).source} />);
			openSearch();
			const searchbox = page.getByRole("combobox", { name: "Search series" });
			await searchbox.fill("Batman");
			await expect
				.element(page.getByRole("option", { name: /^Batman 2016/ }))
				.toBeInTheDocument();

			await searchbox.fill("Saga");

			await expect.element(page.getByText("Searching…")).toBeInTheDocument();
			await expect
				.element(page.getByRole("option", { name: /^Batman 2016/ }))
				.not.toBeInTheDocument();
		});

		test("clears a ComicVine selection when library rows arrive above it", async () => {
			let answerLibrary: (response: Response) => void = () => {};
			vi.stubGlobal(
				"fetch",
				vi.fn((input: RequestInfo | URL) =>
					String(input).startsWith("/api/search/comicvine")
						? Promise.resolve(
								Response.json([
									{ id: 200, name: "Saga Deluxe", start_year: "2013" },
								]),
							)
						: new Promise<Response>((resolve) => {
								answerLibrary = resolve;
							}),
				),
			);
			await search();
			const comicVineResult = page.getByRole("option", {
				name: /^Saga Deluxe 2013/,
			});
			await expect.element(comicVineResult).toBeInTheDocument();
			await page.getByRole("combobox", { name: "Search series" }).click();
			await userEvent.keyboard("{ArrowDown}");
			await expect.element(comicVineResult).toHaveClass(/bg-slate-800/);

			answerLibrary(
				Response.json([
					{ series_id: "100", series_name: "Saga", series_year: "2012" },
				]),
			);

			const libraryResult = page.getByRole("option", { name: /^Saga 2012/ });
			await expect.element(libraryResult).toBeInTheDocument();
			await expect.element(libraryResult).not.toHaveClass("bg-slate-800");
			await expect.element(comicVineResult).not.toHaveClass("bg-slate-800");
		});

		test("says no library matches rather than no results when ComicVine is down", async () => {
			stubSources({
				library: Response.json([]),
				comicVine: Response.json({ reason: "rate-limited" }, { status: 503 }),
			});
			await search();

			await expect
				.element(page.getByRole("status"))
				.toHaveTextContent('No library results for "Saga"');
			await expect
				.element(page.getByRole("alert"))
				.toMatchTextContent("ComicVine search is unavailable");
		});

		test("keeps ComicVine results when library search fails", async () => {
			stubSources({
				library: new TypeError("Failed to fetch"),
				comicVine: Response.json([
					{ id: 200, name: "Saga Deluxe", start_year: "2013" },
				]),
			});
			await search();

			await expect
				.element(page.getByRole("option", { name: /^Saga Deluxe 2013/ }))
				.toBeInTheDocument();
			await expect
				.element(page.getByRole("alert"))
				.toMatchTextContent("Library search is unavailable");
		});

		test("shows zero matches without any error", async () => {
			stubSources({
				library: Response.json([]),
				comicVine: Response.json([]),
			});
			await search();

			await expect
				.element(page.getByRole("status"))
				.toHaveTextContent('No results for "Saga"');
			await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
		});
	});

	describe("offline matches beyond the preview", () => {
		function savedIssues(count: number) {
			return Array.from({ length: count }, (_, index) =>
				comic(`issue-${index + 1}`, index + 1),
			);
		}

		async function searchOffline(count: number) {
			mockedSearchDownloadedComics.mockResolvedValue(savedIssues(count));
			const networkFetch = vi.fn();
			vi.stubGlobal("fetch", networkFetch);
			await render(<SearchBar connectivity={connectivity(true).source} />);
			openSearch();
			const searchbox = page.getByRole("combobox", {
				name: "Search downloaded comics",
			});
			await searchbox.fill("Saga");
			await expect
				.element(page.getByRole("option", { name: /^Saga #1\b/ }))
				.toBeInTheDocument();
			return { searchbox, networkFetch };
		}

		const resultLinks = () => page.getByRole("option", { name: /^Saga #\d+/ });
		const showMore = () => page.getByRole("option", { name: /^Show \d+ more/ });

		test("shows exactly five matches without a show-more control", async () => {
			await searchOffline(5);

			expect(resultLinks().elements()).toHaveLength(5);
			await expect.element(showMore()).not.toBeInTheDocument();
		});

		test("reveals every saved match in bounded steps without going online", async () => {
			const { networkFetch } = await searchOffline(37);

			expect(resultLinks().elements()).toHaveLength(5);
			await expect
				.element(showMore())
				.toHaveTextContent("Show 20 more · 5 of 37");

			await showMore().click();
			await expect
				.element(page.getByRole("option", { name: /^Saga #25\b/ }))
				.toBeInTheDocument();
			expect(resultLinks().elements()).toHaveLength(25);
			await expect
				.element(showMore())
				.toHaveTextContent("Show 12 more · 25 of 37");

			await showMore().click();
			await expect
				.element(page.getByRole("option", { name: /^Saga #37\b/ }))
				.toHaveAttribute("href", "/comic/issue-37/read");
			expect(resultLinks().elements()).toHaveLength(37);
			await expect.element(showMore()).not.toBeInTheDocument();
			expect(networkFetch).not.toHaveBeenCalled();
		});

		test("arrowing to Show more and pressing Enter reveals and selects the sixth", async () => {
			const { searchbox } = await searchOffline(7);
			await searchbox.click();

			await press("ArrowDown", 6);
			await expect.element(showMore()).toHaveAttribute("aria-selected", "true");
			await press("Enter");

			const sixth = page.getByRole("option", { name: /^Saga #6\b/ });
			await expect.element(sixth).toHaveClass("bg-slate-800");
			await expect
				.element(sixth)
				.toHaveAttribute("href", "/comic/issue-6/read");
			expect(resultLinks().elements()).toHaveLength(7);
			await expect.element(showMore()).not.toBeInTheDocument();
		});

		test("announces the revealed count and still selects rows on hover", async () => {
			await searchOffline(30);
			await showMore().click();

			await expect
				.element(page.getByText("Showing 25 of 30 downloaded comics"))
				.toBeInTheDocument();
			const third = page.getByRole("option", { name: /^Saga #3\b/ });
			await third.hover();
			await expect.element(third).toHaveClass("bg-slate-800");
		});

		test.each([
			["mobile", 390, 844],
			["desktop", 1280, 800],
		] as const)(
			"keeps the keyboard selection visible below the field on %s",
			async (_, width, height) => {
				await page.viewport(width, height);
				try {
					const { searchbox } = await searchOffline(37);
					await searchbox.click();
					// Show more is an option after each step: reveal twice to reach #26.
					await press("ArrowDown", 6);
					await press("Enter");
					await press("ArrowDown", 20);
					await press("Enter");

					const dialog = document.querySelector("dialog") as HTMLDialogElement;
					const field = (
						searchbox.element() as HTMLElement
					).getBoundingClientRect();
					const active = page.getByRole("option", { name: /^Saga #26\b/ });
					await expect.element(active).toHaveClass("bg-slate-800");
					const row = (active.element() as HTMLElement).getBoundingClientRect();
					expect(dialog.scrollTop).toBeGreaterThan(0);
					// The sticky field stays on screen and the row sits fully below it.
					expect(field.top).toBeGreaterThanOrEqual(0);
					expect(row.top).toBeGreaterThanOrEqual(field.bottom - 1);
					expect(row.bottom).toBeLessThanOrEqual(dialog.clientHeight + 1);

					const scrolled = dialog.scrollTop;
					await page.getByRole("option", { name: /^Saga #24\b/ }).hover();
					expect(dialog.scrollTop).toBe(scrolled);
				} finally {
					await page.viewport(414, 896);
				}
			},
		);

		test("starts a new query back at the five-match preview", async () => {
			const { searchbox } = await searchOffline(30);
			await showMore().click();
			await expect
				.element(page.getByRole("option", { name: /^Saga #25\b/ }))
				.toBeInTheDocument();

			await searchbox.fill("Saga 1");

			await expect
				.element(page.getByRole("option", { name: /^Saga #25\b/ }))
				.not.toBeInTheDocument();
			expect(resultLinks().elements()).toHaveLength(5);
		});
	});

	test("keeps the online six-result sentinel for See all", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn((input: RequestInfo | URL) =>
				Promise.resolve(
					Response.json(
						String(input).startsWith("/api/search/comicvine")
							? []
							: Array.from({ length: 6 }, (_, index) => ({
									series_id: String(100 + index),
									series_name: `Saga ${index + 1}`,
									series_year: "2012",
								})),
					),
				),
			),
		);
		await render(<SearchBar connectivity={connectivity(false).source} />);
		openSearch();
		await page.getByRole("combobox", { name: "Search series" }).fill("Saga");

		await expect
			.element(page.getByRole("option", { name: "See all library results" }))
			.toHaveAttribute("href", "/search?q=Saga");
		expect(
			page.getByRole("option", { name: /^Saga \d 2012/ }).elements(),
		).toHaveLength(5);
		await expect
			.element(page.getByRole("option", { name: /^Show \d+ more/ }))
			.not.toBeInTheDocument();
	});

	describe("combobox semantics", () => {
		function stubOnline() {
			vi.stubGlobal(
				"fetch",
				vi.fn((input: RequestInfo | URL) =>
					Promise.resolve(
						Response.json(
							String(input).startsWith("/api/search/comicvine")
								? [{ id: 200, name: "Saga Deluxe", start_year: "2013" }]
								: [
										{
											series_id: "100",
											series_name: "Saga",
											series_year: "2012",
										},
									],
						),
					),
				),
			);
		}

		async function searchOnline() {
			stubOnline();
			await render(<SearchBar connectivity={connectivity(false).source} />);
			openSearch();
			const combobox = page.getByRole("combobox", { name: "Search series" });
			await combobox.fill("Saga");
			await expect
				.element(page.getByRole("option", { name: /^Saga Deluxe 2013/ }))
				.toBeInTheDocument();
			return combobox;
		}

		/** Records link navigations instead of leaving the test page. */
		function captureNavigation() {
			const visited: string[] = [];
			const onClick = (event: MouseEvent) => {
				const link = (event.target as Element).closest("a");
				if (!link) return;
				event.preventDefault();
				visited.push(link.getAttribute("href") ?? "");
			};
			window.addEventListener("click", onClick, true);
			return {
				visited,
				stop: () => window.removeEventListener("click", onClick, true),
			};
		}

		test("labels the field and exposes the listbox and its groups", async () => {
			const combobox = await searchOnline();
			const listbox = page.getByRole("listbox", { name: "Search results" });

			await expect.element(combobox).toHaveAttribute("aria-expanded", "true");
			await expect
				.element(combobox)
				.toHaveAttribute(
					"aria-controls",
					(listbox.element() as HTMLElement).id,
				);
			await expect
				.element(listbox.getByRole("group", { name: "In your library" }))
				.toBeInTheDocument();
			await expect
				.element(listbox.getByRole("group", { name: "ComicVine" }))
				.toBeInTheDocument();
			await expect
				.element(
					page.getByText(
						"Showing 2 results. Use the arrow keys to choose one.",
					),
				)
				.toBeInTheDocument();
		});

		test("points aria-activedescendant at the keyboard-selected option", async () => {
			const combobox = await searchOnline();
			const library = page.getByRole("option", { name: /^Saga 2012/ });
			const comicVine = page.getByRole("option", { name: /^Saga Deluxe 2013/ });
			await combobox.click();

			expect(combobox.element().hasAttribute("aria-activedescendant")).toBe(
				false,
			);
			await press("ArrowDown");
			await expect
				.element(combobox)
				.toHaveAttribute(
					"aria-activedescendant",
					(library.element() as HTMLElement).id,
				);
			await expect.element(library).toHaveAttribute("aria-selected", "true");
			await expect.element(comicVine).toHaveAttribute("aria-selected", "false");

			await press("ArrowDown");
			await expect
				.element(combobox)
				.toHaveAttribute(
					"aria-activedescendant",
					(comicVine.element() as HTMLElement).id,
				);
			await expect.element(comicVine).toHaveAttribute("aria-selected", "true");
		});

		test("Enter follows the selected option's link", async () => {
			const navigation = captureNavigation();
			try {
				const combobox = await searchOnline();
				await combobox.click();
				await press("ArrowDown", 2);
				await press("Enter");

				expect(navigation.visited).toEqual(["/series/200"]);
			} finally {
				navigation.stop();
			}
		});

		test("options stay normal links for pointer navigation", async () => {
			const navigation = captureNavigation();
			try {
				await searchOnline();
				const library = page.getByRole("option", { name: /^Saga 2012/ });
				await expect.element(library).toHaveAttribute("href", "/series/100");
				await library.click();

				expect(navigation.visited).toEqual(["/series/100"]);
			} finally {
				navigation.stop();
			}
		});

		test("keeps focus on the field and references the listbox only while open", async () => {
			stubOnline();
			await render(<SearchBar connectivity={connectivity(false).source} />);
			openSearch();
			const combobox = page.getByRole("combobox", { name: "Search series" });
			await expect.element(combobox).toHaveAttribute("aria-expanded", "false");
			expect(combobox.element().hasAttribute("aria-controls")).toBe(false);

			await combobox.fill("Saga");
			const option = page.getByRole("option", { name: /^Saga 2012/ });
			await expect.element(option).toHaveAttribute("tabindex", "-1");
			await expect.element(combobox).toHaveAttribute("aria-expanded", "true");
		});

		test("opens saved comics as full document loads for the offline reader", async () => {
			mockedSearchDownloadedComics.mockResolvedValue([comic("issue-1", 1)]);
			await render(<SearchBar connectivity={connectivity(true).source} />);
			openSearch();
			await page
				.getByRole("combobox", { name: "Search downloaded comics" })
				.fill("Saga");

			await expect
				.element(page.getByRole("option", { name: /^Saga #1\b/ }))
				.toHaveAttribute("data-astro-reload");
		});

		test("drops a selection made on old results while the next search is pending", async () => {
			mockedSearchDownloadedComics
				.mockResolvedValueOnce([comic("issue-1", 1)])
				.mockResolvedValueOnce([]);
			await render(<SearchBar connectivity={connectivity(true).source} />);
			openSearch();
			const combobox = page.getByRole("combobox", {
				name: "Search downloaded comics",
			});
			await combobox.fill("Saga");
			await expect
				.element(page.getByRole("option", { name: /^Saga #1\b/ }))
				.toBeInTheDocument();

			await combobox.fill("Sagax");
			await press("ArrowDown");

			await expect
				.element(page.getByText(/No downloaded comics for/))
				.toBeInTheDocument();
			expect(combobox.element().hasAttribute("aria-activedescendant")).toBe(
				false,
			);
		});

		test("Escape closes the dialog", async () => {
			const combobox = await searchOnline();
			await combobox.click();
			await press("Escape");

			expect(document.querySelector("dialog")?.open).toBe(false);
		});
	});
});
