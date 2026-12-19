import type { Jwk } from "@atproto/jwk-jose";
import type { OAuthClientMetadataInput } from "@atproto/oauth-client-node";
import { env } from "@lib/env";

export const CLIENT_METADATA_PATH = "/client-metadata.json";
export const OAUTH_CALLBACK_PATH = "/oauth/callback";
export const OAUTH_SCOPE = "atproto";

/** `kid` used when the configured JWK has none (private_key_jwt needs one). */
const DEFAULT_KEY_ID = "key-1";

/**
 * JWK members that carry private key material (RFC 7518 §6.2.2, §6.3.2, §6.4.1).
 * None of these may ever appear in published metadata.
 */
const PRIVATE_JWK_FIELDS = [
	"d",
	"p",
	"q",
	"dp",
	"dq",
	"qi",
	"oth",
	"k",
] as const;

/** Thrown for missing or malformed auth configuration. Messages never contain key material. */
export class OAuthConfigError extends Error {
	override name = "OAuthConfigError";
}

export type OAuthClientOrigin =
	/** `https://` — confidential client serving /client-metadata.json. */
	| { mode: "production"; publicUrl: string }
	/** `http://` loopback — public client using the ATProto localhost exception. */
	| { mode: "local"; origin: string };

/**
 * Classifies PUBLIC_URL as a production (`https://`) or local loopback origin.
 * Anything else is rejected — ATProto only allows plain http for loopback clients.
 */
export function resolveClientOrigin(
	publicUrl: string | undefined,
): OAuthClientOrigin {
	if (!publicUrl) {
		throw new OAuthConfigError("PUBLIC_URL env var is required for auth");
	}

	let parsed: URL;
	try {
		parsed = new URL(publicUrl);
	} catch {
		throw new OAuthConfigError(`PUBLIC_URL "${publicUrl}" is not a valid URL`);
	}
	if (parsed.protocol === "https:") return { mode: "production", publicUrl };

	const isLoopback =
		parsed.protocol === "http:" &&
		["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname);
	if (isLoopback) return { mode: "local", origin: parsed.origin };

	throw new OAuthConfigError(
		`PUBLIC_URL "${publicUrl}" is not a valid ATProto client origin. Use https:// for production or http://localhost / http://127.0.0.1 for local dev.`,
	);
}

/**
 * Parses the ATPROTO_PRIVATE_KEY_JWK value, adding a default `kid` when absent.
 * The returned JWK contains private material — never log or publish it.
 */
export function parsePrivateJwk(rawKey: string | undefined): Jwk {
	if (!rawKey)
		throw new OAuthConfigError("ATPROTO_PRIVATE_KEY_JWK not configured");

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawKey);
	} catch {
		throw new OAuthConfigError("ATPROTO_PRIVATE_KEY_JWK is not valid JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new OAuthConfigError("ATPROTO_PRIVATE_KEY_JWK must be a JSON object");
	}

	const jwk = parsed as Record<string, unknown>;
	return { ...jwk, kid: jwk.kid || DEFAULT_KEY_ID } as Jwk;
}

/** Projects a JWK onto its public members by dropping every private field. */
export function toPublicJwk(jwk: Jwk): Jwk {
	const publicJwk: Record<string, unknown> = { ...jwk };
	for (const field of PRIVATE_JWK_FIELDS) delete publicJwk[field];
	return publicJwk as Jwk;
}

/**
 * Production (confidential) client metadata. This is both what
 * /client-metadata.json publishes and what the NodeOAuthClient is configured
 * with, so the PDS sees exactly the client we sign assertions as.
 */
export function buildProductionClientMetadata(
	publicUrl: string,
	publicJwk: Jwk,
): OAuthClientMetadataInput {
	return {
		client_id: `${publicUrl}${CLIENT_METADATA_PATH}`,
		client_name: "Sardines Reading Comics",
		client_uri: publicUrl,
		redirect_uris: [`${publicUrl}${OAUTH_CALLBACK_PATH}`],
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		scope: OAUTH_SCOPE,
		dpop_bound_access_tokens: true,
		application_type: "web",
		token_endpoint_auth_method: "private_key_jwt",
		token_endpoint_auth_signing_alg: "ES256",
		jwks: { keys: [publicJwk] },
	};
}

function logMissingKeyHelp(): void {
	console.error("\n[auth] ATPROTO_PRIVATE_KEY_JWK is not set.");
	console.error(
		"[auth] Generate the ES256 private JWK locally and set it in your environment.",
	);
	console.error(
		"[auth] Do not copy a private key from application logs. See docs/AUTH.md for the required format and setup steps.\n",
	);
}

export type ProductionOAuthConfig = {
	clientMetadata: OAuthClientMetadataInput;
	/** Signing key for the client keyset. Never log or publish. */
	privateJwk: Jwk;
};

/**
 * Reads PUBLIC_URL and ATPROTO_PRIVATE_KEY_JWK and builds the production
 * client configuration. Throws OAuthConfigError when either is missing or
 * invalid, or when PUBLIC_URL is a local (non-https) origin.
 */
export function loadProductionOAuthConfig(): ProductionOAuthConfig {
	const origin = resolveClientOrigin(env("PUBLIC_URL"));
	if (origin.mode !== "production") {
		throw new OAuthConfigError(
			"Production OAuth client metadata requires an https:// PUBLIC_URL",
		);
	}

	const rawKey = env("ATPROTO_PRIVATE_KEY_JWK");
	if (!rawKey) logMissingKeyHelp();
	const privateJwk = parsePrivateJwk(rawKey);
	return {
		clientMetadata: buildProductionClientMetadata(
			origin.publicUrl,
			toPublicJwk(privateJwk),
		),
		privateJwk,
	};
}
