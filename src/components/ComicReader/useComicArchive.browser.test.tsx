import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type MockInstance,
	test,
	vi,
} from "vitest";
import { render } from "vitest-browser-preact";
import type { ComicArchive, UseComicArchiveOptions } from "./useComicArchive";

vi.mock("./comicReader.utils", () => ({
	downloadCbz: vi.fn(),
	extractPages: vi.fn(),
}));

const { downloadCbz, extractPages } = await import("./comicReader.utils");
const { useComicArchive } = await import("./useComicArchive");

const mockedDownloadCbz = vi.mocked(downloadCbz);
const mockedExtractPages = vi.mocked(extractPages);

/** Each issue's archive bytes carry its id, so extraction can tell them apart. */
function archiveFor(issueId: string): Uint8Array {
	return new TextEncoder().encode(issueId);
}

function urlsFor(issueId: string, count = 2): string[] {
	return Array.from(
		{ length: count },
		(_, index) => `blob:test/${issueId}-${index}`,
	);
}

const startPages: Record<string, () => Promise<number>> = {
	a: async () => 1,
	b: async () => 2,
};

const failingStartPage = async (): Promise<number> => {
	throw new Error("Progress lookup failed");
};

let archive: ComicArchive;
let revokeSpy: MockInstance<typeof URL.revokeObjectURL>;

function Harness(props: Omit<UseComicArchiveOptions, "resolveStartPage">) {
	archive = useComicArchive({
		...props,
		resolveStartPage: startPages[props.issueId],
	});
	return null;
}

function revokedUrls(): string[] {
	return revokeSpy.mock.calls.map(([url]) => url);
}

beforeEach(() => {
	revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
	mockedDownloadCbz.mockImplementation(async (issueId, onProgress) => {
		onProgress(1);
		return archiveFor(issueId);
	});
	mockedExtractPages.mockImplementation(async (cbz) =>
		urlsFor(new TextDecoder().decode(cbz)),
	);
});

afterEach(() => {
	vi.resetAllMocks();
	vi.restoreAllMocks();
});

describe("useComicArchive", () => {
	test("publishes the pages and the resolved start page once ready", async () => {
		const download = Promise.withResolvers<Uint8Array>();
		mockedDownloadCbz.mockReturnValueOnce(download.promise);
		const onReady = vi.fn();
		await render(<Harness issueId="b" onReady={onReady} />);

		expect(archive.isLoading.value).toBe(true);
		expect(archive.phase.value).toBe("downloading");
		expect(onReady).not.toHaveBeenCalled();

		mockedDownloadCbz.mock.calls[0][1](1);
		download.resolve(archiveFor("b"));
		await vi.waitFor(() => expect(archive.isLoading.value).toBe(false));
		expect(archive.phase.value).toBe("ready");
		expect(archive.downloadProgress.value).toBe(1);
		expect(archive.pages.value).toEqual(urlsFor("b"));
		expect(archive.error.value).toBeNull();
		expect(onReady).toHaveBeenCalledExactlyOnceWith(urlsFor("b"), 2);
		expect(revokeSpy).not.toHaveBeenCalled();
	});

	test("reports a failed load as an error", async () => {
		mockedDownloadCbz.mockRejectedValue(new Error("Download failed (500)"));
		const onReady = vi.fn();
		await render(<Harness issueId="a" onReady={onReady} />);

		await vi.waitFor(() => expect(archive.isLoading.value).toBe(false));
		expect(archive.error.value).toBe("Download failed (500)");
		expect(archive.pages.value).toEqual([]);
		expect(onReady).not.toHaveBeenCalled();
	});

	test("reports a failed start page lookup as an error", async () => {
		const onReady = vi.fn();
		function FailingHarness() {
			archive = useComicArchive({
				issueId: "a",
				onReady,
				resolveStartPage: failingStartPage,
			});
			return null;
		}
		await render(<FailingHarness />);

		await vi.waitFor(() => expect(archive.isLoading.value).toBe(false));
		expect(archive.error.value).toBe("Progress lookup failed");
		expect(archive.pages.value).toEqual([]);
		expect(mockedExtractPages).not.toHaveBeenCalled();
		expect(onReady).not.toHaveBeenCalled();
	});

	test("keeps reading when the archive can't be saved, and the notice can be dismissed", async () => {
		mockedDownloadCbz.mockImplementation(
			async (issueId, onProgress, _metadata, options) => {
				options?.onSaveError?.(new DOMException("denied", "SecurityError"));
				onProgress(1);
				return archiveFor(issueId);
			},
		);
		await render(<Harness issueId="a" onReady={vi.fn()} />);

		await vi.waitFor(() => expect(archive.isLoading.value).toBe(false));
		expect(archive.pages.value).toEqual(urlsFor("a"));
		expect(archive.saveError.value).toBe(
			"This comic couldn’t be saved for offline reading.",
		);

		archive.dismissSaveError();
		expect(archive.saveError.value).toBeNull();
	});

	test("revokes every page URL on unmount", async () => {
		const { unmount } = await render(<Harness issueId="a" onReady={vi.fn()} />);
		await vi.waitFor(() => expect(archive.isLoading.value).toBe(false));

		await unmount();

		expect(revokedUrls()).toEqual(urlsFor("a"));
	});

	test("revokes the previous comic's URLs when switching comics", async () => {
		const onReady = vi.fn();
		const { rerender } = await render(
			<Harness issueId="a" onReady={onReady} />,
		);
		await vi.waitFor(() => expect(archive.isLoading.value).toBe(false));

		const nextDownload = Promise.withResolvers<Uint8Array>();
		mockedDownloadCbz.mockReturnValueOnce(nextDownload.promise);
		await rerender(<Harness issueId="b" onReady={onReady} />);

		// The old pages are gone, and the reader is loading the new comic.
		expect(revokedUrls()).toEqual(urlsFor("a"));
		expect(archive.pages.value).toEqual([]);
		expect(archive.isLoading.value).toBe(true);
		expect(archive.phase.value).toBe("downloading");
		expect(archive.downloadProgress.value).toBe(0);

		nextDownload.resolve(archiveFor("b"));
		await vi.waitFor(() => expect(archive.isLoading.value).toBe(false));
		expect(archive.pages.value).toEqual(urlsFor("b"));
		expect(onReady).toHaveBeenLastCalledWith(urlsFor("b"), 2);
		expect(revokedUrls()).toEqual(urlsFor("a"));
	});

	test("ignores a download that finishes after switching comics", async () => {
		const staleDownload = Promise.withResolvers<Uint8Array>();
		let staleProgress: ((ratio: number) => void) | undefined;
		let staleSaveError: ((error: unknown) => void) | undefined;
		mockedDownloadCbz.mockImplementationOnce(
			(_issueId, onProgress, _metadata, options) => {
				staleProgress = onProgress;
				staleSaveError = options?.onSaveError;
				return staleDownload.promise;
			},
		);
		const onReady = vi.fn();
		const { rerender } = await render(
			<Harness issueId="a" onReady={onReady} />,
		);
		await rerender(<Harness issueId="b" onReady={onReady} />);
		await vi.waitFor(() => expect(archive.isLoading.value).toBe(false));

		staleProgress?.(0.25);
		staleSaveError?.(new Error("stale save failure"));
		staleDownload.resolve(archiveFor("a"));
		await staleDownload.promise;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(mockedExtractPages).toHaveBeenCalledTimes(1);
		expect(archive.pages.value).toEqual(urlsFor("b"));
		expect(archive.downloadProgress.value).toBe(1);
		expect(archive.saveError.value).toBeNull();
		expect(onReady).toHaveBeenCalledExactlyOnceWith(urlsFor("b"), 2);
	});

	test("revokes pages extracted after switching comics instead of showing them", async () => {
		const staleExtraction = Promise.withResolvers<string[]>();
		mockedExtractPages.mockReturnValueOnce(staleExtraction.promise);
		const onReady = vi.fn();
		const { rerender } = await render(
			<Harness issueId="a" onReady={onReady} />,
		);
		await vi.waitFor(() => expect(archive.phase.value).toBe("extracting"));

		await rerender(<Harness issueId="b" onReady={onReady} />);
		await vi.waitFor(() => expect(archive.isLoading.value).toBe(false));

		staleExtraction.resolve(urlsFor("a"));
		await vi.waitFor(() => expect(revokedUrls()).toEqual(urlsFor("a")));
		expect(archive.pages.value).toEqual(urlsFor("b"));
		expect(onReady).toHaveBeenCalledExactlyOnceWith(urlsFor("b"), 2);
	});

	test("ignores a failure that arrives after switching comics", async () => {
		const staleDownload = Promise.withResolvers<Uint8Array>();
		mockedDownloadCbz.mockReturnValueOnce(staleDownload.promise);
		const { rerender } = await render(
			<Harness issueId="a" onReady={vi.fn()} />,
		);
		await rerender(<Harness issueId="b" onReady={vi.fn()} />);
		await vi.waitFor(() => expect(archive.isLoading.value).toBe(false));

		staleDownload.reject(new Error("Download failed (500)"));
		await staleDownload.promise.catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(archive.error.value).toBeNull();
		expect(archive.pages.value).toEqual(urlsFor("b"));
	});

	test("revokes pages extracted after unmounting", async () => {
		const staleExtraction = Promise.withResolvers<string[]>();
		mockedExtractPages.mockReturnValueOnce(staleExtraction.promise);
		const onReady = vi.fn();
		const { unmount } = await render(<Harness issueId="a" onReady={onReady} />);
		await vi.waitFor(() => expect(archive.phase.value).toBe("extracting"));

		await unmount();
		staleExtraction.resolve(urlsFor("a"));

		await vi.waitFor(() => expect(revokedUrls()).toEqual(urlsFor("a")));
		expect(onReady).not.toHaveBeenCalled();
	});
});
