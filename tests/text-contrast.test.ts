import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, test } from "vitest";

const root = new URL("..", import.meta.url).pathname;
const design = readFileSync(join(root, "DESIGN.md"), "utf8");

function token(name: string): string {
	const match = design.match(new RegExp(`^${name}: "(#[0-9A-F]{6})"$`, "m"));
	if (!match) throw new Error(`DESIGN.md is missing color token ${name}`);
	return match[1];
}

function luminance(hex: string): number {
	const [r, g, b] = [1, 3, 5].map((i) => {
		const channel = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
		return channel <= 0.04045
			? channel / 12.92
			: ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
	const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (light + 0.05) / (dark + 0.05);
}

const surfaces = ["background", "background-deep", "surface", "surface-raised"];

describe("DESIGN.md text roles", () => {
	test.each(["text-primary", "text-secondary", "text-control", "text-muted"])(
		"%s meets 4.5:1 on every dark surface",
		(role) => {
			for (const surface of surfaces) {
				expect(
					contrast(token(role), token(surface)),
					`${role} on ${surface}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		},
	);

	test("text-subtle meets the 3:1 large-text minimum on every dark surface", () => {
		for (const surface of surfaces) {
			expect(
				contrast(token("text-subtle"), token(surface)),
				`text-subtle on ${surface}`,
			).toBeGreaterThanOrEqual(3);
		}
	});

	test.each(["body-copy", "metadata", "metadata-subtle", "cover-meta"])(
		"%s component text meets 4.5:1 on the page background",
		(component) => {
			const color = design.match(
				new RegExp(
					`^${component}:\\ntextColor: "\\{colors\\.([\\w-]+)\\}"`,
					"m",
				),
			)?.[1];
			expect(color, `${component} textColor`).toBeDefined();
			expect(
				contrast(token(color as string), token("background")),
			).toBeGreaterThanOrEqual(4.5);
		},
	);
});

const sourceFiles = readdirSync(join(root, "src"), { recursive: true })
	.map(String)
	.filter((file) => /\.(astro|tsx)$/.test(file) && !file.includes(".test."))
	.map((file) => join(root, "src", file));

/** Opening tag that contains `index`, skipping `=>` inside JSX expressions. */
function openingTag(source: string, index: number): string {
	const start = source.lastIndexOf("<", index);
	let end = index;
	do {
		end = source.indexOf(">", end + 1);
	} while (end !== -1 && source[end - 1] === "=");
	return source.slice(start, end + 1);
}

// Tailwind slate shades as documented in DESIGN.md. The darkest shades are
// only used as text on amber, so they are not checked here.
const SLATE: Record<string, string> = {
	"300": "#CBD5E1",
	"400": "#94A3B8",
	"500": "#64748B",
	"600": "#475569",
	"700": "#334155",
};
// Captures any variant prefix (`md:`, `placeholder:`, `group-disabled:`…) so
// only inactive or transient states are exempt, not breakpoints.
const SLATE_TEXT =
	/(?<![\w:-])((?:[\w-]+:)*)(?:text|placeholder)-slate-(300|400|500|600|700)\b/g;
const EXEMPT_VARIANT = /(?:^|[:-])(?:disabled|hover|focus|active):/;
const LARGE_TEXT = /(?<![\w:-])text-(?:2xl|[3-9]xl)\b/;
// Lightest dark surface text sits on, so the check is the worst case.
const worstSurface = token("surface-raised");

describe("rendered text colors", () => {
	test("slate text meets the WCAG minimum on every dark surface unless hidden", () => {
		const violations: string[] = [];
		for (const file of sourceFiles) {
			const source = readFileSync(file, "utf8");
			for (const match of source.matchAll(SLATE_TEXT)) {
				if (EXEMPT_VARIANT.test(match[1])) continue;
				const tag = openingTag(source, match.index);
				if (/aria-hidden="true"/.test(tag)) continue;
				const minimum = LARGE_TEXT.test(tag) ? 3 : 4.5;
				if (contrast(SLATE[match[2]], worstSurface) >= minimum) continue;
				const line = source.slice(0, match.index).split("\n").length;
				violations.push(`${relative(root, file)}:${line} ${match[0]}`);
			}
		}
		expect(violations).toEqual([]);
	});
});
