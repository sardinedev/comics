import type { AstroIntegration, FontProvider } from "astro";

/**
 * Makes `astro build` fail when a font family whose provider is wrapped with
 * `track()` resolves no font faces.
 *
 * Astro's Fonts API fetches remote providers (e.g. Google Fonts) at build time.
 * When the provider can't be reached, Astro only logs a warning and ships the
 * metric fallbacks, so an image could silently lose its typefaces. Wrap a
 * family's provider with `track()` and add `integration`; the build then fails
 * at `astro:build:done` listing the tracked families that never resolved.
 *
 * This checks provider resolution only. Failed font file downloads already
 * fail the build in Astro itself.
 */
export function requiredFonts() {
	const tracked = new WeakSet<object>();
	const expected = new Set<string>();
	const resolved = new Set<string>();

	const track = <TOptions extends Record<string, unknown> | undefined>(
		provider: FontProvider<TOptions>,
	): FontProvider<TOptions> => {
		const wrapped: FontProvider<TOptions> = {
			...provider,
			async resolveFont(options) {
				const result = await provider.resolveFont(options);
				if (result?.fonts.length) resolved.add(options.familyName);
				return result;
			},
		};
		tracked.add(wrapped);
		return wrapped;
	};

	const integration: AstroIntegration = {
		name: "required-fonts",
		hooks: {
			"astro:config:setup": ({ config }) => {
				for (const family of config.fonts ?? []) {
					// Astro strips quotes from family names before resolving them.
					if (tracked.has(family.provider)) {
						expected.add(family.name.trim().replace(/^["']|["']$/g, ""));
					}
				}
			},
			"astro:build:done": () => {
				const missing = [...expected].filter((name) => !resolved.has(name));
				if (missing.length > 0) {
					throw new Error(
						`No font files were resolved for ${missing.join(", ")}. ` +
							"The build downloads fonts from fonts.google.com, fonts.googleapis.com and fonts.gstatic.com; " +
							"check network access (see the [assets] warnings above).",
					);
				}
			},
		},
	};

	return { track, integration };
}
