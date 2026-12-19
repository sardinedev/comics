/** What had focus as each utility popover opened. */
const focusedAtOpen = new WeakMap<HTMLElement, Element | null>();

function utilityPopover(event: Event): HTMLElement | null {
	const popover = event.target;
	return popover instanceof HTMLElement &&
		popover.matches("[data-utility-popover]")
		? popover
		: null;
}

function rememberFocus(event: Event): void {
	const popover = utilityPopover(event);
	if (popover && (event as ToggleEvent).newState === "open") {
		focusedAtOpen.set(popover, document.activeElement);
	}
}

/**
 * Return focus to a utility popover's trigger when it closes while focus was
 * inside it, nowhere, or still where it was when the popover opened. The last
 * case is Safari, which doesn't focus buttons on click, so focus stays on the
 * page (often `<main tabindex="-1">`). Focus is left alone when the user moved
 * it elsewhere or another popover just opened.
 */
function returnFocus(event: Event): void {
	const popover = utilityPopover(event);
	if (!popover || (event as ToggleEvent).newState !== "closed") return;
	const active = document.activeElement;
	const unmoved =
		!active ||
		active === document.body ||
		active === focusedAtOpen.get(popover) ||
		popover.contains(active);
	focusedAtOpen.delete(popover);
	if (!unmoved || document.querySelector(":popover-open")) return;
	document
		.querySelector<HTMLElement>(
			`[popovertarget="${popover.id}"]:not([popovertargetaction="hide"])`,
		)
		?.focus();
}

/**
 * Listen once on the document. `beforetoggle` and `toggle` don't bubble, so
 * capture them; the listeners then cover popovers swapped in by ClientRouter
 * navigations too.
 */
export function bindUtilityPopovers(): void {
	document.removeEventListener("beforetoggle", rememberFocus, true);
	document.removeEventListener("toggle", returnFocus, true);
	document.addEventListener("beforetoggle", rememberFocus, true);
	document.addEventListener("toggle", returnFocus, true);
}
