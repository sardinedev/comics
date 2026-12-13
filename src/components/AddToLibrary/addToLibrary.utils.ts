import { flagIfSessionExpired } from "@stores/offline.store";

/**
 * `accepted` and `already-added` mean Mylar has the series; it only becomes
 * browsable here once the scheduled sync indexes it.
 */
export type AddSeriesResult =
	| "accepted"
	| "already-added"
	| "failed"
	| "auth-required";

const ENDPOINT = "/api/library/add";

/** Asks the server to add a series to Mylar. The route is idempotent. */
export async function addSeriesToLibrary(
	seriesId: string,
): Promise<AddSeriesResult> {
	try {
		const response = await fetch(ENDPOINT, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ seriesId }),
		});
		if (flagIfSessionExpired(response)) return "auth-required";
		if (!response.ok) return "failed";
		const { status } = (await response.json()) as { status?: unknown };
		return status === "accepted" || status === "already-added"
			? status
			: "failed";
	} catch {
		return "failed";
	}
}

/**
 * Checks whether the sync has indexed a series yet. Any failure counts as
 * "not yet" because the caller only uses this to upgrade a pending state.
 */
export async function isSeriesIndexed(seriesId: string): Promise<boolean> {
	try {
		const response = await fetch(
			`${ENDPOINT}?${new URLSearchParams({ seriesId })}`,
		);
		if (flagIfSessionExpired(response) || !response.ok) return false;
		const { indexed } = (await response.json()) as { indexed?: unknown };
		return indexed === true;
	} catch {
		return false;
	}
}
