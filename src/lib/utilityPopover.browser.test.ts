import { afterEach, describe, expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import { bindUtilityPopovers } from "./utilityPopover";

/** Mirrors the markup `UtilityPopover.astro` and its triggers render. */
function mount(id: string) {
	const trigger = document.createElement("button");
	trigger.type = "button";
	trigger.setAttribute("popovertarget", id);
	trigger.textContent = `Open ${id}`;

	const popover = document.createElement("div");
	popover.id = id;
	popover.setAttribute("popover", "auto");
	popover.setAttribute("data-utility-popover", "");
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

bindUtilityPopovers();

afterEach(() => {
	document.body.replaceChildren();
});

describe("utility popovers", () => {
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

	test("focus returns to the trigger even when opening never focused it", async () => {
		// Safari doesn't focus buttons on click, so the popover's "previously
		// focused element" is the body and native restoration lands there.
		const { trigger, popover, close } = mount("filter");
		popover.showPopover();
		expect(document.activeElement).toBe(document.body);

		await userEvent.click(close);

		expect(isOpen(popover)).toBe(false);
		expect(document.activeElement).toBe(trigger);
	});

	test("focus returns to the trigger when it never left the page landmark", async () => {
		// Safari again, on a page whose `<main tabindex="-1">` holds focus: the
		// click opens the panel without moving focus, so nothing restores it.
		const main = document.createElement("main");
		main.tabIndex = -1;
		document.body.prepend(main);
		main.focus();
		const { trigger, popover } = mount("filter");
		popover.showPopover();

		popover.hidePopover();
		await new Promise((resolve) => setTimeout(resolve));

		expect(document.activeElement).toBe(trigger);
	});

	test("clicking outside dismisses the panel", async () => {
		const { trigger, popover } = mount("filter");
		await userEvent.click(trigger);

		await userEvent.click(document.body, { position: { x: 5, y: 5 } });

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

	test("focus stays put when an unrelated popover replaces the panel", async () => {
		const { trigger, popover } = mount("filter");
		const menu = document.createElement("div");
		menu.setAttribute("popover", "auto");
		document.body.append(menu);
		popover.showPopover();

		menu.showPopover();
		await new Promise((resolve) => setTimeout(resolve));

		expect(isOpen(popover)).toBe(false);
		expect(document.activeElement).not.toBe(trigger);
	});

	test("focus the user moved elsewhere is left alone", async () => {
		const { trigger, popover } = mount("filter");
		const elsewhere = document.createElement("button");
		elsewhere.textContent = "Elsewhere";
		document.body.prepend(elsewhere);
		await userEvent.click(trigger);

		elsewhere.focus();
		popover.hidePopover();
		await new Promise((resolve) => setTimeout(resolve));

		expect(document.activeElement).toBe(elsewhere);
	});
});
