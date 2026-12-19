import {
	PRIVATE_JWK_FIELDS,
	PUBLIC_JWK_MEMBERS,
	syntheticPrivateJwk,
} from "@util/mocks/atprotoPrivateJwk.mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The endpoint and the OAuth client must describe the same production client:
// the PDS verifies private_key_jwt assertions against the published metadata.
// Parsing and projection rules are unit-tested in src/lib/auth/metadata.test.ts;
// this file covers only the endpoint and its agreement with getOAuthClient().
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
const CONFIG_ERROR_BODY = { error: "OAuth client metadata is not configured" };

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
	vi.stubEnv("PUBLIC_URL", ORIGIN);
	vi.stubEnv("ATPROTO_PRIVATE_KEY_JWK", JSON.stringify(syntheticPrivateJwk));
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("production", () => {
	it("publishes exactly the metadata the OAuth client is configured with", async () => {
		const { getOAuthClient, fetchMetadata } = await load();

		const response = await fetchMetadata();
		await getOAuthClient();
		const { clientMetadata, keyset } = clientOptions();
		const published = await response.json();

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("application/json");
		// Identifiers, redirect URIs, scope and public keys all come from one object.
		expect(published).toEqual(clientMetadata);
		expect(published).toMatchObject({
			client_id: `${ORIGIN}/client-metadata.json`,
			redirect_uris: [`${ORIGIN}/oauth/callback`],
			scope: "atproto",
			jwks: { keys: [{ ...PUBLIC_JWK_MEMBERS, kid: "key-1" }] },
		});
		// ...and the client signs with the private half of the published key.
		expect(keyset).toEqual([
			{ imported: { ...syntheticPrivateJwk, kid: "key-1" } },
		]);
	});

	it("never publishes or logs private JWK members", async () => {
		const { getOAuthClient, fetchMetadata } = await load();

		const body = await (await fetchMetadata()).text();
		await getOAuthClient();
		const [publishedKey] = JSON.parse(body).jwks.keys;

		for (const field of PRIVATE_JWK_FIELDS) {
			expect(publishedKey).not.toHaveProperty(field);
		}
		expect(body).not.toContain("private-");
		expect(loggedText()).not.toContain("private-");
	});
});

describe("invalid configuration", () => {
	it.each([
		{
			name: "non-loopback http PUBLIC_URL",
			env: { PUBLIC_URL: "http://comics.example.test" },
			error: "is not a valid ATProto client origin",
		},
		{
			name: "missing private key",
			env: { ATPROTO_PRIVATE_KEY_JWK: "" },
			error: "ATPROTO_PRIVATE_KEY_JWK not configured",
		},
		{
			name: "malformed private key",
			env: { ATPROTO_PRIVATE_KEY_JWK: '{"d":"private-d"' },
			error: "ATPROTO_PRIVATE_KEY_JWK is not valid JSON",
		},
	])(
		"$name: endpoint and client fail alike, leaking nothing",
		async (scenario) => {
			for (const [key, value] of Object.entries(scenario.env)) {
				vi.stubEnv(key, value);
			}
			const { getOAuthClient, fetchMetadata } = await load();

			const response = await fetchMetadata();
			await expect(getOAuthClient()).rejects.toThrow(scenario.error);

			expect(response.status).toBe(500);
			const body = await response.text();
			expect(JSON.parse(body)).toEqual(CONFIG_ERROR_BODY);
			expect(loggedText()).toContain(scenario.error);
			expect(body).not.toContain("private-");
			expect(loggedText()).not.toContain("private-");
		},
	);
});

describe("local development", () => {
	it("does not publish production metadata for a loopback origin", async () => {
		vi.stubEnv("PUBLIC_URL", "http://localhost:4333");
		const { fetchMetadata } = await load();

		const response = await fetchMetadata();

		expect(response.status).toBe(500);
		expect(await response.json()).toEqual(CONFIG_ERROR_BODY);
		expect(loggedText()).toContain("requires an https:// PUBLIC_URL");
	});
});
