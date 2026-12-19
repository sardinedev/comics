import type { Jwk } from "@atproto/jwk-jose";
import {
	PRIVATE_JWK_FIELDS,
	PUBLIC_JWK_MEMBERS,
	syntheticPrivateJwk,
} from "@util/mocks/atprotoPrivateJwk.mock";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildProductionClientMetadata,
	loadProductionOAuthConfig,
	OAuthConfigError,
	parsePrivateJwk,
	resolveClientOrigin,
	toPublicJwk,
} from "./metadata";

const PRIVATE_JWK = {
	...syntheticPrivateJwk,
	kid: "synthetic-kid",
} as unknown as Jwk;

describe("resolveClientOrigin", () => {
	it("requires PUBLIC_URL", () => {
		expect(() => resolveClientOrigin(undefined)).toThrow(OAuthConfigError);
		expect(() => resolveClientOrigin("")).toThrow(
			"PUBLIC_URL env var is required for auth",
		);
	});

	it("treats https:// as production and keeps PUBLIC_URL verbatim", () => {
		expect(resolveClientOrigin("https://comics.example.test")).toEqual({
			mode: "production",
			publicUrl: "https://comics.example.test",
		});
	});

	it.each([
		"http://localhost:4321",
		"http://127.0.0.1:4321",
		"http://[::1]:4321",
	])("treats loopback %s as local dev", (url) => {
		expect(resolveClientOrigin(url)).toEqual({
			mode: "local",
			origin: new URL(url).origin,
		});
	});

	it.each([
		"http://comics.example.test",
		"http://192.168.50.26:4321",
		"ftp://localhost",
	])("rejects non-https, non-loopback %s", (url) => {
		expect(() => resolveClientOrigin(url)).toThrow(
			`PUBLIC_URL "${url}" is not a valid ATProto client origin`,
		);
	});

	it("rejects a malformed URL as a config error", () => {
		expect(() => resolveClientOrigin("comics.example.test")).toThrow(
			new OAuthConfigError(
				'PUBLIC_URL "comics.example.test" is not a valid URL',
			),
		);
	});
});

describe("parsePrivateJwk", () => {
	it("requires a value and logs setup help, not a key", () => {
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		expect(() => parsePrivateJwk(undefined)).toThrow(
			"ATPROTO_PRIVATE_KEY_JWK not configured",
		);
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining("ATPROTO_PRIVATE_KEY_JWK is not set"),
		);
		consoleSpy.mockRestore();
	});

	it("rejects invalid JSON without echoing the value", () => {
		expect(() => parsePrivateJwk('{"d":"secret-scalar"')).toThrow(
			new OAuthConfigError("ATPROTO_PRIVATE_KEY_JWK is not valid JSON"),
		);
	});

	it.each(["null", "[]", '"key"', "42"])(
		"rejects non-object JSON %s",
		(raw) => {
			expect(() => parsePrivateJwk(raw)).toThrow(
				"ATPROTO_PRIVATE_KEY_JWK must be a JSON object",
			);
		},
	);

	it("defaults kid to key-1 and keeps an explicit kid", () => {
		expect(parsePrivateJwk('{"kty":"EC","d":"x"}').kid).toBe("key-1");
		expect(parsePrivateJwk('{"kty":"EC","kid":""}').kid).toBe("key-1");
		expect(parsePrivateJwk('{"kty":"EC","kid":"mine"}').kid).toBe("mine");
		expect(parsePrivateJwk('{"kty":"EC","kid":42}').kid).toBe("key-1");
	});
});

describe("toPublicJwk", () => {
	it("removes every private JWK member and keeps the public ones", () => {
		const publicJwk = toPublicJwk(PRIVATE_JWK);

		for (const field of PRIVATE_JWK_FIELDS) {
			expect(publicJwk).not.toHaveProperty(field);
		}
		expect(publicJwk).toEqual({ ...PUBLIC_JWK_MEMBERS, kid: "synthetic-kid" });
		expect(JSON.stringify(publicJwk)).not.toContain("private-");
	});

	it("drops unknown members rather than publishing them", () => {
		const publicJwk = toPublicJwk({
			...PRIVATE_JWK,
			note: "private-note",
		} as unknown as Jwk);
		expect(publicJwk).not.toHaveProperty("note");
	});

	it("does not mutate the private JWK", () => {
		const privateJwk = { ...PRIVATE_JWK };
		toPublicJwk(privateJwk);
		expect(privateJwk).toEqual(PRIVATE_JWK);
	});
});

describe("buildProductionClientMetadata", () => {
	it("derives identifiers and redirect URIs from PUBLIC_URL", () => {
		const publicJwk = toPublicJwk(PRIVATE_JWK);
		expect(
			buildProductionClientMetadata("https://comics.example.test", publicJwk),
		).toEqual({
			client_id: "https://comics.example.test/client-metadata.json",
			client_name: "Sardines Reading Comics",
			client_uri: "https://comics.example.test",
			redirect_uris: ["https://comics.example.test/oauth/callback"],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			scope: "atproto",
			dpop_bound_access_tokens: true,
			application_type: "web",
			token_endpoint_auth_method: "private_key_jwt",
			token_endpoint_auth_signing_alg: "ES256",
			jwks: { keys: [publicJwk] },
		});
	});
});

describe("loadProductionOAuthConfig", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("pairs the published metadata with the private signing key", () => {
		vi.stubEnv("PUBLIC_URL", "https://comics.example.test");
		vi.stubEnv("ATPROTO_PRIVATE_KEY_JWK", JSON.stringify(PRIVATE_JWK));

		const { clientMetadata, privateJwk } = loadProductionOAuthConfig();

		expect(privateJwk).toEqual(PRIVATE_JWK);
		expect(clientMetadata).toEqual(
			buildProductionClientMetadata(
				"https://comics.example.test",
				toPublicJwk(PRIVATE_JWK),
			),
		);
	});

	it("refuses to build production metadata for a local origin", () => {
		vi.stubEnv("ATPROTO_PRIVATE_KEY_JWK", JSON.stringify(PRIVATE_JWK));

		expect(() =>
			loadProductionOAuthConfig({
				mode: "local",
				origin: "http://localhost:4321",
			}),
		).toThrow(
			"Production OAuth client metadata requires an https:// PUBLIC_URL",
		);
	});
});
