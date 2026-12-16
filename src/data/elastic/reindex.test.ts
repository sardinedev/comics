import type { estypes } from "@elastic/elasticsearch";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Set environment variables BEFORE importing the module
process.env.ELASTIC_API_KEY = "test-api-key";
process.env.ELASTIC_URL = "http://localhost:9200";

// Mock state for Elasticsearch client methods
const elasticState = {
	search: vi.fn(),
	mget: vi.fn(),
	count: vi.fn(),
	indices: {
		exists: vi.fn(),
		resolveIndex: vi.fn(),
		getSettings: vi.fn(),
		putSettings: vi.fn(),
		addBlock: vi.fn(),
		clone: vi.fn(),
		create: vi.fn(),
		putMapping: vi.fn(),
		delete: vi.fn(),
		updateAliases: vi.fn(),
		putAlias: vi.fn(),
	},
	reindex: vi.fn(),
	cluster: { health: vi.fn() },
	// Document-level create/delete: the migration lock
	create: vi.fn(),
	delete: vi.fn(),
};

// Mock the @elastic/elasticsearch Client
vi.mock("@elastic/elasticsearch", () => {
	return {
		Client: class {
			search = (...args: unknown[]) => elasticState.search(...args);
			mget = (...args: unknown[]) => elasticState.mget(...args);
			count = (...args: unknown[]) => elasticState.count(...args);
			indices = elasticState.indices;
			cluster = elasticState.cluster;
			reindex = (...args: unknown[]) => elasticState.reindex(...args);
			create = (...args: unknown[]) => elasticState.create(...args);
			delete = (...args: unknown[]) => elasticState.delete(...args);
		},
	};
});

// Import after setting env and mocking
const reindex = await import("./reindex");

/** Mimics the client's ResponseError shape (statusCode + body.error.type). */
function responseError(statusCode: number, type: string) {
	return Object.assign(new Error(type), {
		statusCode,
		body: { error: { type } },
	});
}

describe("elasticReindex", () => {
	const testMappings: estypes.MappingTypeMapping = {
		properties: {
			title: { type: "text" },
		},
	};

	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

	beforeEach(() => {
		// Reset all mocks before each test
		vi.clearAllMocks();

		// Set up common successful path mocks: "old-index" is a physical index
		elasticState.indices.resolveIndex.mockResolvedValue({
			indices: [{ name: "old-index", attributes: ["open"] }],
			aliases: [],
			data_streams: [],
		});
		elasticState.indices.getSettings.mockResolvedValue({});
		elasticState.indices.exists.mockResolvedValue(false); // backup name free
		elasticState.indices.addBlock.mockResolvedValue({ acknowledged: true });
		elasticState.indices.clone.mockResolvedValue({ acknowledged: true });
		elasticState.cluster.health.mockResolvedValue({ timed_out: false });
		elasticState.indices.putSettings.mockResolvedValue({ acknowledged: true });
		elasticState.indices.delete.mockResolvedValue({ acknowledged: true });
		elasticState.indices.create.mockResolvedValue({
			acknowledged: true,
			shards_acknowledged: true,
		});
		elasticState.reindex.mockResolvedValue({
			total: 100,
			took: 1500,
			version_conflicts: 0,
		});
		elasticState.count.mockResolvedValue({ count: 100 });
		elasticState.indices.updateAliases.mockResolvedValue({
			acknowledged: true,
		});
		elasticState.indices.putAlias.mockResolvedValue({ acknowledged: true });
		elasticState.create.mockResolvedValue({ result: "created" });
		elasticState.delete.mockResolvedValue({ result: "deleted" });
	});

	describe("migration lock", () => {
		const lockDoc = { index: "comics_migration_locks", id: "old-index" };

		it("should take the lock before touching any index and release it on success", async () => {
			await reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
				keepOldIndex: true,
			});

			expect(elasticState.create).toHaveBeenCalledWith(
				{
					...lockDoc,
					document: {
						started_at: expect.any(String),
						suffix: "v2",
						keep_old_index: true,
					},
				},
				{ maxRetries: 0 },
			);
			expect(elasticState.create.mock.invocationCallOrder[0]).toBeLessThan(
				elasticState.indices.resolveIndex.mock.invocationCallOrder[0],
			);
			expect(elasticState.delete).toHaveBeenCalledWith(lockDoc);
			expect(elasticState.delete.mock.invocationCallOrder[0]).toBeGreaterThan(
				elasticState.indices.updateAliases.mock.invocationCallOrder[0],
			);
		});

		it("should fail fast without touching indices when the lock is held", async () => {
			elasticState.create.mockRejectedValue(
				responseError(409, "version_conflict_engine_exception"),
			);

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v2",
				}),
			).rejects.toThrow(
				/Another migration of old-index is in progress, or a crashed run left a stale lock.*DELETE comics_migration_locks\/_doc\/old-index/,
			);

			expect(elasticState.indices.resolveIndex).not.toHaveBeenCalled();
			expect(elasticState.indices.create).not.toHaveBeenCalled();
			// Never release a lock another run holds.
			expect(elasticState.delete).not.toHaveBeenCalled();
		});

		it("should not release a lock it could not confirm", async () => {
			elasticState.create.mockRejectedValue(new Error("Request timed out"));

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v2",
				}),
			).rejects.toThrow("Request timed out");

			expect(elasticState.indices.resolveIndex).not.toHaveBeenCalled();
			expect(elasticState.delete).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining("Could not confirm the migration lock"),
			);
		});

		it("should release the lock when the migration fails", async () => {
			elasticState.reindex.mockRejectedValue(new Error("Reindex failed"));

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v2",
				}),
			).rejects.toThrow("Reindex failed");

			expect(elasticState.delete).toHaveBeenCalledWith(lockDoc);
		});

		it("should not let a release failure mask the migration error", async () => {
			elasticState.reindex.mockRejectedValue(new Error("Reindex failed"));
			elasticState.delete.mockRejectedValue(new Error("release failed"));

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v2",
				}),
			).rejects.toThrow("Reindex failed");
		});

		it("should not fail a successful migration when release fails", async () => {
			elasticState.delete.mockRejectedValue(new Error("release failed"));

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v2",
				}),
			).resolves.toBeUndefined();
			expect(elasticState.indices.updateAliases).toHaveBeenCalled();
		});
	});

	it("should successfully reindex with default timestamp suffix", async () => {
		await reindex.elasticReindex("old-index", { mappings: testMappings });

		expect(elasticState.indices.resolveIndex).toHaveBeenCalledWith({
			name: "old-index",
		});
		expect(elasticState.indices.create).toHaveBeenCalled();
		expect(elasticState.reindex).toHaveBeenCalledWith({
			source: { index: "old-index" },
			dest: { index: expect.stringMatching(/^old-index_\d+$/) },
			wait_for_completion: true,
			refresh: true,
			conflicts: "proceed",
		});
		expect(elasticState.count).toHaveBeenCalledTimes(2);
		expect(elasticState.indices.updateAliases).toHaveBeenCalled();
	});

	it("should successfully reindex with custom suffix", async () => {
		await reindex.elasticReindex("old-index", {
			mappings: testMappings,
			suffix: "v2",
		});

		const createCall = elasticState.indices.create.mock.calls[0][0];
		expect(createCall.index).toBe("old-index_v2");

		expect(elasticState.reindex).toHaveBeenCalledWith({
			source: { index: "old-index" },
			dest: { index: "old-index_v2" },
			wait_for_completion: true,
			refresh: true,
			conflicts: "proceed",
		});
	});

	it("should use custom settings when provided", async () => {
		const customSettings: estypes.IndicesIndexSettings = {
			number_of_shards: 5,
			number_of_replicas: 1,
		};

		await reindex.elasticReindex("old-index", {
			mappings: testMappings,
			suffix: "v2",
			settings: customSettings,
		});

		expect(elasticState.indices.create).toHaveBeenCalledWith({
			index: "old-index_v2",
			mappings: testMappings,
			settings: customSettings,
		});
	});

	it("should throw error if source index does not exist", async () => {
		elasticState.indices.resolveIndex.mockRejectedValue(
			responseError(404, "index_not_found_exception"),
		);

		await expect(
			reindex.elasticReindex("non-existent", { mappings: testMappings }),
		).rejects.toThrow("Source index non-existent does not exist");

		expect(elasticState.indices.create).not.toHaveBeenCalled();
		expect(elasticState.reindex).not.toHaveBeenCalled();
	});

	it("should throw error if document counts do not match", async () => {
		elasticState.reindex.mockResolvedValue({
			total: 90,
			took: 1000,
			version_conflicts: 5,
		});
		elasticState.count
			.mockResolvedValueOnce({ count: 100 }) // source count
			.mockResolvedValueOnce({ count: 90 }); // dest count (expected 95 = 100 - 5 conflicts)

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
			}),
		).rejects.toThrow(
			"Document count mismatch: expected 95 (100 source - 5 conflicts) but got 90",
		);
	});

	it("should atomically swap indices with alias when keepOldIndex=false", async () => {
		await reindex.elasticReindex("old-index", {
			mappings: testMappings,
			suffix: "v2",
			keepOldIndex: false,
		});

		expect(elasticState.indices.updateAliases).toHaveBeenCalledWith(
			{
				actions: [
					{ remove_index: { index: "old-index" } },
					{ add: { index: "old-index_v2", alias: "old-index" } },
				],
			},
			{ maxRetries: 0 },
		);
	});

	it("should clone a physical source before swapping when keepOldIndex=true", async () => {
		await reindex.elasticReindex("old-index", {
			mappings: testMappings,
			suffix: "v2",
			keepOldIndex: true,
		});

		// An alias can't keep a deleted index alive, so the data is cloned
		// to a physical backup index first.
		expect(elasticState.indices.putAlias).not.toHaveBeenCalled();
		expect(elasticState.indices.addBlock).toHaveBeenCalledWith({
			index: "old-index",
			block: "write",
		});
		expect(elasticState.indices.clone).toHaveBeenCalledWith({
			index: "old-index",
			target: "old-index_old_v2",
		});
		expect(elasticState.count).toHaveBeenCalledWith({
			index: "old-index_old_v2",
		});
		expect(elasticState.indices.clone.mock.invocationCallOrder[0]).toBeLessThan(
			elasticState.indices.updateAliases.mock.invocationCallOrder[0],
		);
		expect(elasticState.indices.updateAliases).toHaveBeenCalledWith(
			{
				actions: [
					{ remove_index: { index: "old-index" } },
					{ add: { index: "old-index_v2", alias: "old-index" } },
				],
			},
			{ maxRetries: 0 },
		);
		expect(elasticState.indices.delete).not.toHaveBeenCalled();
		expect(elasticState.indices.putSettings).not.toHaveBeenCalled();
	});

	it("should not add or lift a write block that already exists", async () => {
		elasticState.indices.getSettings.mockResolvedValue({
			"old-index": { settings: { "index.blocks.write": "true" } },
		});
		elasticState.indices.updateAliases.mockRejectedValue(
			responseError(400, "illegal_argument_exception"),
		);

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
				keepOldIndex: true,
			}),
		).rejects.toThrow("illegal_argument_exception");

		expect(elasticState.indices.addBlock).not.toHaveBeenCalled();
		expect(elasticState.indices.putSettings).not.toHaveBeenCalled();
	});

	it.each([
		["name is taken", responseError(400, "resource_already_exists_exception")],
		["times out", new Error("Request timed out")],
	])(
		"should keep the backup name but roll back the rest when clone fails: %s",
		async (_, error) => {
			elasticState.indices.clone.mockRejectedValue(error);

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v2",
					keepOldIndex: true,
				}),
			).rejects.toThrow(error.message);

			expect(elasticState.indices.delete).toHaveBeenCalledTimes(1);
			expect(elasticState.indices.delete).toHaveBeenCalledWith({
				index: "old-index_v2",
			});
			expect(elasticState.indices.putSettings).toHaveBeenCalledWith({
				index: "old-index",
				settings: { "index.blocks.write": null },
			});
			expect(elasticState.indices.updateAliases).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining("old-index_old_v2 may exist"),
			);
		},
	);

	it("should fail without deleting the backup name when clone is unacknowledged", async () => {
		elasticState.indices.clone.mockResolvedValue({ acknowledged: false });

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
				keepOldIndex: true,
			}),
		).rejects.toThrow("Failed to clone old-index to old-index_old_v2");

		expect(elasticState.indices.updateAliases).not.toHaveBeenCalled();
		expect(elasticState.indices.delete).not.toHaveBeenCalledWith({
			index: "old-index_old_v2",
		});
	});

	it("should roll back when the backup count differs from the source", async () => {
		elasticState.count
			.mockResolvedValueOnce({ count: 100 }) // source
			.mockResolvedValueOnce({ count: 100 }) // destination
			.mockResolvedValueOnce({ count: 101 }); // backup: a write landed after validation

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
				keepOldIndex: true,
			}),
		).rejects.toThrow(
			"Backup count mismatch: expected 100 but got 101 in old-index_old_v2",
		);

		expect(elasticState.indices.updateAliases).not.toHaveBeenCalled();
		expect(elasticState.indices.delete).toHaveBeenCalledWith({
			index: "old-index_old_v2",
		});
		expect(elasticState.indices.delete).toHaveBeenCalledWith({
			index: "old-index_v2",
		});
		expect(elasticState.indices.putSettings).toHaveBeenCalledWith({
			index: "old-index",
			settings: { "index.blocks.write": null },
		});
	});

	it.each([false, true])(
		"should refuse an occupied backup name before creating anything (alias source: %s)",
		async (isAlias) => {
			if (isAlias) {
				elasticState.indices.resolveIndex.mockResolvedValue({
					indices: [],
					aliases: [{ name: "old-index", indices: ["old-index_v1"] }],
					data_streams: [],
				});
			}
			elasticState.indices.exists.mockResolvedValue(true);

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v2",
					keepOldIndex: true,
				}),
			).rejects.toThrow("Backup name old-index_old_v2 is already in use");

			expect(elasticState.indices.exists).toHaveBeenCalledWith({
				index: "old-index_old_v2",
			});
			expect(elasticState.indices.create).not.toHaveBeenCalled();
			expect(elasticState.indices.addBlock).not.toHaveBeenCalled();
			expect(elasticState.indices.delete).not.toHaveBeenCalled();
		},
	);

	it("should not check the backup name when keepOldIndex=false", async () => {
		await reindex.elasticReindex("old-index", {
			mappings: testMappings,
			suffix: "v2",
		});

		expect(elasticState.indices.exists).not.toHaveBeenCalled();
	});

	describe("when the public name is an alias (later migrations)", () => {
		beforeEach(() => {
			elasticState.indices.resolveIndex.mockResolvedValue({
				indices: [],
				aliases: [{ name: "old-index", indices: ["old-index_v2"] }],
				data_streams: [],
			});
		});

		it("should copy from the physical index and keep it when keepOldIndex=true", async () => {
			await reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v3",
				keepOldIndex: true,
			});

			expect(elasticState.reindex).toHaveBeenCalledWith(
				expect.objectContaining({
					source: { index: "old-index_v2" },
					dest: { index: "old-index_v3" },
				}),
			);
			expect(elasticState.count).toHaveBeenCalledWith({
				index: "old-index_v2",
			});
			// The old physical index already has its own name; no clone needed.
			expect(elasticState.indices.addBlock).not.toHaveBeenCalled();
			expect(elasticState.indices.clone).not.toHaveBeenCalled();
			expect(elasticState.indices.updateAliases).toHaveBeenCalledWith(
				{
					actions: [
						{
							remove: {
								index: "old-index_v2",
								alias: "old-index",
								must_exist: true,
							},
						},
						{ add: { index: "old-index_v2", alias: "old-index_old_v3" } },
						{ add: { index: "old-index_v3", alias: "old-index" } },
					],
				},
				{ maxRetries: 0 },
			);
			expect(elasticState.indices.delete).not.toHaveBeenCalled();
		});

		it("should roll back when an overlapping migration already moved the alias", async () => {
			// must_exist makes Elasticsearch reject the whole swap with 404
			// instead of applying the adds and leaving the alias on two indices.
			elasticState.indices.updateAliases.mockRejectedValue(
				responseError(404, "aliases_not_found_exception"),
			);

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v3",
					keepOldIndex: true,
				}),
			).rejects.toThrow("aliases_not_found_exception");

			expect(elasticState.indices.delete).toHaveBeenCalledWith({
				index: "old-index_v3",
			});
			expect(warn).not.toHaveBeenCalled();
		});

		it("should remove the physical index, not the alias, when keepOldIndex=false", async () => {
			await reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v3",
			});

			expect(elasticState.indices.updateAliases).toHaveBeenCalledWith(
				{
					actions: [
						{ remove_index: { index: "old-index_v2" } },
						{ add: { index: "old-index_v3", alias: "old-index" } },
					],
				},
				{ maxRetries: 0 },
			);
		});

		it("should refuse an alias that points to several indices", async () => {
			elasticState.indices.resolveIndex.mockResolvedValue({
				indices: [],
				aliases: [{ name: "old-index", indices: ["a", "b"] }],
				data_streams: [],
			});

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v3",
				}),
			).rejects.toThrow(
				"Alias old-index points to 2 indices (a, b); expected exactly one",
			);
			expect(elasticState.indices.create).not.toHaveBeenCalled();
		});
	});

	it.each([
		["name is taken", responseError(400, "resource_already_exists_exception")],
		["times out", new Error("Request timed out")],
		[
			"returns 503",
			responseError(503, "process_cluster_event_timeout_exception"),
		],
	])(
		"should leave the destination alone when create fails: %s",
		async (_, error) => {
			elasticState.indices.create.mockRejectedValue(error);

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v2",
				}),
			).rejects.toThrow(error.message);

			expect(elasticState.indices.delete).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("may exist"));
		},
	);

	it("should leave the destination alone when create is unacknowledged", async () => {
		elasticState.indices.create.mockResolvedValue({ acknowledged: false });

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
			}),
		).rejects.toThrow("Failed to create index old-index_v2");

		expect(elasticState.indices.delete).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("may exist"));
	});

	describe.each([false, true])("with keepOldIndex=%s", (keepOldIndex) => {
		it("should delete destination when Elasticsearch rejects the swap", async () => {
			elasticState.indices.updateAliases.mockRejectedValue(
				responseError(400, "illegal_argument_exception"),
			);

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v2",
					keepOldIndex,
				}),
			).rejects.toThrow("illegal_argument_exception");

			expect(elasticState.indices.delete).toHaveBeenCalledWith({
				index: "old-index_v2",
			});
			if (keepOldIndex) {
				expect(elasticState.indices.delete).toHaveBeenCalledWith({
					index: "old-index_old_v2",
				});
				expect(elasticState.indices.putSettings).toHaveBeenCalledWith({
					index: "old-index",
					settings: { "index.blocks.write": null },
				});
			}
			expect(warn).not.toHaveBeenCalled();
		});

		it.each([
			["times out", new Error("timeout")],
			["returns 408", responseError(408, "timeout_exception")],
			["returns 503", responseError(503, "unavailable")],
		])("should not delete destination when the swap %s", async (_, error) => {
			elasticState.indices.updateAliases.mockRejectedValue(error);

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v2",
					keepOldIndex,
				}),
			).rejects.toThrow(error.message);

			expect(elasticState.indices.delete).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining("Swap outcome unknown"),
			);
			if (keepOldIndex) {
				// The source still resolves to a physical index, so the swap
				// hasn't committed: lift the block so app writes keep working.
				expect(elasticState.indices.putSettings).toHaveBeenCalledWith({
					index: "old-index",
					settings: { "index.blocks.write": null },
				});
				expect(warn).toHaveBeenCalledWith(
					expect.stringContaining("lifted its write block"),
				);
			} else {
				expect(elasticState.indices.putSettings).not.toHaveBeenCalled();
			}
		});

		it("should not delete destination when swap is not acknowledged", async () => {
			elasticState.indices.updateAliases.mockResolvedValue({
				acknowledged: false,
			});

			await expect(
				reindex.elasticReindex("old-index", {
					mappings: testMappings,
					suffix: "v2",
					keepOldIndex,
				}),
			).rejects.toThrow("Failed to swap old-index to old-index_v2");

			expect(elasticState.indices.delete).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining("Swap outcome unknown"),
			);
		});
	});

	it("should clean up new index on failure during reindex", async () => {
		const error = new Error("Reindex failed");
		elasticState.reindex.mockRejectedValue(error);
		elasticState.indices.delete.mockResolvedValue({
			acknowledged: true,
		});

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
			}),
		).rejects.toThrow("Reindex failed");

		// Should delete the new index
		expect(elasticState.indices.delete).toHaveBeenCalledWith({
			index: "old-index_v2",
		});
	});

	it("should clean up new index on failure during document count validation", async () => {
		elasticState.count
			.mockResolvedValueOnce({ count: 100 })
			.mockResolvedValueOnce({ count: 50 });
		elasticState.indices.delete.mockResolvedValue({
			acknowledged: true,
		});

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
			}),
		).rejects.toThrow("Document count mismatch");

		expect(elasticState.indices.delete).toHaveBeenCalledWith({
			index: "old-index_v2",
		});
	});

	it("should handle cleanup failure gracefully", async () => {
		const reindexError = new Error("Reindex failed");
		const cleanupError = new Error("Cleanup failed");

		elasticState.reindex.mockRejectedValue(reindexError);
		elasticState.indices.delete.mockRejectedValue(cleanupError);

		// Should throw the original reindex error, not the cleanup error
		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
			}),
		).rejects.toThrow("Reindex failed");
	});

	it("should successfully reindex with version conflicts", async () => {
		elasticState.reindex.mockResolvedValue({
			total: 95,
			took: 1500,
			version_conflicts: 5,
		});
		elasticState.count
			.mockResolvedValueOnce({ count: 100 }) // source count
			.mockResolvedValueOnce({ count: 95 }); // dest count (valid: 100 - 5 conflicts = 95)

		await reindex.elasticReindex("old-index", {
			mappings: testMappings,
			suffix: "v2",
		});

		expect(elasticState.count).toHaveBeenCalledTimes(2);
		// Should succeed because destCount (95) matches expected (100 - 5 = 95)
	});

	it("should keep the write block when an ambiguous swap has committed", async () => {
		elasticState.indices.updateAliases.mockRejectedValue(new Error("timeout"));
		elasticState.indices.resolveIndex
			.mockResolvedValueOnce({
				indices: [{ name: "old-index", attributes: ["open"] }],
				aliases: [],
				data_streams: [],
			})
			.mockResolvedValueOnce({
				indices: [],
				aliases: [{ name: "old-index", indices: ["old-index_v2"] }],
				data_streams: [],
			});

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
				keepOldIndex: true,
			}),
		).rejects.toThrow("timeout");

		expect(elasticState.indices.putSettings).not.toHaveBeenCalled();
		expect(elasticState.indices.delete).not.toHaveBeenCalled();
	});

	it("should ask for a manual unblock when the post-swap check fails", async () => {
		elasticState.indices.updateAliases.mockRejectedValue(new Error("timeout"));
		elasticState.indices.resolveIndex
			.mockResolvedValueOnce({
				indices: [{ name: "old-index", attributes: ["open"] }],
				aliases: [],
				data_streams: [],
			})
			.mockRejectedValueOnce(new Error("connection lost"));

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
				keepOldIndex: true,
			}),
		).rejects.toThrow("timeout");

		expect(elasticState.indices.putSettings).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("remove its write block"),
		);
	});

	it("should roll back when the backup never becomes available", async () => {
		elasticState.cluster.health.mockResolvedValue({ timed_out: true });

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
				keepOldIndex: true,
			}),
		).rejects.toThrow("Backup old-index_old_v2 did not become available");

		expect(elasticState.indices.updateAliases).not.toHaveBeenCalled();
		expect(elasticState.indices.delete).toHaveBeenCalledWith({
			index: "old-index_old_v2",
		});
		expect(elasticState.indices.delete).toHaveBeenCalledWith({
			index: "old-index_v2",
		});
	});

	it("should lift the write block and clean up when adding the block fails", async () => {
		elasticState.indices.addBlock.mockRejectedValue(new Error("block failed"));

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
				keepOldIndex: true,
			}),
		).rejects.toThrow("block failed");

		expect(elasticState.indices.putSettings).toHaveBeenCalledWith({
			index: "old-index",
			settings: { "index.blocks.write": null },
		});
		expect(elasticState.indices.delete).toHaveBeenCalledWith({
			index: "old-index_v2",
		});
		expect(elasticState.indices.clone).not.toHaveBeenCalled();
	});

	it("should still delete the destination when lifting the write block fails", async () => {
		elasticState.indices.clone.mockRejectedValue(new Error("clone failed"));
		elasticState.indices.putSettings.mockRejectedValue(
			new Error("settings failed"),
		);

		await expect(
			reindex.elasticReindex("old-index", {
				mappings: testMappings,
				suffix: "v2",
				keepOldIndex: true,
			}),
		).rejects.toThrow("clone failed");

		expect(elasticState.indices.delete).toHaveBeenCalledWith({
			index: "old-index_v2",
		});
	});

	it("should not clone, block, or alias when keepOldIndex=false", async () => {
		await reindex.elasticReindex("old-index", {
			mappings: testMappings,
			suffix: "v2",
			keepOldIndex: false,
		});

		expect(elasticState.indices.addBlock).not.toHaveBeenCalled();
		expect(elasticState.indices.clone).not.toHaveBeenCalled();
		expect(elasticState.indices.putAlias).not.toHaveBeenCalled();
	});

	it("should wrap non-Error exceptions during reindex", async () => {
		elasticState.reindex.mockRejectedValue("String error");

		await expect(
			reindex.elasticReindex("old-index", { mappings: testMappings }),
		).rejects.toThrow("Error during reindex from old-index to");
	});
});
