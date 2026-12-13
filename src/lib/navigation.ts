import type { Issue } from "@data/comics.types";

type PrimaryNavItem = { href: string; label: string };

/** Primary navigation. The saved-comics page keeps its `/cache` route. */
export const PRIMARY_NAV: readonly PrimaryNavItem[] = [
	{ href: "/series", label: "Series" },
	{ href: "/new", label: "New" },
	{ href: "/cache", label: "Downloads" },
];

/** True when `pathname` is the nav item's route or sits beneath it. */
export function isActiveRoute(pathname: string, href: string): boolean {
	return pathname === href || pathname.startsWith(`${href}/`);
}

/** Downloaded issues open straight in the reader, which resumes at the saved page. */
export function continueReadingHref(
	issue: Pick<Issue, "issue_id" | "download_status">,
): string | null {
	return issue.download_status === "Downloaded"
		? `/comic/${issue.issue_id}/read`
		: null;
}
