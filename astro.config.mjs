import node from "@astrojs/node";
import preact from "@astrojs/preact";
import { serviceWorkerBuildId } from "@lib/pwa/serviceWorkerBuildId";
import { requiredFonts } from "@lib/requiredFonts";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, fontProviders } from "astro/config";

// Fail the build instead of shipping fallback fonts when Google Fonts is unreachable.
const fonts = requiredFonts();

// https://astro.build/config
export default defineConfig({
	site: "https://comics.marabyte.com",
	fonts: [
		{
			provider: fonts.track(fontProviders.google()),
			name: "Newsreader",
			cssVariable: "--font-newsreader",
			// 800 = display/headline-lg (font-extrabold), 700 = headline-md and default headings.
			weights: [700, 800],
			styles: ["normal"],
		},
		{
			provider: fonts.track(fontProviders.google()),
			name: "Inter",
			cssVariable: "--font-inter",
			// 900 = badges; 600 is never requested (use font-bold) to avoid mismatched faces.
			weights: [400, 700, 900],
			styles: ["normal"],
		},
	],

	output: "server",
	integrations: [preact(), fonts.integration, serviceWorkerBuildId()],

	adapter: node({
		mode: "standalone",
	}),

	build: {
		inlineStylesheets: "always",
	},

	image: {
		remotePatterns: [
			{
				protocol: "https",
				hostname: "comicvine.gamespot.com",
			},
			{
				// Allow optimizing our own on-demand cover route (/covers/*)
				// regardless of hostname (dev/prod) so we can request resized bytes.
				pathname: "/covers/**",
			},
		],
	},

	// checkOrigin is disabled because the app runs behind a reverse proxy that
	// rewrites the Host header, causing Astro's CSRF check to always fail.
	// This is safe: the only POST endpoint (/api/auth/authorize) performs no
	// mutations — it just kicks off the ATProto OAuth redirect flow, which
	// carries its own CSRF protection via the OAuth state parameter.
	security: {
		checkOrigin: false,
		// Since Astro 7.5 the Node adapter only trusts Host/X-Forwarded-Host
		// values listed here; anything else makes Astro.url fall back to
		// http://localhost:<port>, which leaks into absolute cover URLs.
		allowedDomains: [{ hostname: "comics.marabyte.com" }],
	},

	vite: {
		plugins: [tailwindcss()],
	},
});
