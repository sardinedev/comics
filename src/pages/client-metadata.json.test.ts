import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The endpoint and the OAuth client must describe the same production client:
// the PDS verifies private_key_jwt assertions against the published metadata.
// No real OAuth client, key import, or Elasticsearch store is used.
const NodeOAuthClientMock = vi.fn();
const fromImportableMock = vi.fn(async (jwk: unknown) => ({ imported: jwk }));

vi.mock("@atproto/oauth-client-node", () => ({
	NodeOAuthClient: NodeOAuthClientMock,
}));
vi.mock("@atproto/jwk-jose", () => ({
	JoseKey: { fromImportable: fromImportableMock },
}));
vi.mock("@lib/auth/store", () => ({ ElasticKeyedStore: vi.fn() }));

const ORIGIN = "https://comics.example.test";
const PRIVATE_FIELDS = ["d", "p", "q", "dp", "dq", "qi", "k"] as const;
// Synthetic key with every private JWK member set, each value tagged "private-".
const PRIVATE_JWK = {
	kty: "EC",
	crv: "P-256",
	x: "synthetic-x",
	y: "synthetic-y",
	...Object.fromEntries(PRIVATE_FIELDS.map((f) => [f, `private-${f}`])),
};

async function load() {
	vi.resetModules();
	const [{ getOAuthClient }, { GET }] = await Promise.all([
		import("@lib/auth/client"),
		import("./client-metadata.json"),
	]);
	const fetchMetadata = async () =>
		GET({} as Parameters<typeof GET>[0]) as Promise<Response>;
	return { getOAuthClient, fetchMetadata };
}

function clientOptions() {
	expect(NodeOAuthClientMock).toHaveBeenCalledOnce();
	return NodeOAuthClientMock.mock.calls[0][0];
}

function loggedText(): string {
	return vi
		.mocked(console.error)
		.mock.calls.flat()
		.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
		.join("\n");
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("production client metadata", () => {
	beforeEach(() => {
		vi.stubEnv("PUBLIC_URL", ORIGIN);
		vi.stubEnv("ATPROTO_PRIVATE_KEY_JWK", JSON.stringify(PRIVATE_JWK));
	});

	it("publishes exactly the metadata the OAuth client is configured with", async () => {
		const { getOAuthClient, fetchMetadata } = await load();

		const response = await fetchMetadata();
		await getOAuthClient();
		const { clientMetadata } = clientOptions();
		const published = await response.json();

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("application/json");
		expect(published).toEqual(clientMetadata);
		expect(published.client_id).toBe(`${ORIGIN}/client-metadata.json`);
		expect(published.client_uri).toBe(ORIGIN);
		expect(published.redirect_uris).toEqual([`${ORIGIN}/oauth/callback`]);
		expect(published.scope).toBe("atproto");
		expect(published.jwks).toEqual({
			keys: [
				{
					kty: "EC",
					crv: "P-256",
					x: "synthetic-x",
					y: "synthetic-y",
					kid: "key-1",
				},
			],
		});
	});

	it("never publishes or logs private JWK members", async () => {
		const { getOAuthClient, fetchMetadata } = await load();

		const body = await (await fetchMetadata()).text();
		await getOAuthClient();
		const [publishedKey] = JSON.parse(body).jwks.keys;
		const [clientKey] = clientOptions().clientMetadata.jwks.keys;

		for (const field of PRIVATE_FIELDS) {
			expect(publishedKey).not.toHaveProperty(field);
			expect(clientKey).not.toHaveProperty(field);
		}
		expect(body).not.toContain("private-");
		expect(loggedText()).not.toContain("private-");
	});

	it("signs with the private half of the published key", async () => {
		const { getOAuthClient } = await load();

		await getOAuthClient();

		const privateJwk = { ...PRIVATE_JWK, kid: "key-1" };
		expect(fromImportableMock).toHaveBeenCalledWith(privateJwk);
		expect(clientOptions().keyset).toEqual([{ imported: privateJwk }]);
	});
});

describe("invalid configuration", () => {
	it.each([
		{
			name: "missing PUBLIC_URL",
			env: {
				PUBLIC_URL: "",
				ATPROTO_PRIVATE_KEY_JWK: JSON.stringify(PRIVATE_JWK),
			},
			error: "PUBLIC_URL env var is required for auth",
		},
		{
			name: "non-loopback http PUBLIC_URL",
			env: {
				PUBLIC_URL: "http://comics.example.test",
				ATPROTO_PRIVATE_KEY_JWK: JSON.stringify(PRIVATE_JWK),
			},
			error: "is not a valid ATProto client origin",
		},
		{
			name: "missing private key",
			env: { PUBLIC_URL: ORIGIN, ATPROTO_PRIVATE_KEY_JWK: "" },
			error: "ATPROTO_PRIVATE_KEY_JWK not configured",
		},
		{
			name: "malformed private key",
			env: { PUBLIC_URL: ORIGIN, ATPROTO_PRIVATE_KEY_JWK: '{"d":"private-d"' },
			error: "ATPROTO_PRIVATE_KEY_JWK is not valid JSON",
		},
		{
			name: "non-object private key",
			env: { PUBLIC_URL: ORIGIN, ATPROTO_PRIVATE_KEY_JWK: '["private-d"]' },
			error: "ATPROTO_PRIVATE_KEY_JWK must be a JSON object",
		},
	])(
		"$name: both fail with the same error and leak nothing",
		async (scenario) => {
			for (const [key, value] of Object.entries(scenario.env)) {
				vi.stubEnv(key, value);
			}
			const { getOAuthClient, fetchMetadata } = await load();

			const response = await fetchMetadata();
			await expect(getOAuthClient()).rejects.toThrow(scenario.error);

			expect(response.status).toBe(500);
			const body = await response.text();
			expect(JSON.parse(body)).toEqual({
				error: "OAuth client metadata is not configured",
			});
			expect(loggedText()).toContain(scenario.error);
			expect(body).not.toContain("private-");
			expect(loggedText()).not.toContain("private-");
			expect(NodeOAuthClientMock).not.toHaveBeenCalled();
		},
	);
});

describe("local development", () => {
	beforeEach(() => {
		vi.stubEnv("PUBLIC_URL", "http://localhost:4333");
		vi.stubEnv("ATPROTO_PRIVATE_KEY_JWK", JSON.stringify(PRIVATE_JWK));
	});

	it("uses the loopback public client and ignores the signing key", async () => {
		const { getOAuthClient } = await load();

		await getOAuthClient();
		const { clientMetadata, keyset } = clientOptions();

		expect(clientMetadata).toEqual({
			client_id: `http://localhost?redirect_uri=${encodeURIComponent("http://127.0.0.1/oauth/callback")}&scope=atproto`,
			redirect_uris: ["http://127.0.0.1:4333/oauth/callback"],
			response_types: ["code"],
			grant_types: ["authorization_code", "refresh_token"],
			scope: "atproto",
			dpop_bound_access_tokens: true,
			application_type: "native",
			token_endpoint_auth_method: "none",
		});
		expect(keyset).toBeUndefined();
		expect(fromImportableMock).not.toHaveBeenCalled();
	});

	it("does not publish production metadata for a loopback origin", async () => {
		const { fetchMetadata } = await load();

		const response = await fetchMetadata();

		expect(response.status).toBe(500);
		expect(await response.text()).not.toContain("private-");
		expect(loggedText()).toContain("requires an https:// PUBLIC_URL");
	});
});
