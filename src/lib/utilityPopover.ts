/**
 * Return focus to a utility popover's trigger when it closes while focus was
 * inside it, or nowhere: after its own close button, or in Safari, which
 * doesn't focus buttons on click. Focus is left alone when the user moved it
 * elsewhere or another popover just opened.
 */
function returnFocus(event: Event): void {
	const popover = event.target;
	if (!(popover instanceof HTMLElement)) return;
	if (!popover.matches("[data-utility-popover]")) return;
	if ((event as ToggleEvent).newState !== "closed") return;
	const active = document.activeElement;
	if (active && active !== document.body && !popover.contains(active)) return;
	if (document.querySelector(":popover-open")) return;
	document
		.querySelector<HTMLElement>(
			`[popovertarget="${popover.id}"]:not([popovertargetaction="hide"])`,
		)
		?.focus();
}

/**
 * Listen once on the document. `toggle` doesn't bubble, so capture it; the
 * listener then covers popovers swapped in by ClientRouter navigations too.
 */
export function bindUtilityPopovers(): void {
	document.removeEventListener("toggle", returnFocus, true);
	document.addEventListener("toggle", returnFocus, true);
}
