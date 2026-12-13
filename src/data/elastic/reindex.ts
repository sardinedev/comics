import type { estypes } from "@elastic/elasticsearch";
import {
	elastic,
	elasticCreateIndex,
	elasticDeleteIndex,
	elasticIndexExists,
} from "./elastic";
import type { ElasticReindexOptions } from "./elastic.types";

/** Reads the HTTP status from a client `ResponseError`, if Elasticsearch responded. */
function elasticErrorStatus(error: unknown): number | undefined {
	const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
	return typeof statusCode === "number" ? statusCode : undefined;
}

/**
 * Resolves the public name to the physical index that holds its data.
 * A first migration starts from a physical index; later ones start from the
 * alias that the previous migration left behind.
 */
async function resolveSource(
	name: string,
): Promise<{ physicalIndex: string; isAlias: boolean }> {
	let resolved: estypes.IndicesResolveIndexResponse;
	try {
		resolved = await elastic.indices.resolveIndex({ name });
	} catch (error) {
		if (elasticErrorStatus(error) === 404) {
			throw new Error(`Source index ${name} does not exist`);
		}
		throw error;
	}

	if (resolved.indices.some((index) => index.name === name)) {
		return { physicalIndex: name, isAlias: false };
	}
	const alias = resolved.aliases.find((entry) => entry.name === name);
	if (!alias) {
		throw new Error(`Source index ${name} does not exist`);
	}
	const targets = [alias.indices].flat();
	if (targets.length !== 1) {
		throw new Error(
			`Alias ${name} points to ${targets.length} indices (${targets.join(", ")}); expected exactly one`,
		);
	}
	return { physicalIndex: targets[0], isAlias: true };
}

/** Runs one cleanup step, logging its failure so later steps still run. */
async function attempt(step: string, run: () => Promise<unknown>) {
	try {
		await run();
	} catch (cleanupError) {
		console.error(`Error during cleanup (${step}):`, cleanupError);
	}
}

async function isWriteBlocked(index: string): Promise<boolean> {
	const response = await elastic.indices.getSettings({
		index,
		name: "index.blocks.write",
		flat_settings: true,
	});
	return String(response[index]?.settings?.["index.blocks.write"]) === "true";
}

/**
 * Reindex data from one index to another with new mappings.
 * Use this when you need to make breaking changes to the schema
 * (change field types, remove fields, modify analyzers).
 *
 * `oldIndex` is the public name readers and writers use. It may be a physical
 * index (first migration) or an alias to exactly one index (any later
 * migration). Afterwards it is always an alias to `${oldIndex}_${suffix}`.
 *
 * Steps:
 * 1. Resolves the public name to its physical source index
 * 2. Creates a new index with the new mappings
 * 3. Copies all documents from the source index to the new index
 * 4. Validates document counts match
 * 5. With keepOldIndex and a physical source: blocks writes on the source and
 *    clones it to `${oldIndex}_old_${suffix}`, because the public name can
 *    only become an alias once the physical index with that name is deleted
 * 6. Atomically points the public name at the new index
 *
 * Writes during migration:
 * Writes to the public name after step 3 starts are not copied to the new
 * index, and `conflicts: "proceed"` skips documents that conflict during the
 * copy. Matching counts do not prove that updates made in that window
 * survived. Stop writers (the app's progress API and sync jobs) for the whole
 * migration, then re-run the Mylar sync to catch up. See
 * docs/DATA_SOURCES.md.
 *
 * Preservation (keepOldIndex):
 * - Physical source: the clone `${oldIndex}_old_${suffix}` keeps the old data.
 *   It inherits the write block, so it stays a read-only snapshot.
 * - Alias source: the previous physical index is kept as is, and the alias
 *   `${oldIndex}_old_${suffix}` is added to it in the same atomic swap.
 * Without keepOldIndex the previous physical index is deleted by the swap.
 * An occupied backup name is refused before anything is created, and a swap
 * whose source alias was already moved (overlapping migrations) is rejected.
 *
 * Failure cleanup:
 * Only resources this call created or changed are rolled back:
 * - A failed create never deletes anything: the name may belong to a
 *   pre-existing index. A warning asks for a manual check.
 * - A failed clone never deletes the backup name, for the same reason.
 * - Other failures before the swap delete the new index and any backup
 *   clone, and lift the write block if this call added it.
 * - A swap rejected by Elasticsearch (4xx other than 408, sent without client
 *   retries) rolls back the same way. Any other swap failure (timeout, 5xx,
 *   connection error, unacknowledged) may have committed, so everything is
 *   left in place and a warning asks for manual checks. The one exception is
 *   a write block this call added: it is lifted if the source is still a
 *   physical index, which means the swap has not committed.
 *
 * Concurrency:
 * Each run first takes a per-name lock (document `comics_migration_locks/_doc/
 * <oldIndex>`, created atomically). A second run fails fast while the lock
 * is held, and the lock is released when the run ends, success or failure.
 * A crash can leave a stale lock; the error says how to inspect and delete
 * it. The lock only serializes migrations: app and sync writers must still
 * be stopped (see "Writes during migration").
 *
 * @param oldIndex - The public index name or alias to reindex from
 * @param options - Reindex configuration options
 *
 * @example
 * ```typescript
 * await elasticReindex('issues', {
 *   mappings: issuesMappings,
 *   suffix: 'v2',
 *   keepOldIndex: true
 * });
 * ```
 */
export async function elasticReindex(
	oldIndex: string,
	options: ElasticReindexOptions,
) {
	const indexSuffix = options.suffix ?? Date.now().toString();
	const keepOldIndex = options.keepOldIndex ?? false;
	await acquireMigrationLock(oldIndex, indexSuffix, keepOldIndex);
	try {
		await reindexUnderLock(oldIndex, {
			...options,
			suffix: indexSuffix,
			keepOldIndex,
		});
	} finally {
		await releaseMigrationLock(oldIndex);
	}
}

/** One lock document per public name; see {@link acquireMigrationLock}. */
const MIGRATION_LOCK_INDEX = "comics_migration_locks";

/**
 * Serializes migrations of one public name. Creating a document with
 * `op_type: create` is atomic, so exactly one concurrent run can hold the
 * lock; any other fails before it touches an index. This closes every
 * overlap race between runs (stale alias removals, one run deleting
 * another's backup, an alias left on two indices).
 */
async function acquireMigrationLock(
	name: string,
	suffix: string,
	keepOldIndex: boolean,
) {
	try {
		// No client retries: a retry after a create that succeeded but lost its
		// response would hit our own lock and report it as someone else's.
		await elastic.create(
			{
				index: MIGRATION_LOCK_INDEX,
				id: name,
				document: {
					started_at: new Date().toISOString(),
					suffix,
					keep_old_index: keepOldIndex,
				},
			},
			{ maxRetries: 0 },
		);
	} catch (error) {
		const where = `${MIGRATION_LOCK_INDEX}/_doc/${name}`;
		if (elasticErrorStatus(error) === 409) {
			throw new Error(
				`Another migration of ${name} is in progress, or a crashed run left a stale lock. ` +
					`Inspect it with GET ${where}; if no migration is running, delete it with DELETE ${where} and retry.`,
			);
		}
		console.warn(
			`Could not confirm the migration lock for ${name}; if GET ${where} shows this run's suffix (${suffix}), delete it before retrying.`,
		);
		throw error;
	}
}

/** Releases the lock without masking the migration's own outcome. */
async function releaseMigrationLock(name: string) {
	try {
		await elastic.delete({ index: MIGRATION_LOCK_INDEX, id: name });
	} catch (error) {
		console.error(
			`Failed to release the migration lock; delete it manually with DELETE ${MIGRATION_LOCK_INDEX}/_doc/${name}:`,
			error,
		);
	}
}

async function reindexUnderLock(
	oldIndex: string,
	options: ElasticReindexOptions & { suffix: string; keepOldIndex: boolean },
) {
	const { mappings, settings, keepOldIndex, suffix: indexSuffix } = options;
	const newIndex = `${oldIndex}_${indexSuffix}`;
	const backupName = `${oldIndex}_old_${indexSuffix}`;

	// "creating": ownership unproven; never delete.
	// "created": destination is owned by this call and safe to delete on failure.
	// "swapping": swap may have committed unless Elasticsearch rejected it.
	let phase: "init" | "creating" | "created" | "swapping" = "init";
	// Same ownership rule for the backup clone of a physical source.
	let backup: "none" | "cloning" | "cloned" = "none";
	let writeBlockAdded = false;

	try {
		// Step 1: Resolve the public name to its physical index
		const source = await resolveSource(oldIndex);
		const sourceIndex = source.physicalIndex;
		if (source.isAlias) {
			console.info(`${oldIndex} is an alias for ${sourceIndex}`);
		}
		// An existing backup alias would silently gain a second index, and an
		// existing index would make the clone fail late. Refuse up front.
		if (keepOldIndex && (await elasticIndexExists(backupName))) {
			throw new Error(
				`Backup name ${backupName} is already in use; choose another suffix`,
			);
		}

		// Step 2: Create new index with new mappings
		console.info(`Creating new index ${newIndex} with updated mappings...`);
		phase = "creating";
		await elasticCreateIndex(newIndex, mappings, settings);
		phase = "created";

		// Step 3: Copy all documents from the source index to the new index
		console.info(`Reindexing from ${sourceIndex} to ${newIndex}...`);
		const reindexResponse = await elastic.reindex({
			source: { index: sourceIndex },
			dest: { index: newIndex },
			wait_for_completion: true,
			refresh: true, // Make copied documents visible to the count below
			conflicts: "proceed", // Continue on version conflicts
		});
		const docsAttempted = reindexResponse.total ?? 0;
		const timeTaken = reindexResponse.took ?? 0;
		const versionConflicts = reindexResponse.version_conflicts ?? 0;
		console.info(
			`Reindexed ${docsAttempted} documents in ${timeTaken}ms (${versionConflicts} version conflicts)`,
		);

		// Step 4: Validate document counts match
		const sourceCount = await elastic.count({ index: sourceIndex });
		const destCount = await elastic.count({ index: newIndex });

		// Account for version conflicts: conflicted documents are skipped during reindex
		const expectedDestCount = sourceCount.count - versionConflicts;
		if (destCount.count !== expectedDestCount) {
			throw new Error(
				`Document count mismatch: expected ${expectedDestCount} (${sourceCount.count} source - ${versionConflicts} conflicts) but got ${destCount.count}`,
			);
		}
		console.info(
			`✓ Verified ${destCount.count} documents copied successfully (${versionConflicts} conflicts skipped)`,
		);

		if (keepOldIndex && !source.isAlias) {
			// Step 5: An index and an alias can't share a name, so the source
			// must be deleted by the swap. Clone it first to keep its data.
			// Clone requires a write block, which stays on the clone.
			if (!(await isWriteBlocked(sourceIndex))) {
				writeBlockAdded = true;
				await elastic.indices.addBlock({ index: sourceIndex, block: "write" });
			}
			console.info(`Cloning ${sourceIndex} to ${backupName}...`);
			backup = "cloning";
			const cloneResponse = await elastic.indices.clone({
				index: sourceIndex,
				target: backupName,
			});
			if (!cloneResponse.acknowledged) {
				throw new Error(`Failed to clone ${sourceIndex} to ${backupName}`);
			}
			backup = "cloned";

			// The clone call can return before its primary starts; count only once
			// the backup is searchable.
			const health = await elastic.cluster.health({
				index: backupName,
				wait_for_status: "yellow",
				timeout: "60s",
			});
			if (health.timed_out) {
				throw new Error(`Backup ${backupName} did not become available`);
			}

			// Also catches documents added or deleted since step 4.
			const backupCount = await elastic.count({ index: backupName });
			if (backupCount.count !== sourceCount.count) {
				throw new Error(
					`Backup count mismatch: expected ${sourceCount.count} but got ${backupCount.count} in ${backupName}`,
				);
			}
			console.info(`✓ Backed up ${sourceIndex} to ${backupName}`);
		}

		// An alias source survives the swap under its own physical name, so
		// keeping it only needs alias moves. Otherwise the swap deletes it.
		const actions: estypes.IndicesUpdateAliasesAction[] =
			keepOldIndex && source.isAlias
				? [
						// must_exist: without it, a stale remove (another migration
						// already moved the alias) is skipped while the adds still
						// apply, leaving the public alias on two indices.
						{
							remove: { index: sourceIndex, alias: oldIndex, must_exist: true },
						},
						{ add: { index: sourceIndex, alias: backupName } },
						{ add: { index: newIndex, alias: oldIndex } },
					]
				: [
						{ remove_index: { index: sourceIndex } },
						{ add: { index: newIndex, alias: oldIndex } },
					];

		// Step 6: Atomic swap (all actions succeed or none do).
		// No client retries: a retry after an attempt that committed but lost
		// its response would get a 4xx, which cleanup would read as a rejection.
		console.info(`Swapping ${oldIndex} to point to ${newIndex}...`);
		phase = "swapping";
		const aliasResponse = await elastic.indices.updateAliases(
			{ actions },
			{ maxRetries: 0 },
		);

		if (!aliasResponse.acknowledged) {
			throw new Error(`Failed to swap ${oldIndex} to ${newIndex}`);
		}
		if (keepOldIndex) {
			console.info(`Old data accessible via ${backupName}`);
		}

		console.info(`✅ Reindex complete: ${oldIndex} now points to ${newIndex}`);
	} catch (error) {
		console.error(
			`Error during reindex from ${oldIndex} to ${newIndex}:`,
			error,
		);
		await cleanUpFailedReindex(error);
		throw error instanceof Error
			? error
			: new Error(`Error during reindex from ${oldIndex} to ${newIndex}`);
	}

	/** Resets the setting to its default rather than leaving an explicit `false`. */
	function liftWriteBlock() {
		return elastic.indices.putSettings({
			index: oldIndex,
			settings: { "index.blocks.write": null },
		});
	}

	/** Rolls back only what this call owns, and never a swap that may have committed. */
	async function cleanUpFailedReindex(error: unknown) {
		if (phase === "creating") {
			// Even a name-collision error may come from a retry of a create
			// that succeeded, so ownership can't be ruled in or out.
			console.warn(
				`Create failed; ${newIndex} may exist. Verify whether this run created it before deleting it.`,
			);
			return;
		}
		if (phase === "swapping") {
			// A 4xx from the single attempt means Elasticsearch rejected the
			// swap without applying it. 408 is a timeout, so still ambiguous.
			const status = elasticErrorStatus(error);
			const rejected =
				status !== undefined && status >= 400 && status < 500 && status !== 408;
			if (!rejected) {
				console.warn(
					`Swap outcome unknown; leaving ${newIndex} in place. Verify ${oldIndex} manually.`,
				);
				if (writeBlockAdded) {
					await unblockSourceIfStillAnIndex();
				}
				return;
			}
		}

		if (writeBlockAdded) {
			await attempt("remove write block", liftWriteBlock);
		}
		if (backup === "cloning") {
			console.warn(
				`Clone failed; ${backupName} may exist. Verify whether this run created it before deleting it.`,
			);
		} else if (backup === "cloned") {
			await attempt("delete backup", () => elasticDeleteIndex(backupName));
		}
		if (phase !== "init") {
			console.info(`Cleaning up failed reindex: deleting ${newIndex}`);
			await attempt("delete destination", () => elasticDeleteIndex(newIndex));
		}
	}

	/**
	 * After an ambiguous swap, a source that is still a physical index means the
	 * swap has not committed; leaving it write-blocked would break every app
	 * write. Once committed, the source is gone and its block is moot.
	 */
	async function unblockSourceIfStillAnIndex() {
		try {
			if ((await resolveSource(oldIndex)).isAlias) return;
			await liftWriteBlock();
			console.warn(`${oldIndex} is still an index; lifted its write block.`);
		} catch (probeError) {
			console.error(`Error checking ${oldIndex} after swap:`, probeError);
			console.warn(
				`If ${oldIndex} is still an index, remove its write block to resume writes.`,
			);
		}
	}
}
