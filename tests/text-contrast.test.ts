import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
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

// Tailwind slate shades as documented in DESIGN.md.
const SLATE: Record<string, string> = {
	"300": "#CBD5E1",
	"400": "#94A3B8",
	"500": "#64748B",
	"600": "#475569",
	"700": "#334155",
	"800": "#1E293B",
	"900": "#0F172A",
	"950": "#020617",
};
// Captures any variant prefix (`md:`, `placeholder:`, `hover:`…). Only
// disabled-state variants are exempt; the darkest shades are only used as
// text on amber, so they are not scanned.
const SLATE_TEXT =
	/(?<![\w:-])((?:[\w-]+:)*)(?:text|placeholder)-slate-(300|400|500|600|700)\b/g;
const DISABLED_VARIANT = /(?:^|:)(?:group-|peer-)?disabled:/;
const OWN_BACKGROUND = /(?<![\w:-])bg-slate-(\d{3})(?![\w/-])/;
const LARGE_TEXT = /(?<![\w:-])text-(?:2xl|[3-9]xl)\b/;
// Without its own background, text may sit on any dark surface, so check the
// lightest one.
const lightestSurface = token("surface-raised");

/** The quoted class string containing `index`. */
function classString(source: string, index: number): string {
	const start =
		Math.max(...['"', "'", "`"].map((q) => source.lastIndexOf(q, index))) + 1;
	const end = source.slice(index).search(/["'`]/) + index;
	return source.slice(start, end);
}

describe("rendered text colors", () => {
	test("slate text meets the WCAG minimum on its background unless hidden or disabled", () => {
		const violations: string[] = [];
		for (const file of sourceFiles) {
			const source = readFileSync(file, "utf8");
			for (const match of source.matchAll(SLATE_TEXT)) {
				if (DISABLED_VARIANT.test(match[1])) continue;
				const tag = openingTag(source, match.index);
				if (/aria-hidden="true"/.test(tag)) continue;
				const own = classString(source, match.index).match(OWN_BACKGROUND);
				const background = own ? SLATE[own[1]] : lightestSurface;
				const minimum = LARGE_TEXT.test(tag) ? 3 : 4.5;
				if (contrast(SLATE[match[2]], background) >= minimum) continue;
				const line = source.slice(0, match.index).split("\n").length;
				violations.push(`${relative(root, file)}:${line} ${match[0]}`);
			}
		}
		expect(violations).toEqual([]);
	});
});

describe("home hero cover-art wash", () => {
	// The wash is a blurred cover at low opacity over the page background. A
	// pure-white cover is the lightest surface the hero text can land on.
	const home = readFileSync(join(root, "src/pages/index.astro"), "utf8");
	const opacity = Number(home.match(/\bopacity-(\d+) blur-2xl\b/)?.[1]) / 100;

	function washOverWhite(alpha: number): string {
		const page = token("background");
		return `#${[1, 3, 5]
			.map((i) => {
				const base = Number.parseInt(page.slice(i, i + 2), 16);
				return Math.round(alpha * 255 + (1 - alpha) * base)
					.toString(16)
					.padStart(2, "0");
			})
			.join("")}`;
	}

	test("matches the documented hero-art-wash opacity", () => {
		expect(design).toMatch(new RegExp(`^hero-art-wash: ${opacity}$`, "m"));
	});

	test("every hero text color stays readable over a white cover", () => {
		const colors: Record<string, string> = {
			white: "#FFFFFF",
			"amber-500": "#F59E0B",
			...Object.fromEntries(
				Object.entries(SLATE).map(([shade, hex]) => [`slate-${shade}`, hex]),
			),
		};
		const hero = home.slice(
			home.indexOf("data-hero-track"),
			home.indexOf("hero-nav"),
		);
		const eyebrow = readFileSync(
			join(root, "src/components/EyebrowLabel.astro"),
			"utf8",
		);
		// The hero's eyebrow label renders EyebrowLabel's markup.
		const markup = hero.includes("<EyebrowLabel") ? hero + eyebrow : hero;
		const wash = washOverWhite(opacity);
		const failures: string[] = [];
		for (const match of markup.matchAll(
			/(?<![\w:-])text-(white|amber-500|slate-\d{3})\b/g,
		)) {
			const classes = classString(markup, match.index);
			// Text on a solid fill (the amber button) doesn't sit on the wash.
			if (OWN_BACKGROUND.test(classes) || /(?<![\w:-])bg-amber-/.test(classes))
				continue;
			const minimum = LARGE_TEXT.test(classes) ? 3 : 4.5;
			const ratio = contrast(colors[match[1]], wash);
			if (ratio < minimum)
				failures.push(`${match[0]} ${ratio.toFixed(2)}:1 < ${minimum}:1`);
		}
		expect(failures).toEqual([]);
	});
});
