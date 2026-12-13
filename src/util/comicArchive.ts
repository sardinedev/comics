import { unzip } from "fflate";

export const UNSUPPORTED_RAR =
	"CBR (RAR) archives are unsupported. In Mylar, convert this issue to CBZ (ZIP) or replace it with a CBZ copy. If you have a saved copy, delete it in Downloads, then download the issue again.";
export const CORRUPT_ZIP =
	"This CBZ (ZIP) archive is corrupt or unreadable. Remove any saved copy and download it again.";

/** Identify the container by signature. ZIP contents are validated on extraction. */
export function archiveType(data: Uint8Array) {
	if (data[0] === 0x50 && data[1] === 0x4b) return "zip"; // PK
	if (
		data[0] === 0x52 &&
		data[1] === 0x61 &&
		data[2] === 0x72 &&
		data[3] === 0x21
	)
		return "rar"; // Rar!
	return "unknown";
}

const IMAGE_TYPES = new Map([
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".png", "image/png"],
	[".webp", "image/webp"],
	[".gif", "image/gif"],
]);

function extension(name: string) {
	const dot = name.lastIndexOf(".");
	return dot === -1 ? "" : name.slice(dot).toLowerCase();
}

export function getMimeType(name: string) {
	return IMAGE_TYPES.get(extension(name)) ?? "image/jpeg";
}

/** Skip hidden files, AppleDouble sidecars and metadata folders at any depth. */
export function isImageFile(name: string) {
	return (
		IMAGE_TYPES.has(extension(name)) &&
		!name
			.split(/[\\/]/)
			.some(
				(part) =>
					(part.startsWith(".") && part !== ".") ||
					part.toLowerCase() === "__macosx",
			)
	);
}

const naturalOrder = new Intl.Collator("en", {
	numeric: true,
	sensitivity: "base",
});

function sortPath(path: string) {
	return path
		.split(/[\\/]/)
		.filter((part) => part && part !== ".")
		.join("/");
}

function comparePaths(left: string, right: string) {
	const order = naturalOrder.compare(sortPath(left), sortPath(right));
	// Break ties such as 02.jpg vs 2.jpg independently of ZIP insertion order.
	return order || (left < right ? -1 : left > right ? 1 : 0);
}

/** Keep async decompression and filter before inflating entries in either runtime. */
export async function readComicPages(
	data: Uint8Array,
): Promise<[name: string, bytes: Uint8Array][]> {
	if (archiveType(data) === "rar") throw new Error(UNSUPPORTED_RAR);

	return new Promise((resolve, reject) => {
		unzip(
			data,
			{ filter: ({ name }) => isImageFile(name) },
			(error, entries) => {
				if (error) {
					reject(new Error(CORRUPT_ZIP, { cause: error }));
					return;
				}
				const pages = Object.entries(entries).sort(([a], [b]) =>
					comparePaths(a, b),
				);
				if (pages.length === 0) {
					reject(new Error("No pages found in archive"));
					return;
				}
				resolve(pages);
			},
		);
	});
}
