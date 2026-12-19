function focusInvoker(event: MouseEvent): void {
	const target = event.target;
	if (!(target instanceof Element)) return;
	target.closest<HTMLButtonElement>("button[popovertarget]")?.focus();
}

/**
 * Focus popover invoker buttons on click. Safari doesn't focus buttons on
 * click, so a popover opened by pointer would remember the page (or
 * `<main tabindex="-1">`) as its previously focused element, and Escape or a
 * close button would leave focus there instead of on the trigger. Focusing the
 * invoker first lets the browser's own popover focus restoration work the
 * same everywhere.
 *
 * Capture runs before the button's activation behaviour opens the popover.
 * One document listener also covers popovers swapped in by ClientRouter.
 */
export function focusPopoverInvokers(): void {
	document.addEventListener("click", focusInvoker, true);
}
