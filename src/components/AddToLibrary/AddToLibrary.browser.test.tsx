import { $offline } from "@stores/offline.store";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-preact";

vi.mock("./addToLibrary.utils", () => ({
	addSeriesToLibrary: vi.fn(),
	isSeriesIndexed: vi.fn(),
}));

const { addSeriesToLibrary, isSeriesIndexed } = await import(
	"./addToLibrary.utils"
);
const { AddToLibrary } = await import("./AddToLibrary");
const mockedAdd = vi.mocked(addSeriesToLibrary);
const mockedIndexed = vi.mocked(isSeriesIndexed);

const AWAITING_SYNC =
	"It appears in your library after the next scheduled sync.";

let visibility: DocumentVisibilityState = "visible";

/** Simulates the reader leaving and returning to the tab. */
async function returnToTab() {
	// Preact registers effects after paint; let pending ones attach first.
	await new Promise((resolve) => requestAnimationFrame(resolve));
	await new Promise((resolve) => setTimeout(resolve));
	visibility = "hidden";
	document.dispatchEvent(new Event("visibilitychange"));
	visibility = "visible";
	document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
	$offline.setKey("online", true);
	mockedAdd.mockResolvedValue("accepted");
	mockedIndexed.mockResolvedValue(false);
	visibility = "visible";
	vi.spyOn(document, "visibilityState", "get").mockImplementation(
		() => visibility,
	);
});

afterEach(() => {
	vi.resetAllMocks();
	vi.restoreAllMocks();
	$offline.setKey("online", true);
});

describe("AddToLibrary", () => {
	test("says Mylar accepted the series without claiming it is browsable", async () => {
		await render(<AddToLibrary seriesId="series-1" />);

		await page.getByRole("button", { name: "Add to library" }).click();
		await expect
			.element(page.getByRole("button", { name: "Sent to Mylar" }))
			.toBeDisabled();
		await expect
			.element(page.getByRole("status"))
			.toHaveTextContent(`Mylar accepted this series. ${AWAITING_SYNC}`);
		await expect
			.element(page.getByText("Now in your library."))
			.not.toBeInTheDocument();
		expect(mockedAdd).toHaveBeenCalledTimes(1);
		expect(mockedAdd).toHaveBeenCalledWith("series-1");
	});

	test("reports a series Mylar already has", async () => {
		mockedAdd.mockResolvedValue("already-added");
		await render(<AddToLibrary seriesId="series-1" />);

		await page.getByRole("button", { name: "Add to library" }).click();
		await expect
			.element(page.getByRole("button", { name: "In Mylar" }))
			.toBeDisabled();
		await expect
			.element(page.getByRole("status"))
			.toHaveTextContent(`Mylar already has this series. ${AWAITING_SYNC}`);
	});

	test("starts as awaiting sync when Mylar already tracks the series", async () => {
		await render(<AddToLibrary seriesId="series-1" inMylar />);

		await expect
			.element(page.getByRole("button", { name: "In Mylar" }))
			.toBeDisabled();
		await expect
			.element(page.getByRole("status"))
			.toHaveTextContent(`Mylar already has this series. ${AWAITING_SYNC}`);
		expect(mockedAdd).not.toHaveBeenCalled();
	});

	test("shows the indexed state once the sync has picked the series up", async () => {
		await render(<AddToLibrary seriesId="series-1" />);
		await page.getByRole("button", { name: "Add to library" }).click();
		await expect
			.element(page.getByRole("button", { name: "Sent to Mylar" }))
			.toBeDisabled();

		await returnToTab();
		await vi.waitFor(() =>
			expect(mockedIndexed).toHaveBeenCalledWith("series-1"),
		);
		await expect
			.element(page.getByRole("button", { name: "Sent to Mylar" }))
			.toBeInTheDocument();

		mockedIndexed.mockResolvedValue(true);
		await returnToTab();

		await expect
			.element(page.getByRole("button", { name: "In library" }))
			.toBeDisabled();
		await expect
			.element(page.getByRole("status"))
			.toHaveTextContent("Now in your library. Reload to browse it");
		await expect
			.element(page.getByRole("link", { name: "Reload to browse it" }))
			.toHaveAttribute("href", location.pathname + location.search);
		await expect
			.element(page.getByRole("link", { name: "Reload to browse it" }))
			.toHaveAttribute("data-astro-reload");
		expect(mockedIndexed).toHaveBeenCalledTimes(2);
		expect(mockedAdd).toHaveBeenCalledTimes(1);
	});

	test("does not recheck indexing while offline", async () => {
		await render(<AddToLibrary seriesId="series-1" inMylar />);
		$offline.setKey("online", false);

		await returnToTab();

		await expect
			.element(page.getByRole("button", { name: "In Mylar" }))
			.toBeDisabled();
		expect(mockedIndexed).not.toHaveBeenCalled();
	});

	test("rechecks indexing when the connection returns", async () => {
		mockedIndexed.mockResolvedValue(true);
		await render(<AddToLibrary seriesId="series-1" inMylar />);
		$offline.setKey("online", false);
		await returnToTab();
		expect(mockedIndexed).not.toHaveBeenCalled();

		$offline.setKey("online", true);

		await expect
			.element(page.getByRole("button", { name: "In library" }))
			.toBeDisabled();
		expect(mockedIndexed).toHaveBeenCalledTimes(1);
	});

	test("asks to sign in when the session expired", async () => {
		mockedAdd.mockResolvedValue("auth-required");
		await render(<AddToLibrary seriesId="series-1" />);

		await page.getByRole("button", { name: "Add to library" }).click();
		await expect
			.element(page.getByText("Sign in again to add this series."))
			.toBeInTheDocument();
		await expect
			.element(page.getByRole("button", { name: "Add to library" }))
			.toBeEnabled();
	});

	test("allows retry after a failure", async () => {
		mockedAdd.mockResolvedValueOnce("failed");
		await render(<AddToLibrary seriesId="series-1" />);

		await page.getByRole("button", { name: "Add to library" }).click();
		await expect.element(page.getByRole("alert")).toBeInTheDocument();
		await returnToTab();
		expect(mockedIndexed).not.toHaveBeenCalled();

		await page.getByRole("button", { name: "Retry add" }).click();
		await expect
			.element(page.getByRole("button", { name: "Sent to Mylar" }))
			.toBeDisabled();
		expect(mockedAdd).toHaveBeenCalledTimes(2);
	});

	test("waits for a connection instead of queueing offline", async () => {
		$offline.setKey("online", false);
		await render(<AddToLibrary seriesId="series-1" />);

		await expect
			.element(page.getByRole("button", { name: "Available when online" }))
			.toBeDisabled();

		$offline.setKey("online", true);

		await expect
			.element(page.getByRole("button", { name: "Add to library" }))
			.toBeEnabled();
	});
});
