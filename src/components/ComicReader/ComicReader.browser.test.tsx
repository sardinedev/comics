import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-preact";
import "../../styles/global.css";
import { DOUBLE_TAP_MAX_DELAY_MS } from "./comicReader.gestures";

// Mock the utils module so component tests don't depend on real network or
// zip decoding. Each test installs its own implementations below.
vi.mock("./comicReader.utils", () => ({
	downloadCbz: vi.fn(),
	extractPages: vi.fn(),
}));

vi.mock("./offlineReader", () => ({
	resolveReaderStartPage: vi.fn(),
}));

vi.mock("@lib/offline/progress-sync", () => ({
	saveReadingProgress: vi.fn(),
}));

// Re-import after vi.mock so we get the mocked versions.
const { downloadCbz, extractPages } = await import("./comicReader.utils");
const { resolveReaderStartPage } = await import("./offlineReader");
const { saveReadingProgress } = await import("@lib/offline/progress-sync");
const { ComicReader } = await import("./ComicReader");

const mockedDownloadCbz = vi.mocked(downloadCbz);
const mockedExtractPages = vi.mocked(extractPages);
const mockedResolveReaderStartPage = vi.mocked(resolveReaderStartPage);
const mockedSaveReadingProgress = vi.mocked(saveReadingProgress);

const ISSUE_ID = "abc";

// A 1×1 transparent PNG — big enough that the browser will happily set it as
// an <img> src without complaining.
const TINY_PNG_DATA_URL =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

// Track blob URLs created by the harness so we can revoke them between tests.
// (The component only revokes the URLs it tracks itself.)
const createdBlobUrls: string[] = [];

function makeBlobUrl(): string {
	const bytes = Uint8Array.from(atob(TINY_PNG_DATA_URL.split(",")[1]), (c) =>
		c.charCodeAt(0),
	);
	const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
	createdBlobUrls.push(url);
	return url;
}

function makeSvgBlobUrl(width: number, height: number): string {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#111827"/><path d="M ${width / 2} 0 V ${height}" stroke="#f59e0b" stroke-width="8"/></svg>`;
	const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
	createdBlobUrls.push(url);
	return url;
}

function setupHappyPath(
	pageCount = 3,
	pageFactory: () => string = makeBlobUrl,
) {
	mockedDownloadCbz.mockImplementation(async (_id, onProgress) => {
		onProgress(1);
		return new Uint8Array();
	});
	mockedExtractPages.mockResolvedValue(
		Array.from({ length: pageCount }, pageFactory),
	);
}

function getReaderViewport(): HTMLDivElement {
	const viewport = document.querySelector<HTMLDivElement>(
		"[data-reader-scroll-viewport]",
	);
	if (!viewport) throw new Error("Reader scroll viewport was not rendered");
	return viewport;
}

function getGestureLayer(): HTMLDivElement {
	return getReaderViewport();
}

function getVisiblePageImage(pageNumber: number): HTMLImageElement {
	const image = document.querySelector<HTMLImageElement>(
		`img[data-current-page="true"][alt="Page ${pageNumber}"]`,
	);
	if (!image) throw new Error(`Page ${pageNumber} image was not rendered`);
	return image;
}

function clickReaderAt(x: number, y: number) {
	getReaderViewport().dispatchEvent(
		new MouseEvent("click", {
			bubbles: true,
			cancelable: true,
			button: 0,
			clientX: x,
			clientY: y,
		}),
	);
}

async function mouseTapReaderAt(x: number, y: number) {
	clickReaderAt(x, y);
	await waitPastTapDelay();
}

async function scrollSnapToPage(pageNumber: number) {
	const viewport = getReaderViewport();
	const pageItem = document.querySelector<HTMLElement>(
		`[data-reader-page="${pageNumber}"]`,
	);
	if (!pageItem) throw new Error(`Page item ${pageNumber} was not rendered`);

	viewport.scrollLeft =
		pageItem.offsetLeft ||
		(viewport.clientWidth || window.innerWidth) * (pageNumber - 1);
	viewport.dispatchEvent(new Event("scroll", { bubbles: true }));

	await vi.waitFor(() => {
		expect(getVisiblePageImage(pageNumber).dataset.currentPage).toBe("true");
	});
}

function fireTouchPointer(
	target: HTMLElement,
	type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
	x: number,
	y: number,
) {
	target.dispatchEvent(
		new PointerEvent(type, {
			bubbles: true,
			cancelable: true,
			pointerId: 1,
			pointerType: "touch",
			isPrimary: true,
			clientX: x,
			clientY: y,
			button: 0,
		}),
	);
}

function touchSwipe(fromX: number, fromY: number, toX: number, toY: number) {
	const layer = getGestureLayer();
	fireTouchPointer(layer, "pointerdown", fromX, fromY);
	fireTouchPointer(layer, "pointermove", toX, toY);
	fireTouchPointer(layer, "pointerup", toX, toY);
}

async function touchDoubleTap(x: number, y: number) {
	const layer = getGestureLayer();
	fireTouchPointer(layer, "pointerdown", x, y);
	fireTouchPointer(layer, "pointerup", x, y);
	fireTouchPointer(layer, "pointerdown", x, y);
	fireTouchPointer(layer, "pointerup", x, y);
}

async function waitPastTapDelay() {
	await new Promise((resolve) =>
		window.setTimeout(resolve, DOUBLE_TAP_MAX_DELAY_MS + 30),
	);
}

function focusedElement(): HTMLElement | null {
	const active = document.activeElement;
	return active instanceof HTMLElement ? active : null;
}

/** Presses Tab until `matches` accepts the focused element. */
async function tabUntil(
	matches: (element: HTMLElement) => boolean,
	maxTabs = 12,
): Promise<HTMLElement> {
	for (let tabs = 0; tabs < maxTabs; tabs += 1) {
		await userEvent.tab();
		const active = focusedElement();
		if (active && matches(active)) return active;
	}
	throw new Error("Tab never reached the expected control");
}

type SafeAreaInsets = {
	top: number;
	bottom: number;
	left: number;
	right: number;
};

/** Simulates a device's env(safe-area-inset-*) values (notch, home bar). */
async function setSafeAreaInsets(insets: SafeAreaInsets) {
	// Chromium-only CDP command; Playwright's protocol types predate it.
	await (
		cdp() as unknown as {
			send(method: string, params: object): Promise<unknown>;
		}
	).send("Emulation.setSafeAreaInsetsOverride", { insets });
}

/** The HUD control (not the hover-only edge arrow) with this label. */
function getHudControl(label: string): HTMLElement {
	const control = document.querySelector<HTMLElement>(
		`[aria-label="${label}"]:not([aria-hidden])`,
	);
	if (!control) throw new Error(`${label} was not rendered`);
	return control;
}

function elementAtCentre(rect: DOMRect): Element | null {
	return document.elementFromPoint(
		rect.left + rect.width / 2,
		rect.top + rect.height / 2,
	);
}

/** True when a click at the element's centre would land on it. */
function isHittable(element: Element): boolean {
	const hit = elementAtCentre(element.getBoundingClientRect());
	return !!hit && element.contains(hit);
}

function getEndPanel(): HTMLElement | null {
	return document.querySelector<HTMLElement>("[data-reader-end-panel]");
}

function requireEndPanel(): HTMLElement {
	const panel = getEndPanel();
	if (!panel) throw new Error("End panel was not rendered");
	return panel;
}

/** Sizes the reader's rendered behaviour is checked at. */
const VIEWPORTS = [
	["mobile", 390, 844],
	["desktop", 1280, 800],
] as const;
/** Vitest's default browser viewport, restored after a size matrix. */
const DEFAULT_VIEWPORT = [414, 896] as const;

const NEXT_ISSUE = {
	id: "next-issue",
	seriesName: "Sardine Squad",
	issueNumber: 4,
	issueName: "The Briny Bit",
};

/** Opacity of an element as painted, including its ancestors' opacity. */
function paintedOpacity(element: Element): number {
	let opacity = 1;
	for (let node: Element | null = element; node; node = node.parentElement) {
		opacity *= Number(getComputedStyle(node).opacity);
	}
	return opacity;
}

/** Asserts whether the HUD control with this label is painted. */
async function expectControlShown(label: string, shown: boolean) {
	const control = document.querySelector(
		`[aria-label="${label}"]:not([aria-hidden])`,
	);
	if (!control) throw new Error(`${label} was not rendered`);
	await vi.waitFor(() => {
		expect(paintedOpacity(control) > 0).toBe(shown);
	});
}

/** Waits out opacity transitions, then checks the focus ring is showing. */
async function expectVisiblyFocused(element: HTMLElement) {
	await vi.waitFor(() => {
		const style = getComputedStyle(element);
		expect(element.matches(":focus-visible")).toBe(true);
		expect(style.display).not.toBe("none");
		expect(paintedOpacity(element)).toBe(1);
		expect(style.outlineStyle).toBe("solid");
		expect(Number.parseFloat(style.outlineWidth)).toBeGreaterThan(0);
	});
}

beforeEach(() => {
	mockedResolveReaderStartPage.mockImplementation(
		async (_issueId, pageNumber) => Math.max(1, pageNumber),
	);
	mockedSaveReadingProgress.mockImplementation(async (input) => ({
		status: "queued",
		progress: {
			...input,
			updatedAt: "2026-08-16T10:00:00.000Z",
			syncStatus: "pending",
		},
	}));
});

afterEach(() => {
	// resetAllMocks clears both vi.fn()s from vi.mock() and restores spies.
	vi.resetAllMocks();
	for (const url of createdBlobUrls) URL.revokeObjectURL(url);
	createdBlobUrls.length = 0;
});

describe("ComicReader", () => {
	describe("loading & error states", () => {
		test("shows a loading indicator before pages are ready", async () => {
			// downloadCbz never resolves — we want to assert the loading state.
			mockedDownloadCbz.mockImplementation(() => new Promise(() => {}));

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);

			await expect.element(page.getByRole("status")).toBeInTheDocument();
			await expect.element(page.getByText(/downloading/i)).toBeInTheDocument();
		});

		test("renders an error state when download fails", async () => {
			mockedDownloadCbz.mockRejectedValueOnce(
				new Error("Download failed (500)"),
			);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);

			await expect.element(page.getByRole("alert")).toBeInTheDocument();
			await expect
				.element(page.getByText("Download failed (500)"))
				.toBeInTheDocument();
		});

		test("routes a corrupt offline archive back to saved comics", async () => {
			mockedDownloadCbz.mockResolvedValue(new Uint8Array());
			mockedExtractPages.mockRejectedValue(
				new Error("Comic archive is corrupted or unreadable"),
			);

			await render(
				<ComicReader issueId={ISSUE_ID} initialPage={1} offlineMode={true} />,
			);

			await expect.element(page.getByRole("alert")).toBeInTheDocument();
			await expect
				.element(page.getByRole("link", { name: "Back to saved comics" }))
				.toHaveAttribute("href", "/cache");
		});
	});

	describe("rendering", () => {
		test("restores locally saved progress when it is available", async () => {
			setupHappyPath(3);
			mockedResolveReaderStartPage.mockResolvedValue(2);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);

			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();
		});

		test("renders the first page once the comic is ready", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);

			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
		});

		test("opens an online archive and explains when it can't be saved offline", async () => {
			setupHappyPath(2);
			mockedDownloadCbz.mockImplementation(
				async (_id, onProgress, _metadata, options) => {
					options?.onSaveError?.(new DOMException("denied", "SecurityError"));
					onProgress(1);
					return new Uint8Array();
				},
			);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);

			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
			await expect
				.element(page.getByRole("status"))
				.toMatchTextContent("couldn’t be saved for offline reading");
		});

		test("clamps initialPage above the page count", async () => {
			setupHappyPath(2);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={99} />);

			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();
		});

		test("page counter reflects current page after navigation", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			// Reveal HUD so the counter is visible, then advance.
			await mouseTapReaderAt(window.innerWidth / 2, 100);
			await expect.element(page.getByText("1 / 3")).toBeInTheDocument();

			await userEvent.keyboard("{ArrowRight}");

			await expect.element(page.getByText("2 / 3")).toBeInTheDocument();
		});
	});

	describe("navigation", () => {
		test("advances to the next page on right tap zone click", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			await mouseTapReaderAt(window.innerWidth - 20, 100);

			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();
		});

		test("returns to the previous page on left tap zone click", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={2} />);
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();

			await mouseTapReaderAt(20, 100);

			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
		});

		test("ArrowRight advances and ArrowLeft retreats", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			await userEvent.keyboard("{ArrowRight}");
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();

			await userEvent.keyboard("{ArrowLeft}");
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
		});

		test("does not advance past the last page", async () => {
			setupHappyPath(2);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={2} />);
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();

			await userEvent.keyboard("{ArrowRight}");
			// Still on page 2.
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();
		});

		test("does not retreat past the first page", async () => {
			setupHappyPath(2);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			await userEvent.keyboard("{ArrowLeft}");
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
		});

		test("syncs the current page from horizontal scroll-snap movement", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			await scrollSnapToPage(2);

			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();

			await scrollSnapToPage(1);

			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
		});

		test("does not treat synthetic unzoomed touch drags as JS page turns", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			touchSwipe(160, 100, 190, 104);
			touchSwipe(160, 100, 260, 230);

			await waitPastTapDelay();
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
		});
	});

	describe("zoom gestures", () => {
		test("double-tap zooms into and out of the tapped half of a wide page", async () => {
			setupHappyPath(1, () => makeSvgBlobUrl(2000, 1000));

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
			await vi.waitFor(() =>
				expect(getVisiblePageImage(1).naturalWidth).toBeGreaterThan(1),
			);

			await touchDoubleTap(120, 100);

			await vi.waitFor(() => {
				expect(getVisiblePageImage(1).dataset.zoomRegion).toBe("left");
			});

			await touchDoubleTap(120, 100);

			await vi.waitFor(() => {
				expect(
					getVisiblePageImage(1).getAttribute("data-zoom-region"),
				).toBeNull();
			});
		});

		test("pans while zoomed and only changes page from a pan edge", async () => {
			setupHappyPath(2, () => makeSvgBlobUrl(2000, 1000));

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
			await vi.waitFor(() =>
				expect(getVisiblePageImage(1).naturalWidth).toBeGreaterThan(1),
			);

			await touchDoubleTap(120, 100);
			await vi.waitFor(() => {
				expect(getVisiblePageImage(1).dataset.zoomRegion).toBe("left");
			});

			touchSwipe(320, 100, 120, 105);

			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			await touchDoubleTap(window.innerWidth - 120, 100);
			await vi.waitFor(() => {
				expect(getVisiblePageImage(1).dataset.zoomRegion).toBe("right");
			});

			touchSwipe(320, 100, 120, 105);

			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();
		});
	});

	describe("HUD", () => {
		test("shows the close button when controls are revealed", async () => {
			setupHappyPath(2);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			// HUD is hidden after load — tap to reveal it.
			await expectControlShown("Close reader", false);
			await mouseTapReaderAt(window.innerWidth / 2, 100);

			await expectControlShown("Close reader", true);
		});
	});

	describe.each(VIEWPORTS)("keyboard access (%s)", (_size, width, height) => {
		beforeAll(async () => {
			await page.viewport(width, height);
		});
		afterAll(async () => {
			// Vitest's default viewport, so later suites render as before.
			await page.viewport(...DEFAULT_VIEWPORT);
		});

		test("Tab reveals the controls with a visible focus frame and reaches Close reader", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
			await expectControlShown("Close reader", false);

			await userEvent.tab();

			await expect.element(getReaderViewport()).toHaveFocus();
			const frame = document.querySelector("[data-reader-focus-frame]");
			if (!frame) throw new Error("Focus frame was not rendered");
			const frameStyle = getComputedStyle(frame);
			expect(frameStyle.display).toBe("block");
			expect(frameStyle.outlineStyle).toBe("solid");
			await expectControlShown("Close reader", true);

			const close = await tabUntil(
				(element) => element.getAttribute("aria-label") === "Close reader",
			);
			await expectVisiblyFocused(close);
		});

		test("Enter toggles the controls, and Tab still reaches them while hidden", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
			await userEvent.tab();
			await expectControlShown("Close reader", true);

			await userEvent.keyboard("{Enter}");
			await expectControlShown("Close reader", false);
			await expectControlShown("Next page", false);

			await userEvent.keyboard("{Enter}");
			await expectControlShown("Close reader", true);
			await userEvent.keyboard("{Enter}");
			await expectControlShown("Close reader", false);

			// A hidden bar comes back as soon as one of its controls takes focus.
			const close = await tabUntil(
				(element) => element.getAttribute("aria-label") === "Close reader",
			);
			await expectVisiblyFocused(close);
			const next = await tabUntil(
				(element) => element.getAttribute("aria-label") === "Next page",
			);
			await expectVisiblyFocused(next);
			expect(getVisiblePageImage(1)).toBeTruthy();
		});

		test("page buttons keep a visible focus at the last page", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			const next = await tabUntil(
				(element) => element.getAttribute("aria-label") === "Next page",
			);
			await expectVisiblyFocused(next);

			await userEvent.keyboard("{Enter}");
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toHaveAttribute("data-current-page", "true");
			await userEvent.keyboard("{Enter}");
			await expect
				.element(page.getByRole("img", { name: "Page 3" }))
				.toHaveAttribute("data-current-page", "true");

			// The control stays focusable (and focused) once it has nothing to do.
			await expect.element(next).toHaveFocus();
			expect(next.getAttribute("aria-disabled")).toBe("true");
			await expectVisiblyFocused(next);
		});

		test("Space on a focused control activates it without turning the page", async () => {
			setupHappyPath(3);
			mockedSaveReadingProgress.mockImplementation(async (input) => ({
				status: "saved-online",
				progress: {
					...input,
					updatedAt: "2026-08-16T10:00:00.000Z",
					syncStatus: "synced",
				},
			}));

			await render(<ComicReader issueId={ISSUE_ID} initialPage={2} />);
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toHaveAttribute("data-current-page", "true");

			await tabUntil(
				(element) => element.getAttribute("aria-label") === "Previous page",
			);
			await userEvent.keyboard(" ");

			// The button's own action ran once; the global "next page" did not.
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toHaveAttribute("data-current-page", "true");
			await waitPastTapDelay();
			expect(getVisiblePageImage(1)).toBeTruthy();

			await expect
				.element(page.getByRole("status"))
				.toMatchTextContent("saved online only");
			await tabUntil(
				(element) => element.getAttribute("aria-label") === "Dismiss",
			);
			await userEvent.keyboard(" ");

			await expect
				.element(page.getByText(/saved online only/))
				.not.toBeInTheDocument();
			expect(getVisiblePageImage(1)).toBeTruthy();
		});
	});

	describe("keyboard shortcuts", () => {
		test("Space still turns the page after a control is clicked", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={3} />);
			await expect
				.element(page.getByRole("img", { name: "Page 3" }))
				.toBeInTheDocument();
			await mouseTapReaderAt(window.innerWidth / 2, 100);
			await expectControlShown("Previous page", true);

			await page.getByRole("button", { name: "Previous page" }).click();
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toHaveAttribute("data-current-page", "true");

			// The click didn't leave focus on "Previous page" for Space to repeat.
			await userEvent.keyboard(" ");
			await expect
				.element(page.getByRole("img", { name: "Page 3" }))
				.toHaveAttribute("data-current-page", "true");
		});

		test("clicking a control after keyboard focus hands Space back to the pages", async () => {
			setupHappyPath(3);
			const requestFullscreen = vi.fn(async () => undefined);
			Object.defineProperty(document.documentElement, "requestFullscreen", {
				configurable: true,
				value: requestFullscreen,
			});

			try {
				await render(<ComicReader issueId={ISSUE_ID} initialPage={3} />);
				await expect
					.element(page.getByRole("img", { name: "Page 3" }))
					.toBeInTheDocument();
				await tabUntil(
					(element) =>
						element.getAttribute("aria-label") === "Enter fullscreen",
				);

				await page.getByRole("button", { name: "Previous page" }).click();
				await expect
					.element(page.getByRole("img", { name: "Page 2" }))
					.toHaveAttribute("data-current-page", "true");

				await userEvent.keyboard(" ");
				await expect
					.element(page.getByRole("img", { name: "Page 3" }))
					.toHaveAttribute("data-current-page", "true");
				expect(requestFullscreen).not.toHaveBeenCalled();
			} finally {
				Reflect.deleteProperty(document.documentElement, "requestFullscreen");
			}
		});

		test("a press dragged off a control doesn't move focus on the next key activation", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
			const next = await tabUntil(
				(element) => element.getAttribute("aria-label") === "Next page",
			);

			// A mousedown on a control whose mouseup lands elsewhere never clicks.
			page
				.getByRole("button", { name: "Close reader" })
				.element()
				.dispatchEvent(
					new MouseEvent("mousedown", {
						bubbles: true,
						cancelable: true,
						button: 0,
					}),
				);
			await userEvent.keyboard("{Enter}");

			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toHaveAttribute("data-current-page", "true");
			await expect.element(next).toHaveFocus();
		});

		test("Shift+Tab back to the pages keeps hidden controls hidden", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
			await userEvent.tab();
			await userEvent.keyboard("{Enter}");
			await expectControlShown("Close reader", false);

			await userEvent.tab();
			await userEvent.tab({ shift: true });

			await expect.element(getReaderViewport()).toHaveFocus();
			await expectControlShown("Close reader", false);
		});

		test("Space on the focused pages still turns the page", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			await userEvent.keyboard(" ");
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toHaveAttribute("data-current-page", "true");

			await userEvent.tab();
			await expect.element(getReaderViewport()).toHaveFocus();
			await userEvent.keyboard(" ");
			await expect
				.element(page.getByRole("img", { name: "Page 3" }))
				.toHaveAttribute("data-current-page", "true");
		});

		test("leaves modified shortcuts to the browser", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			await userEvent.keyboard("{Control>}{ArrowRight}{/Control}");
			await userEvent.keyboard("{Alt>}{ArrowRight}{/Alt}");
			await waitPastTapDelay();

			expect(getVisiblePageImage(1)).toBeTruthy();
		});

		test("F without fullscreen support does not throw and taps still navigate", async () => {
			setupHappyPath(3);
			Object.defineProperty(document.documentElement, "requestFullscreen", {
				configurable: true,
				value: undefined,
			});
			const errors: unknown[] = [];
			const onError = (event: ErrorEvent) => {
				errors.push(event.error);
				event.preventDefault();
			};
			window.addEventListener("error", onError);

			try {
				await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
				await expect
					.element(page.getByRole("img", { name: "Page 1" }))
					.toBeInTheDocument();

				await userEvent.keyboard("f");
				await userEvent.keyboard("F");
				await new Promise((resolve) => window.setTimeout(resolve, 50));
				expect(errors).toEqual([]);

				await mouseTapReaderAt(window.innerWidth - 20, 100);
				await expect
					.element(page.getByRole("img", { name: "Page 2" }))
					.toHaveAttribute("data-current-page", "true");
			} finally {
				window.removeEventListener("error", onError);
				// Drop the own-property shadow so the prototype method is back.
				Reflect.deleteProperty(document.documentElement, "requestFullscreen");
			}
		});
	});

	describe.each(VIEWPORTS)("overlay geometry (%s)", (_size, width, height) => {
		beforeAll(async () => {
			await page.viewport(width, height);
		});
		afterEach(async () => {
			await setSafeAreaInsets({ top: 0, bottom: 0, left: 0, right: 0 });
		});
		afterAll(async () => {
			await page.viewport(...DEFAULT_VIEWPORT);
		});

		test("controls and notices stay clear of the device safe areas", async () => {
			setupHappyPath(3);
			mockedSaveReadingProgress.mockImplementation(async (input) => ({
				status: "saved-online",
				progress: {
					...input,
					updatedAt: "2026-08-16T10:00:00.000Z",
					syncStatus: "synced",
				},
			}));
			const insets = { top: 47, bottom: 34, left: 44, right: 44 };
			await setSafeAreaInsets(insets);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={2} />);
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();
			await mouseTapReaderAt(window.innerWidth / 2, 300);
			await expectControlShown("Close reader", true);

			const close = getHudControl("Close reader").getBoundingClientRect();
			const fullscreen =
				getHudControl("Enter fullscreen").getBoundingClientRect();
			expect(close.top).toBeGreaterThanOrEqual(insets.top);
			expect(close.right).toBeLessThanOrEqual(window.innerWidth - insets.right);
			expect(fullscreen.top).toBeGreaterThanOrEqual(insets.top);
			expect(fullscreen.left).toBeGreaterThanOrEqual(insets.left);

			for (const label of ["Previous page", "Next page"]) {
				const rect = getHudControl(label).getBoundingClientRect();
				expect(rect.bottom).toBeLessThanOrEqual(
					window.innerHeight - insets.bottom,
				);
				expect(isHittable(getHudControl(label))).toBe(true);
			}

			const notice = page.getByRole("status").element().getBoundingClientRect();
			expect(notice.top).toBeGreaterThanOrEqual(close.bottom);
			expect(notice.left).toBeGreaterThanOrEqual(insets.left);
			expect(isHittable(getHudControl("Close reader"))).toBe(true);
		});

		test("keeps today's spacing when the device has no safe areas", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={2} />);
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();
			await mouseTapReaderAt(window.innerWidth / 2, 300);
			await expectControlShown("Close reader", true);

			// 16px edge padding, as before.
			const close = getHudControl("Close reader").getBoundingClientRect();
			expect(close.top).toBe(16);
			expect(window.innerWidth - close.right).toBe(16);
			const next = getHudControl("Next page").getBoundingClientRect();
			expect(window.innerHeight - next.bottom).toBe(16);
		});

		test.each([
			["read-next", "Dismiss next issue", { nextIssue: NEXT_ISSUE }],
			[
				"unavailable-next",
				"Dismiss notice",
				{ hasUndownloadedNextIssue: true },
			],
		] as const)(
			"the %s panel leaves page and close controls reachable",
			async (_state, dismissLabel, props) => {
				setupHappyPath(2);
				await setSafeAreaInsets({ top: 47, bottom: 34, left: 0, right: 0 });

				await render(
					<ComicReader issueId={ISSUE_ID} initialPage={2} {...props} />,
				);
				await expect
					.element(page.getByRole("img", { name: "Page 2" }))
					.toBeInTheDocument();
				await vi.waitFor(() => expect(getEndPanel()).not.toBeNull());
				await mouseTapReaderAt(window.innerWidth / 2, 300);
				await expectControlShown("Previous page", true);

				const panel = requireEndPanel().getBoundingClientRect();
				const previous = getHudControl("Previous page");
				// The panel sits above the page controls rather than over them.
				expect(panel.bottom).toBeLessThanOrEqual(
					previous.getBoundingClientRect().top,
				);
				expect(panel.bottom).toBeLessThanOrEqual(window.innerHeight - 34);
				for (const label of ["Previous page", "Close reader"]) {
					expect(isHittable(getHudControl(label))).toBe(true);
				}
				// Next is inert on the last page (aria-disabled), so check the row's
				// page counter beside it is uncovered instead.
				expect(isHittable(page.getByText("2 / 2").element())).toBe(true);
				expect(
					isHittable(
						page.getByRole("button", { name: dismissLabel }).element(),
					),
				).toBe(true);

				// Previous still navigates from the final page.
				await page.getByRole("button", { name: "Previous page" }).click();
				await expect
					.element(page.getByRole("img", { name: "Page 1" }))
					.toHaveAttribute("data-current-page", "true");
				await vi.waitFor(() => expect(getEndPanel()).toBeNull());
			},
		);
	});

	describe("final-page panel", () => {
		test("can be dismissed to see the whole page", async () => {
			setupHappyPath(2);

			await render(
				<ComicReader
					issueId={ISSUE_ID}
					initialPage={2}
					nextIssue={NEXT_ISSUE}
				/>,
			);
			await expect
				.element(page.getByRole("link", { name: "Read next" }))
				.toBeInTheDocument();
			const panelBox = requireEndPanel().getBoundingClientRect();

			await page.getByRole("button", { name: "Dismiss next issue" }).click();

			await vi.waitFor(() => expect(getEndPanel()).toBeNull());
			// Nothing but the page is left where the panel was.
			expect(getReaderViewport().contains(elementAtCentre(panelBox))).toBe(
				true,
			);
			await expect.element(getReaderViewport()).toHaveFocus();

			// Bringing the controls back brings the panel back too.
			await mouseTapReaderAt(window.innerWidth / 2, 300);
			await vi.waitFor(() => expect(getEndPanel()).not.toBeNull());
		});
		test("returns after leaving and coming back to the last page", async () => {
			setupHappyPath(2);

			await render(
				<ComicReader
					issueId={ISSUE_ID}
					initialPage={2}
					nextIssue={NEXT_ISSUE}
				/>,
			);
			await expect
				.element(page.getByRole("link", { name: "Read next" }))
				.toBeInTheDocument();
			await page.getByRole("button", { name: "Dismiss next issue" }).click();
			await vi.waitFor(() => expect(getEndPanel()).toBeNull());

			await userEvent.keyboard("{ArrowLeft}");
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toHaveAttribute("data-current-page", "true");
			await userEvent.keyboard("{ArrowRight}");

			await expect
				.element(page.getByRole("link", { name: "Read next" }))
				.toBeInTheDocument();
		});

		test("the iOS fullscreen hint stacks above it instead of covering it", async () => {
			setupHappyPath(2);
			Object.defineProperty(document.documentElement, "requestFullscreen", {
				configurable: true,
				value: undefined,
			});

			try {
				await render(
					<ComicReader
						issueId={ISSUE_ID}
						initialPage={2}
						nextIssue={NEXT_ISSUE}
					/>,
				);
				await expect
					.element(page.getByRole("link", { name: "Read next" }))
					.toBeInTheDocument();
				await mouseTapReaderAt(window.innerWidth / 2, 300);
				await page.getByRole("button", { name: "Enter fullscreen" }).click();

				const gotIt = page.getByRole("button", { name: "Got it" });
				await expect.element(gotIt).toBeInTheDocument();
				expect(
					gotIt.element().getBoundingClientRect().bottom,
				).toBeLessThanOrEqual(requireEndPanel().getBoundingClientRect().top);
				expect(
					isHittable(
						page.getByRole("button", { name: "Dismiss next issue" }).element(),
					),
				).toBe(true);
				expect(isHittable(getHudControl("Previous page"))).toBe(true);
			} finally {
				Reflect.deleteProperty(document.documentElement, "requestFullscreen");
			}
		});

		test("keyboard dismissal hands focus to the pages", async () => {
			setupHappyPath(1);

			await render(
				<ComicReader
					issueId={ISSUE_ID}
					initialPage={1}
					hasUndownloadedNextIssue={true}
				/>,
			);
			await expect
				.element(page.getByText("Next issue isn’t downloaded"))
				.toBeInTheDocument();

			await tabUntil(
				(element) => element.getAttribute("aria-label") === "Dismiss notice",
			);
			await userEvent.keyboard("{Enter}");

			await expect
				.element(page.getByText("Next issue isn’t downloaded"))
				.not.toBeInTheDocument();
			await expect.element(getReaderViewport()).toHaveFocus();
		});

		test("turning the page from a focused panel control keeps focus in the reader", async () => {
			setupHappyPath(2);

			await render(
				<ComicReader
					issueId={ISSUE_ID}
					initialPage={2}
					nextIssue={NEXT_ISSUE}
				/>,
			);
			await expect
				.element(page.getByRole("link", { name: "Read next" }))
				.toBeInTheDocument();
			await tabUntil(
				(element) =>
					element.getAttribute("aria-label") === "Dismiss next issue",
			);

			await userEvent.keyboard("{ArrowLeft}");

			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toHaveAttribute("data-current-page", "true");
			await vi.waitFor(() => expect(getEndPanel()).toBeNull());
			await expect.element(getReaderViewport()).toHaveFocus();
		});

		test("the unavailable notice lets taps through to the page", async () => {
			setupHappyPath(1);

			await render(
				<ComicReader
					issueId={ISSUE_ID}
					initialPage={1}
					hasUndownloadedNextIssue={true}
				/>,
			);
			const notice = page.getByText("Next issue isn’t downloaded");
			await expect.element(notice).toBeInTheDocument();

			const hit = elementAtCentre(notice.element().getBoundingClientRect());
			expect(getReaderViewport().contains(hit)).toBe(true);
			expect(
				isHittable(
					page.getByRole("button", { name: "Dismiss notice" }).element(),
				),
			).toBe(true);
		});
	});

	describe("next issue CTA", () => {
		test("shows a read-next action on the final page when a downloaded next issue is provided", async () => {
			setupHappyPath(2);

			await render(
				<ComicReader
					issueId={ISSUE_ID}
					initialPage={1}
					nextIssue={NEXT_ISSUE}
				/>,
			);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			expect(
				document.querySelector('a[href="/comic/next-issue/read"]'),
			).toBeNull();

			await userEvent.keyboard("{ArrowRight}");

			await expect
				.element(page.getByRole("link", { name: "Read next" }))
				.toBeInTheDocument();
			expect(
				document.querySelector('a[href="/comic/next-issue/read"]'),
			).not.toBeNull();
			await expect
				.element(page.getByText("Sardine Squad #4"))
				.toBeInTheDocument();
		});

		test("hides the final-page read-next action when no next issue is provided", async () => {
			setupHappyPath(1);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();

			expect(document.querySelector('a[href$="/read"]')).toBeNull();
		});

		test("shows the canonical gap message on the final page", async () => {
			setupHappyPath(1);

			await render(
				<ComicReader
					issueId={ISSUE_ID}
					initialPage={1}
					hasUndownloadedNextIssue={true}
				/>,
			);

			await expect
				.element(page.getByText("Next issue isn’t downloaded"))
				.toBeInTheDocument();
		});
	});

	describe("progress saving", () => {
		test("persists one-based local progress after page navigation", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
			await userEvent.keyboard("{ArrowRight}");

			await vi.waitFor(() => {
				expect(mockedSaveReadingProgress).toHaveBeenCalledWith({
					issueId: ISSUE_ID,
					currentPage: 2,
					totalPages: 3,
				});
			});
		});

		test("saves each page once", async () => {
			setupHappyPath(3);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			await expect
				.element(page.getByRole("img", { name: "Page 1" }))
				.toBeInTheDocument();
			// Page 1 is saved from an effect after paint; turn only once it has run.
			await vi.waitFor(() => {
				expect(mockedSaveReadingProgress).toHaveBeenCalledOnce();
			});
			await userEvent.keyboard("{ArrowRight}");
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toBeInTheDocument();

			await vi.waitFor(() => {
				expect(
					mockedSaveReadingProgress.mock.calls.map(
						([input]) => input.currentPage,
					),
				).toEqual([1, 2]);
			});
		});

		test("says when progress is saved online only and keeps reading", async () => {
			setupHappyPath(3);
			mockedSaveReadingProgress.mockImplementation(async (input) => ({
				status: "saved-online",
				progress: {
					...input,
					updatedAt: "2026-08-16T10:00:00.000Z",
					syncStatus: "synced",
				},
			}));

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);

			await expect
				.element(page.getByRole("status"))
				.toMatchTextContent("saved online only");
			await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
			await userEvent.keyboard("{ArrowRight}");
			await expect
				.element(page.getByRole("img", { name: "Page 2" }))
				.toHaveAttribute("data-current-page", "true");
		});

		test("warns when progress can't be saved anywhere and retries", async () => {
			setupHappyPath(3);
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			mockedSaveReadingProgress.mockRejectedValueOnce(
				new Error("storage and network failed"),
			);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);

			const alert = page.getByRole("alert");
			await expect.element(alert).toMatchTextContent("couldn’t be saved");
			await expect
				.element(page.getByText(/saved online only/))
				.not.toBeInTheDocument();

			await alert.getByRole("button", { name: "Retry" }).click();

			await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
			expect(
				mockedSaveReadingProgress.mock.calls.map(
					([input]) => input.currentPage,
				),
			).toEqual([1, 1]);
		});

		test("keeps the warning when a retry fails again", async () => {
			setupHappyPath(3);
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			mockedSaveReadingProgress.mockRejectedValue(
				new Error("storage and network failed"),
			);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);

			const retry = page.getByRole("alert").getByRole("button", {
				name: "Retry",
			});
			await expect.element(retry).toBeEnabled();
			await retry.click();

			await vi.waitFor(() => {
				expect(mockedSaveReadingProgress).toHaveBeenCalledTimes(2);
			});
			await expect.element(retry).toBeEnabled();
			await expect
				.element(page.getByRole("alert"))
				.toMatchTextContent("couldn’t be saved");
		});

		test("ignores a slower, older save result", async () => {
			setupHappyPath(3);
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			const firstSave = Promise.withResolvers<never>();
			mockedSaveReadingProgress.mockReturnValueOnce(firstSave.promise);

			await render(<ComicReader issueId={ISSUE_ID} initialPage={1} />);
			// The first (page 1) save stays pending until a newer one has settled.
			await vi.waitFor(() => {
				expect(mockedSaveReadingProgress).toHaveBeenCalledOnce();
			});
			await userEvent.keyboard("{ArrowRight}");
			await vi.waitFor(() => {
				expect(mockedSaveReadingProgress).toHaveBeenCalledTimes(2);
			});

			firstSave.reject(new Error("stale failure"));
			await new Promise((resolve) => window.setTimeout(resolve, 50));

			await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
		});
	});
});
