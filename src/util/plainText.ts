/** Named entities are case-sensitive, so lookups use the exact name. */
const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	laquo: "«",
	raquo: "»",
	bull: "•",
	middot: "·",
	copy: "©",
	reg: "®",
	trade: "™",
	eacute: "é",
	Eacute: "É",
	// Uppercase aliases HTML also accepts for the basics.
	AMP: "&",
	LT: "<",
	GT: ">",
	QUOT: '"',
};

/**
 * Turns third-party HTML (e.g. a Comic Vine description) into plain paragraphs,
 * so it can be rendered as escaped text instead of trusted markup.
 */
export function htmlToParagraphs(html: string | null | undefined): string[] {
	if (!html) return [];
	return (
		html
			// Source line breaks are whitespace; only markup starts a paragraph.
			.replace(/[\r\n]+/g, " ")
			.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
			.replace(
				/<\/(p|div|h[1-6]|li|ul|ol|tr|blockquote|figcaption|table)>|<br\s*\/?>/gi,
				"\n",
			)
			// Inline markup vanishes; any other tag (e.g. a cell) keeps words apart.
			.replace(/<\/?(a|b|i|u|em|strong|span|small|sub|sup|abbr)\b[^>]*>/gi, "")
			.replace(/<[^>]*>/g, " ")
			.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
				if (name[0] === "#") {
					const code =
						name[1].toLowerCase() === "x"
							? Number.parseInt(name.slice(2), 16)
							: Number.parseInt(name.slice(1), 10);
					return Number.isFinite(code) && code <= 0x10ffff
						? String.fromCodePoint(code)
						: entity;
				}
				return ENTITIES[name] ?? entity;
			})
			.split("\n")
			.map((line) => line.replace(/\s+/g, " ").trim())
			.filter(Boolean)
	);
}
