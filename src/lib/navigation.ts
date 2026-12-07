export type PrimaryNavItem = { href: string; label: string };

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
