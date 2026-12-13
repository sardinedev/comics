import { elasticBulkUpsertDocuments } from "@data/elastic/documents";
import { elastic } from "@data/elastic/elastic";
import { uniqueIndexPrefix } from "./endpoint";

/**
 * Index names unique to one test file run. `cleanup()` deletes only concrete
 * indices under this prefix (their aliases go with them), never anything else.
 */
export function contractIndices(prefix = uniqueIndexPrefix()) {
	/** Concrete indices and aliases (with their targets) this run owns. */
	async function owned() {
		const resolved = await elastic.indices.resolveIndex({
			name: `${prefix}-*`,
			expand_wildcards: "all",
		});
		return {
			indices: resolved.indices.map((index) => index.name).sort(),
			aliases: resolved.aliases
				.map(({ name, indices }) => ({ name, indices }))
				.sort((a, b) => a.name.localeCompare(b.name)),
		};
	}

	return {
		name: (suffix: string) => `${prefix}-${suffix}`,
		owned,
		async cleanup() {
			const { indices } = await owned();
			if (indices.length > 0) await elastic.indices.delete({ index: indices });
		},
	};
}

/** Writes fixtures through the app's own bulk upsert path, searchable immediately. */
export function seed<T extends { issue_id: string }>(index: string, docs: T[]) {
	return elasticBulkUpsertDocuments(
		index,
		docs.map((doc) => ({ id: doc.issue_id, doc, upsert: doc })),
		{ refresh: true },
	);
}
