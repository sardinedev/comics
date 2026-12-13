import { $offline } from "@stores/offline.store";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-preact";

vi.mock("@lib/pwa/client", () => ({ retryOfflinePreparation: vi.fn() }));

const { retryOfflinePreparation } = await import("@lib/pwa/client");
const { SyncStatus } = await import("./SyncStatus");

beforeEach(() => {
	$offline.set({
		online: true,
		shellStatus: "preparing",
		pendingProgress: 0,
		failedProgress: 0,
		authRequired: false,
	});
});
afterEach(() => vi.resetAllMocks());

describe("SyncStatus", () => {
	test("announces a failed preparation and offers Retry", async () => {
		$offline.setKey("shellStatus", "failed");
		await render(<SyncStatus />);

		await expect
			.element(page.getByRole("status").filter({ hasText: "Failed" }))
			.toBeInTheDocument();
		const retry = page.getByRole("button", { name: "Retry offline setup" });
		await retry.click();
		expect(retryOfflinePreparation).toHaveBeenCalledOnce();
	});

	test("hides Retry once preparation starts again", async () => {
		$offline.setKey("shellStatus", "failed");
		await render(<SyncStatus />);
		$offline.setKey("shellStatus", "preparing");

		await expect
			.element(page.getByRole("button", { name: "Retry offline setup" }))
			.not.toBeInTheDocument();
		await expect
			.element(page.getByRole("status").filter({ hasText: "Saving" }))
			.toBeInTheDocument();
	});

	test("does not offer Retry while offline", async () => {
		$offline.set({ ...$offline.get(), online: false, shellStatus: "failed" });
		await render(<SyncStatus />);

		await expect
			.element(page.getByRole("button", { name: "Retry offline setup" }))
			.not.toBeInTheDocument();
	});
});
