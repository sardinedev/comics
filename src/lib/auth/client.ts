import { JoseKey } from "@atproto/jwk-jose";
import { NodeOAuthClient } from "@atproto/oauth-client-node";
import { env } from "@lib/env";
import {
	loadProductionOAuthConfig,
	OAUTH_CALLBACK_PATH,
	OAUTH_SCOPE,
	resolveClientOrigin,
} from "./metadata";
import { ElasticKeyedStore } from "./store";

// Module-level singleton — initialised once per server process.
let _client: NodeOAuthClient | null = null;

/**
 * ATProto OAuth client singleton.
 *
 * The client is configured differently for local dev and production because
 * the ATProto spec has a special `http://localhost` client_id exception that
 * allows development without serving a public client-metadata.json endpoint.
 *
 * Dev  (PUBLIC_URL starts with http://)
 *   — Public client, no signing key, token_endpoint_auth_method: "none"
 *   — client_id is `http://localhost?redirect_uri=...` (virtual metadata, spec §localhost)
 *   — redirect_uri uses 127.0.0.1 (spec forbids the "localhost" hostname in redirect URIs)
 *
 * Prod (PUBLIC_URL starts with https://)
 *   — Confidential client, ES256 signing key, token_endpoint_auth_method: "private_key_jwt"
 *   — client_id points to the live /client-metadata.json endpoint
 *   — Requires ATPROTO_PRIVATE_KEY_JWK env var (see docs/AUTH.md for generation)
 *   — Metadata comes from ./metadata, shared with the /client-metadata.json route
 *
 * See docs/AUTH.md for the full flow and environment variable reference.
 */
export async function getOAuthClient(): Promise<NodeOAuthClient> {
	if (_client) return _client;

	const clientOrigin = resolveClientOrigin(env("PUBLIC_URL"));

	if (clientOrigin.mode === "local") {
		const { origin } = clientOrigin;
		// Public client for localhost dev — no signing key required.
		// The Authorization Server generates virtual metadata for http://localhost client_ids.
		// Port numbers are ignored when matching redirect URIs; only the path must match.
		// See: https://atproto.com/specs/oauth#localhost-client-development
		_client = new NodeOAuthClient({
			clientMetadata: {
				client_id: `http://localhost?redirect_uri=${encodeURIComponent(`http://127.0.0.1${OAUTH_CALLBACK_PATH}`)}&scope=${OAUTH_SCOPE}`,
				// Use 127.0.0.1 (not localhost) — required by RFC 8252 for loopback redirect URIs.
				// The port from PUBLIC_URL is included here so Bluesky redirects back to the right port.
				redirect_uris: [
					`${origin.replace("localhost", "127.0.0.1")}${OAUTH_CALLBACK_PATH}`,
				],
				response_types: ["code"],
				grant_types: ["authorization_code", "refresh_token"],
				scope: OAUTH_SCOPE,
				dpop_bound_access_tokens: true,
				application_type: "native",
				token_endpoint_auth_method: "none",
			},
			stateStore: new ElasticKeyedStore("state"),
			sessionStore: new ElasticKeyedStore("session"),
		});

		return _client;
	}

	// Production: confidential client authenticated via private_key_jwt.
	// The PDS fetches /client-metadata.json — built from the same
	// loadProductionOAuthConfig() — to verify the public key before issuing tokens.
	const { clientMetadata, privateJwk } =
		loadProductionOAuthConfig(clientOrigin);
	const privateKey = await JoseKey.fromImportable(privateJwk);

	_client = new NodeOAuthClient({
		clientMetadata,
		keyset: [privateKey],
		stateStore: new ElasticKeyedStore("state"),
		sessionStore: new ElasticKeyedStore("session"),
	});

	return _client;
}
