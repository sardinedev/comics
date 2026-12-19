import {
	loadProductionOAuthConfig,
	OAuthConfigError,
	type ProductionOAuthConfig,
} from "@lib/auth/metadata";
import type { APIRoute } from "astro";

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json" },
	});

/** Public OAuth client metadata, fetched by the PDS in production. */
export const GET: APIRoute = () => {
	let config: ProductionOAuthConfig;
	try {
		config = loadProductionOAuthConfig();
	} catch (error) {
		if (!(error instanceof OAuthConfigError)) throw error;
		// Config error messages name the env var at fault, never its value.
		console.error(`[auth] client metadata unavailable: ${error.message}`);
		return json({ error: "OAuth client metadata is not configured" }, 500);
	}

	// Only the metadata (public JWKS) is published — never config.privateJwk.
	return json(config.clientMetadata);
};
