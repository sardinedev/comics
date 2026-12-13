/**
 * Runs before every contract test file, before the app's Elasticsearch client
 * is imported. Points that client at the verified disposable cluster only.
 */
import { env } from "@lib/env";
import { assertContractCluster, contractEndpoint } from "./endpoint";

const endpoint = contractEndpoint(env("ELASTIC_TEST_URL"));
await assertContractCluster(endpoint);

// The app client reads these at import time; never inherit the real ones.
process.env.ELASTIC_URL = endpoint;
process.env.ELASTIC_API_KEY = "contract-test-unused";

const { elastic } = await import("@data/elastic/elastic");
const nodes = elastic.connectionPool.connections.map((c) => c.url.origin);
if (nodes.length !== 1 || nodes[0] !== endpoint) {
	throw new Error(
		`Refusing to run: the app client targets ${nodes.join(", ")}, not ${endpoint}.`,
	);
}
