/**
 * Guards for the Elasticsearch contract suite: it may only ever talk to the
 * disposable cluster from tests/elastic/docker-compose.yml.
 */

export const CONTRACT_CLUSTER_NAME = "comics-contract-test";
export const DEFAULT_CONTRACT_URL = "http://127.0.0.1:9250";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Resolves the contract endpoint from `ELASTIC_TEST_URL` (never `ELASTIC_URL`);
 * blank means the default. Throws unless it is a plain http(s) loopback URL without credentials.
 */
export function contractEndpoint(value?: string): string {
	const raw = value?.trim() || DEFAULT_CONTRACT_URL;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`ELASTIC_TEST_URL is not a valid URL: ${raw}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(
			`ELASTIC_TEST_URL must use http or https, got ${url.protocol}`,
		);
	}
	if (!LOOPBACK_HOSTS.has(url.hostname)) {
		throw new Error(
			`Refusing to run contract tests against ${url.hostname}: only a local disposable cluster is allowed.`,
		);
	}
	if (url.username || url.password) {
		throw new Error("ELASTIC_TEST_URL must not contain credentials.");
	}
	return url.origin;
}

/**
 * Confirms the endpoint is the disposable contract cluster before any write.
 * A developer's own local cluster has a different `cluster_name` and is refused.
 */
export async function assertContractCluster(endpoint: string): Promise<void> {
	let info: { cluster_name?: unknown };
	try {
		// No redirects: the identity checked must be the server the client writes to.
		const response = await fetch(endpoint, {
			redirect: "error",
			signal: AbortSignal.timeout(5_000),
		});
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		info = await response.json();
	} catch (error) {
		throw new Error(
			`No Elasticsearch at ${endpoint}. Start it with \`npm run test:elastic:up\`.`,
			{ cause: error },
		);
	}
	if (info.cluster_name !== CONTRACT_CLUSTER_NAME) {
		throw new Error(
			`Refusing to run contract tests: ${endpoint} is cluster "${String(info.cluster_name)}", not "${CONTRACT_CLUSTER_NAME}".`,
		);
	}
}

/** A per-run prefix so every index the suite creates is its own. */
export function uniqueIndexPrefix() {
	return `contract-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
}
