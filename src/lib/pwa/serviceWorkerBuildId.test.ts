import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	BUILD_ID_PLACEHOLDER,
	computeBuildId,
	stampBuildId,
} from "./serviceWorkerBuildId";

const worker = readFileSync(
	new URL("../../../public/sw.js", import.meta.url),
	"utf8",
);

describe("computeBuildId", () => {
	const files = [
		{ path: "_astro/client.B0gBlXvx.js", content: "client" },
		{ path: "pwa/icon-192.png", content: "icon" },
		{ path: "sw.js", content: worker },
	];

	it("is stable for the same output, whatever the listing order", () => {
		expect(computeBuildId(files)).toBe(computeBuildId([...files].reverse()));
	});

	it("changes when any cacheable file changes, including unhashed ones", () => {
		const id = computeBuildId(files);
		expect(
			computeBuildId([...files, { path: "_astro/new.Abc123.js", content: "" }]),
		).not.toBe(id);
		const newIcon = files.map((file) =>
			file.path === "pwa/icon-192.png" ? { ...file, content: "new" } : file,
		);
		expect(computeBuildId(newIcon)).not.toBe(id);
	});
});

describe("stampBuildId", () => {
	it("gives the shipped worker build-specific cache names", () => {
		expect(worker).toContain(BUILD_ID_PLACEHOLDER);
		const stamped = stampBuildId(worker, "abc123");
		expect(stamped).toContain('const BUILD_ID = "abc123";');
		expect(stamped).not.toContain(BUILD_ID_PLACEHOLDER);
	});

	it("fails the build instead of shipping a fixed cache generation", () => {
		expect(() => stampBuildId("const BUILD_ID = 'v1';", "abc123")).toThrow(
			"missing",
		);
		expect(() => stampBuildId(worker, 'x"; evil()')).toThrow("Invalid");
	});
});
