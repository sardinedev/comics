import { describe, expect, test } from "vitest";
import { htmlToParagraphs } from "./plainText";

describe("htmlToParagraphs", () => {
	test("keeps paragraph breaks and drops markup", () => {
		expect(
			htmlToParagraphs(
				'<p>Alana &amp; Marko <a href="/x">run</a>.</p><h4>Notes</h4><p>Line<br/>two</p>',
			),
		).toEqual(["Alana & Marko run.", "Notes", "Line", "two"]);
	});

	test("never returns markup, so it can be rendered as text", () => {
		expect(
			htmlToParagraphs(
				'<img src=x onerror="alert(1)"><script>x</script><style>.x{}</style>Hi',
			),
		).toEqual(["Hi"]);
	});

	test("keeps table cells and rows apart", () => {
		expect(
			htmlToParagraphs(
				"<table><tr><td>Issue</td><td>Title</td></tr><tr><td>#1</td><td>Chapter <em>One</em></td></tr></table>",
			),
		).toEqual(["Issue Title", "#1 Chapter One"]);
	});

	test("decodes numeric entities and leaves unknown ones", () => {
		expect(htmlToParagraphs("&#8220;Saga&#x201D; &bogus;")).toEqual([
			"“Saga” &bogus;",
		]);
	});

	test("returns nothing for a missing description", () => {
		expect(htmlToParagraphs(null)).toEqual([]);
		expect(htmlToParagraphs("<p> </p>")).toEqual([]);
	});

	test("treats source line wrapping as a space, not a paragraph", () => {
		expect(
			htmlToParagraphs("<p>Alana and\r\nMarko\nrun.</p><p>Next</p>"),
		).toEqual(["Alana and Marko run.", "Next"]);
	});

	test("decodes common punctuation entities", () => {
		expect(
			htmlToParagraphs(
				"Marko&rsquo;s war &mdash; part one&hellip; &ldquo;Saga&rdquo;",
			),
		).toEqual(["Marko’s war — part one… “Saga”"]);
	});

	test("keeps entity names case-sensitive", () => {
		expect(htmlToParagraphs("&Eacute;lan &eacute;lan &AMP; &Rsquo;")).toEqual([
			"Élan élan & &Rsquo;",
		]);
	});
});
