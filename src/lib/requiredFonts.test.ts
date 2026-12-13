import type { FontProvider } from "astro";
import { describe, expect, test } from "vitest";
import { requiredFonts } from "./requiredFonts";

type Hooks = Record<string, (options: unknown) => unknown>;

const face = { src: [{ url: "https://fonts.gstatic.com/a.woff2" }] };

function provider(available: string[]): FontProvider {
	return {
		name: "fake",
		config: { id: 1 },
		resolveFont: ({ familyName }) =>
			available.includes(familyName) ? { fonts: [face] } : undefined,
	};
}

const resolve = (p: FontProvider, familyName: string) =>
	p.resolveFont({
		familyName,
		weights: ["400"],
		styles: ["normal"],
		subsets: ["latin"],
		formats: ["woff2"],
	} as Parameters<FontProvider["resolveFont"]>[0]);

/** Runs the integration against `families` as Astro would for a build. */
function setup(
	fonts: ReturnType<typeof requiredFonts>,
	families: Array<{ name: string; provider: FontProvider }>,
) {
	const hooks = fonts.integration.hooks as Hooks;
	hooks["astro:config:setup"]({ config: { fonts: families } });
	return () => hooks["astro:build:done"]({});
}

describe("requiredFonts", () => {
	test("keeps the provider identity Astro uses to dedupe providers", () => {
		const tracked = requiredFonts().track(provider([]));
		expect(tracked.name).toBe("fake");
		expect(tracked.config).toEqual({ id: 1 });
	});

	test("passes the build when every tracked family resolved faces", async () => {
		const fonts = requiredFonts();
		const tracked = fonts.track(provider(["Inter", "Newsreader"]));
		const buildDone = setup(fonts, [
			{ name: "Inter", provider: tracked },
			{ name: "'Newsreader'", provider: tracked },
		]);
		await expect(resolve(tracked, "Inter")).resolves.toEqual({ fonts: [face] });
		await resolve(tracked, "Newsreader");
		expect(buildDone).not.toThrow();
	});

	test("fails the build naming tracked families that resolved no faces", async () => {
		const fonts = requiredFonts();
		const tracked = fonts.track(provider(["Inter"]));
		const buildDone = setup(fonts, [
			{ name: "Inter", provider: tracked },
			{ name: "Newsreader", provider: tracked },
		]);
		await resolve(tracked, "Inter");
		await resolve(tracked, "Newsreader");
		expect(buildDone).toThrow(/No font files were resolved for Newsreader\./);
	});

	test("fails the build when the provider never ran (e.g. init failed offline)", () => {
		const fonts = requiredFonts();
		const tracked = fonts.track(provider(["Inter"]));
		const buildDone = setup(fonts, [{ name: "Inter", provider: tracked }]);
		expect(buildDone).toThrow(/Inter/);
	});

	test("ignores families whose provider is not tracked", () => {
		const fonts = requiredFonts();
		const buildDone = setup(fonts, [
			{ name: "Brand", provider: provider(["Brand"]) },
		]);
		expect(buildDone).not.toThrow();
	});
});
