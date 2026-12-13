import type { estypes } from "@elastic/elasticsearch";
import { elastic } from "./elastic";
import type {
	ElasticBulkErrorItem,
	ElasticBulkSummary,
	ElasticBulkUpsertOptions,
	ElasticUpsertDocument,
} from "./elastic.types";

export function summarizeBulkResponse(
	response: estypes.BulkResponse,
	opts: { maxErrorsSample?: number } = {},
): ElasticBulkSummary {
	const maxErrorsSample = opts.maxErrorsSample ?? 10;
	const errorsSample: ElasticBulkErrorItem[] = [];

	// BulkResponse items are e.g. [{ update: {...}}, { index: {...}}]
	for (const item of response.items ?? []) {
		const [op, result] = Object.entries(item)[0] ?? [];
		if (!op || !result) continue;

		if (result.error) {
			errorsSample.push({
				index: result._index,
				id: result._id,
				status: result.status,
				error: result.error,
			});
			if (errorsSample.length >= maxErrorsSample) break;
		}
	}

	const errorCount = (response.items ?? []).reduce((acc, item) => {
		const [, result] = Object.entries(item)[0] ?? [];
		return acc + (result?.error ? 1 : 0);
	}, 0);

	return {
		took: response.took,
		errors: response.errors,
		errorCount,
		errorsSample,
	};
}

/**
 * Bulk upsert documents using `_bulk` with `update` actions.
 *
 * This is the safest default for sync jobs because:
 * - Updates are partial (won't wipe user fields like reading state)
 * - `upsert` provides full defaults on first insert
 */
export async function elasticBulkUpsertDocuments<
	TDoc extends Record<string, unknown>,
>(
	index: string,
	docs: ElasticUpsertDocument<TDoc>[],
	options: ElasticBulkUpsertOptions = {},
): Promise<ElasticBulkSummary> {
	const body: unknown[] = [];
	for (const { id, doc, upsert } of docs) {
		body.push({ update: { _index: index, _id: id } });
		body.push({ doc, upsert });
	}

	const response = await elastic.bulk({
		body,
		refresh: options.refresh,
	});

	const summary = summarizeBulkResponse(response);

	if (summary.errors) {
		const first = summary.errorsSample[0];
		const suffix = first
			? ` First error: index=${first.index} id=${first.id} status=${first.status}`
			: "";
		throw new Error(
			`Elasticsearch bulk upsert had ${summary.errorCount} errors.${suffix}`,
		);
	}

	return summary;
}

/**
 * Read selected `_source` fields of documents by ID, keyed by ID.
 *
 * An ID lookup has no result window, unlike `search`. Missing documents and
 * a missing index are left out of the map. Any other per-document error
 * throws, so callers never mistake an unreadable document for a missing one.
 */
export async function elasticGetDocumentsById<
	TDoc extends Record<string, unknown>,
>(index: string, ids: string[], fields: string[]): Promise<Map<string, TDoc>> {
	const found = new Map<string, TDoc>();
	if (ids.length === 0) return found;

	const response = await elastic.mget<TDoc>({ index, ids, _source: fields });

	for (const item of response.docs) {
		if ("error" in item) {
			if (item.error.type === "index_not_found_exception") continue;
			throw new Error(
				`Could not read document ${item._id} from ${index}: ${item.error.type}`,
			);
		}
		if (item.found && item._source) found.set(item._id, item._source);
	}

	return found;
}
