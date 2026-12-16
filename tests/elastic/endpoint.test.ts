import { afterEach, describe, expect, test, vi } from "vitest";
import {
	assertContractCluster,
	CONTRACT_CLUSTER_NAME,
	contractEndpoint,
	DEFAULT_CONTRACT_URL,
	uniqueIndexPrefix,
} from "./endpoint";

// Runs in the fast `node` project: the guards need no Elasticsearch.
afterEach(() => vi.unstubAllGlobals());

describe("contractEndpoint", () => {
	test("defaults to the loopback compose port", () => {
		expect(contractEndpoint()).toBe(DEFAULT_CONTRACT_URL);
		expect(contractEndpoint("  ")).toBe(DEFAULT_CONTRACT_URL);
	});

	test.each([
		"http://localhost:9250",
		"http://127.0.0.1:9200/",
		"https://[::1]:9250",
	])("accepts loopback %s", (url) => {
		expect(contractEndpoint(url)).toBe(new URL(url).origin);
	});

	test.each([
		// The production default baked into src/data/elastic/elastic.ts.
		"http://192.168.50.190:30003",
		"https://comics.marabyte.com:9200",
		"http://127.0.0.1.example.com:9200",
		"http://0.0.0.0:9200",
	])("refuses non-local %s", (url) => {
		expect(() => contractEndpoint(url)).toThrow(/Refusing to run/);
	});

	test("refuses credentials, other schemes, and garbage", () => {
		expect(() =>
			contractEndpoint("http://elastic:secret@localhost:9250"),
		).toThrow(/credentials/);
		expect(() => contractEndpoint("ftp://localhost:9250")).toThrow(
			/http or https/,
		);
		expect(() => contractEndpoint("not a url")).toThrow(/not a valid URL/);
	});
});

describe("assertContractCluster", () => {
	const respond = (body: unknown) =>
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(body)),
		);

	test("accepts the disposable contract cluster", async () => {
		respond({ cluster_name: CONTRACT_CLUSTER_NAME });
		await expect(
			assertContractCluster(DEFAULT_CONTRACT_URL),
		).resolves.toBeUndefined();
	});

	test("refuses any other cluster, such as a local dev one", async () => {
		respond({ cluster_name: "docker-cluster" });
		await expect(assertContractCluster(DEFAULT_CONTRACT_URL)).rejects.toThrow(
			/not "comics-contract-test"/,
		);
	});

	test("does not trust an error response or follow redirects", async () => {
		const fetchMock = vi.fn(async () => new Response("nope", { status: 503 }));
		vi.stubGlobal("fetch", fetchMock);
		await expect(assertContractCluster(DEFAULT_CONTRACT_URL)).rejects.toThrow(
			/No Elasticsearch/,
		);
		expect(fetchMock).toHaveBeenCalledWith(
			DEFAULT_CONTRACT_URL,
			expect.objectContaining({ redirect: "error" }),
		);
	});

	test("explains how to start the cluster when nothing answers", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockRejectedValue(new TypeError("fetch failed")),
		);
		await expect(assertContractCluster(DEFAULT_CONTRACT_URL)).rejects.toThrow(
			/npm run test:elastic:up/,
		);
	});
});

test("index prefixes are unique per run", () => {
	expect(uniqueIndexPrefix()).toMatch(/^contract-[a-z0-9]+-[0-9a-f]{8}$/);
	expect(uniqueIndexPrefix()).not.toBe(uniqueIndexPrefix());
});
