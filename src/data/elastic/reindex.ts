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
 * Reindex data from one index to another with new mappings.
 * Use this when you need to make breaking changes to the schema
 * (change field types, remove fields, modify analyzers).
 *
 * Steps:
 * 1. Validates source index exists
 * 2. Creates a new index with the new mappings
 * 3. Copies all documents from old index to new index
 * 4. Validates document counts match
 * 5. Atomically swaps old index for new (delete + alias in one operation)
 *
 * Version Conflicts:
 * The reindex operation uses `conflicts: "proceed"` which continues copying
 * documents even when version conflicts occur. This can happen when:
 * - Documents are being updated during the reindex operation
 * - Multiple reindex operations run concurrently
 * Version conflicts are logged but don't fail the operation. For critical
 * data consistency, ensure no writes occur during reindex.
 *
 * Data Safety:
 * The atomic swap (step 5) uses updateAliases with both remove_index and add
 * actions together, so Elasticsearch applies both or neither. If you need to
 * keep the old index as a backup, set keepOldIndex=true.
 *
 * Failure cleanup:
 * The destination index is deleted on failure only when this call created it:
 * - A failed create never deletes anything: the name may belong to a
 *   pre-existing index. A warning asks for a manual check.
 * - Failures while copying, validating, or creating the backup alias delete it.
 * - A swap rejected by Elasticsearch (4xx other than 408, sent without client
 *   retries) deletes it. Any other swap failure (timeout, 5xx, connection
 *   error, unacknowledged) may have committed, so the destination and any
 *   backup alias are left in place and a warning asks for manual checks.
 *
 * @param oldIndex - The existing index to reindex from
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
	const { mappings, suffix, settings, keepOldIndex = false } = options;
	const timestampMs = Date.now();
	const indexSuffix = suffix ?? timestampMs.toString();
	const newIndex = `${oldIndex}_${indexSuffix}`;

	// "creating": ownership unproven; never delete.
	// "created": destination is owned by this call and safe to delete on failure.
	// "swapping": swap may have committed unless Elasticsearch rejected it.
	let phase: "init" | "creating" | "created" | "swapping" = "init";

	try {
		// Step 1: Validate source index exists
		const sourceExists = await elasticIndexExists(oldIndex);
		if (!sourceExists) {
			throw new Error(`Source index ${oldIndex} does not exist`);
		}

		// Step 2: Create new index with new mappings
		console.info(`Creating new index ${newIndex} with updated mappings...`);
		phase = "creating";
		await elasticCreateIndex(newIndex, mappings, settings);
		phase = "created";

		// Step 3: Copy all documents from old index to new index
		console.info(`Reindexing from ${oldIndex} to ${newIndex}...`);
		const reindexResponse = await elastic.reindex({
			source: { index: oldIndex },
			dest: { index: newIndex },
			wait_for_completion: true,
			// Make the copies searchable so the count check below sees them.
			refresh: true,
			conflicts: "proceed", // Continue on version conflicts
		});
		const docsAttempted = reindexResponse.total ?? 0;
		const timeTaken = reindexResponse.took ?? 0;
		const versionConflicts = reindexResponse.version_conflicts ?? 0;
		console.info(
			`Reindexed ${docsAttempted} documents in ${timeTaken}ms (${versionConflicts} version conflicts)`,
		);

		// Step 4: Validate document counts match
		const sourceCount = await elastic.count({ index: oldIndex });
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

		// Step 5: Atomically swap old index for new
		console.info(`Swapping ${oldIndex} to point to ${newIndex}...`);

		// Keep old index as backup with _old suffix
		const backupAlias = `${oldIndex}_old_${indexSuffix}`;
		if (keepOldIndex) {
			// Create backup alias first, then do atomic swap
			// Note: Can't have both an index and alias with the same name,
			// so we create the backup alias pointing to the old index before deletion
			await elastic.indices.putAlias({
				index: oldIndex,
				name: backupAlias,
			});
			console.info(`Created backup alias ${backupAlias} -> ${oldIndex}`);
		}

		// Atomic delete + alias (both succeed or both fail). With keepOldIndex,
		// the old index stays accessible via the backup alias.
		// No client retries: a retry after an attempt that committed but lost
		// its response would get a 4xx, which cleanup would read as a rejection.
		phase = "swapping";
		const aliasResponse = await elastic.indices.updateAliases(
			{
				actions: [
					{ remove_index: { index: oldIndex } },
					{ add: { index: newIndex, alias: oldIndex } },
				],
			},
			{ maxRetries: 0 },
		);

		if (!aliasResponse.acknowledged) {
			throw new Error(`Failed to swap ${oldIndex} to ${newIndex}`);
		}
		if (keepOldIndex) {
			console.info(`Old index accessible via ${backupAlias}`);
		}

		console.info(`✅ Reindex complete: ${oldIndex} now points to ${newIndex}`);
	} catch (error) {
		console.error(
			`Error during reindex from ${oldIndex} to ${newIndex}:`,
			error,
		);
		// Only delete a destination created by this invocation, and never one
		// that may already be the active index.
		const status = elasticErrorStatus(error);
		try {
			let owned = phase === "created";
			if (phase === "creating") {
				// Even a name-collision error may come from a retry of a create
				// that succeeded, so ownership can't be ruled in or out.
				console.warn(
					`Create failed; ${newIndex} may exist. Verify whether this run created it before deleting it.`,
				);
			} else if (phase === "swapping") {
				// A 4xx from the single attempt means Elasticsearch rejected the
				// swap without applying it. 408 is a timeout, so still ambiguous.
				owned =
					status !== undefined &&
					status >= 400 &&
					status < 500 &&
					status !== 408;
				if (!owned) {
					console.warn(
						`Swap outcome unknown; leaving ${newIndex} in place. Verify ${oldIndex} manually.`,
					);
				}
			}
			if (owned) {
				console.info(`Cleaning up failed reindex: deleting ${newIndex}`);
				await elasticDeleteIndex(newIndex);
			}
		} catch (cleanupError) {
			console.error(`Error during cleanup:`, cleanupError);
		}
		throw error instanceof Error
			? error
			: new Error(`Error during reindex from ${oldIndex} to ${newIndex}`);
	}
}
