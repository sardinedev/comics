import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");

const shell = read("./UtilityPopover.astro");
const panels = {
	filter: read("./FilterControls.astro"),
	sort: read("./SortControls.astro"),
};

/** Body of the first CSS block that starts with `prelude {`. */
function cssBlock(source: string, prelude: string): string {
	const start = source.indexOf(`${prelude} {`);
	expect(start, `${prelude} block`).toBeGreaterThan(-1);
	let depth = 0;
	for (let i = source.indexOf("{", start); i < source.length; i++) {
		if (source[i] === "{") depth++;
		if (source[i] === "}" && --depth === 0) return source.slice(start, i);
	}
	throw new Error(`Unclosed ${prelude} block`);
}

describe("UtilityPopover shell", () => {
	test("is an auto popover, so Escape and outside clicks dismiss it and only one is open", () => {
		expect(shell).toMatch(/popover="auto"/);
		expect(shell).not.toMatch(/popover="manual"/);
	});

	test("is a focusable dialog named by its visible title", () => {
		expect(shell).toMatch(/role="dialog"/);
		expect(shell).toMatch(/tabindex="-1"/);
		expect(shell).toMatch(/aria-labelledby=\{titleId\}/);
		expect(shell).toMatch(/id=\{titleId\}[\s\S]*?\{title\}/);
	});

	test("has a labelled close button that hides it", () => {
		const close = shell.match(/<button[\s\S]*?>/)?.[0] ?? "";
		expect(close).toMatch(/popovertarget=\{id\}/);
		expect(close).toMatch(/popovertargetaction="hide"/);
		expect(close).toMatch(/aria-label=/);
	});

	test("falls back to a bounded, scrollable bottom sheet without anchor positioning", () => {
		const fallback = cssBlock(shell, ".utility-popover");
		expect(fallback).toMatch(/max-height:/);
		expect(fallback).toMatch(/overflow-y: auto;/);
		expect(fallback).not.toMatch(/position-anchor|position-area/);
	});

	test("anchors below the toolbar only where supported, capped to the space left", () => {
		const anchored = cssBlock(shell, "@supports (position-area: block-end)");
		expect(anchored).toMatch(/position-anchor: --util-anchor;/);
		expect(anchored).toMatch(/position-area: block-end;/);
		expect(anchored).toMatch(/max-height: calc\(100% - [^)]+\);/);
	});
});

describe.each(Object.entries(panels))("%s controls", (name, source) => {
	test("open the shared shell from a focus-visible trigger", () => {
		const id = source.match(
			/<UtilityPopover id="([\w-]+)" title="[^"]+">/,
		)?.[1];
		expect(id).toBe(`${name}-popover`);
		const trigger = source.match(/<button[\s\S]*?>/)?.[0] ?? "";
		expect(trigger).toContain(`popovertarget="${id}"`);
		expect(trigger).toMatch(/focus-visible:outline-amber-500/);
		expect(source).not.toMatch(/\spopover="/);
	});

	test("give every option a 48px target and mark the current one", () => {
		expect(source).toMatch(/\bmin-h-12\b/);
		expect(source).toMatch(/aria-current=\{[^}]+\? "true" : undefined\}/);
	});
});

test("filter option lists are labelled by their visible headings", () => {
	// The Astro expression used for both the heading id and the list label.
	const labelId = ["{`filter-$", "{param}-label`}"].join("");
	expect(panels.filter).toContain(`id=${labelId}`);
	expect(panels.filter).toContain(`aria-labelledby=${labelId}`);
});
