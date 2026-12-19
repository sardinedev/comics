import { afterEach, describe, expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import { focusPopoverInvokers } from "./popoverFocus";

/** Mirrors the markup `UtilityPopover.astro` and its triggers render. */
function mount(id: string) {
	const trigger = document.createElement("button");
	trigger.type = "button";
	trigger.setAttribute("popovertarget", id);
	trigger.textContent = `Open ${id}`;

	const popover = document.createElement("div");
	popover.id = id;
	popover.setAttribute("popover", "auto");
	popover.tabIndex = -1;
	popover.innerHTML = `
		<button type="button" popovertarget="${id}" popovertargetaction="hide">Close</button>
		<a href="#${id}-option">Option</a>`;

	document.body.append(trigger, popover);
	const close = popover.querySelector("button") as HTMLButtonElement;
	const option = popover.querySelector("a") as HTMLAnchorElement;
	return { trigger, popover, close, option };
}

const isOpen = (popover: HTMLElement) => popover.matches(":popover-open");

/**
 * A click that runs the button's activation behaviour without moving focus,
 * as Safari does for real pointer clicks on buttons.
 */
const safariClick = (button: HTMLButtonElement) =>
	button.dispatchEvent(new MouseEvent("click", { bubbles: true }));

focusPopoverInvokers();

afterEach(() => {
	document.body.replaceChildren();
});

describe("popover focus", () => {
	test("Escape closes the panel and focus returns to its trigger", async () => {
		const { trigger, popover, option } = mount("filter");
		await userEvent.click(trigger);
		expect(isOpen(popover)).toBe(true);
		option.focus();

		await userEvent.keyboard("{Escape}");

		expect(isOpen(popover)).toBe(false);
		expect(document.activeElement).toBe(trigger);
	});

	test("the close button closes the panel and focus returns to its trigger", async () => {
		const { trigger, popover, close } = mount("filter");
		await userEvent.click(trigger);

		await userEvent.click(close);

		expect(isOpen(popover)).toBe(false);
		expect(document.activeElement).toBe(trigger);
	});

	test("a click that doesn't focus the trigger still makes it the restore target", () => {
		// Safari on a page whose `<main tabindex="-1">` holds focus.
		const main = document.createElement("main");
		main.tabIndex = -1;
		document.body.prepend(main);
		main.focus();
		const { trigger, popover, close } = mount("filter");

		safariClick(trigger);
		expect(isOpen(popover)).toBe(true);
		expect(document.activeElement).toBe(trigger);

		// Safari's click on the close button lands focus on the panel.
		popover.focus();
		safariClick(close);

		expect(isOpen(popover)).toBe(false);
		expect(document.activeElement).toBe(trigger);
	});

	test("clicking outside dismisses the panel", async () => {
		// A separate target: clicking the body near its corner would hit the trigger
		// and close the panel by toggling rather than by light dismiss.
		const outside = document.createElement("p");
		outside.textContent = "Outside";
		document.body.prepend(outside);
		const { trigger, popover } = mount("filter");
		await userEvent.click(trigger);

		await userEvent.click(outside);

		expect(isOpen(popover)).toBe(false);
	});

	test("opening one panel closes the other and leaves focus on the new trigger", async () => {
		const filter = mount("filter");
		const sort = mount("sort");
		await userEvent.click(filter.trigger);

		sort.trigger.focus();
		await userEvent.keyboard("{Enter}");

		expect(isOpen(filter.popover)).toBe(false);
		expect(isOpen(sort.popover)).toBe(true);
		expect(document.activeElement).toBe(sort.trigger);
	});

	test("focus the user moved elsewhere is left alone", async () => {
		const { trigger, popover } = mount("filter");
		const elsewhere = document.createElement("button");
		elsewhere.textContent = "Elsewhere";
		document.body.prepend(elsewhere);
		await userEvent.click(trigger);

		elsewhere.focus();
		popover.hidePopover();

		expect(document.activeElement).toBe(elsewhere);
	});
});
