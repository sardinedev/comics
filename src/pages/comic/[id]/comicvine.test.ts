import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const detailPage = readFileSync(resolve(here, "index.astro"), "utf8");
const externalPage = readFileSync(resolve(here, "comicvine.astro"), "utf8");
const readerPage = readFileSync(resolve(here, "read.astro"), "utf8");

describe("issue detail routing", () => {
	it("shows a library miss at the same URL instead of bouncing to /series", () => {
		expect(detailPage).toMatch(
			/if \(!issue\) return Astro\.rewrite\(`\/comic\/\$\{encodeURIComponent\(id\)\}\/comicvine`\)/,
		);
		expect(detailPage).not.toMatch(/if \(!issue\) return Astro\.redirect/);
	});

	it("sends an unreadable or missing issue from the reader to its detail page", () => {
		expect(readerPage).toMatch(
			/if \(issue\?\.download_status !== "Downloaded"\)\s+return Astro\.redirect\(`\/comic\/\$\{encodeURIComponent\(id\)\}`\)/,
		);
		expect(readerPage).not.toContain('Astro.redirect("/series");\nif');
	});

	it("keeps a library outage explicit before any Comic Vine fallback", () => {
		const outage = detailPage.indexOf("status: 503");
		const rewrite = detailPage.indexOf("Astro.rewrite(");
		expect(outage).toBeGreaterThan(-1);
		expect(outage).toBeLessThan(rewrite);
	});
});

describe("external issue detail", () => {
	it("answers 404 for a genuine miss and 503 for an outage", () => {
		expect(externalPage).toContain(
			'if (detail.kind === "missing") Astro.response.status = 404;',
		);
		expect(externalPage).toContain(
			'if (detail.kind === "unavailable") Astro.response.status = 503;',
		);
	});

	it("sends an issue that is in the library to the full page", () => {
		expect(externalPage).toMatch(
			/if \(detail\.kind === "library"\) \{\s+return Astro\.redirect\(`\/comic\/\$\{encodeURIComponent\(id\)\}`\)/,
		);
	});

	it("offers no read or download actions", () => {
		expect(externalPage).not.toMatch(/\/read\b/);
		expect(externalPage).not.toMatch(/\/download\b/);
		expect(externalPage).not.toMatch(/BulkDownload|ComicCache|Read Now/);
	});

	it("renders Comic Vine text as escaped paragraphs, never as HTML", () => {
		expect(externalPage).not.toContain("set:html");
		expect(externalPage).toContain("htmlToParagraphs(");
	});

	it("hotlinks the cover instead of fetching Comic Vine bytes on the server", () => {
		expect(externalPage).not.toContain("astro:assets");
		expect(externalPage).toMatch(/<img\s+src=\{cover\}/);
	});
});
