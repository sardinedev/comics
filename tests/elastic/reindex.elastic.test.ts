import { elastic, elasticCreateIndex } from "@data/elastic/elastic";
import { issuesMappings } from "@data/elastic/models/issue.model";
import { elasticReindex } from "@data/elastic/reindex";
import { afterEach, describe, expect, test } from "vitest";
import { contractIndices, seed } from "./harness";

const indices = contractIndices();
const docs = ["1", "2", "3", "4", "5"].map((n) => ({
	issue_id: `issue-${n}`,
	series_id: "series-1",
	series_name: "Contract Series",
}));

async function ids(index: string) {
	const response = await elastic.search({ index, size: 100, _source: false });
	return response.hits.hits.map((hit) => hit._id).sort();
}

afterEach(() => indices.cleanup());

describe("elasticReindex against Elasticsearch", () => {
	test("replaces the physical index with an alias to the new index", async () => {
		const source = indices.name("issues");
		await elasticCreateIndex(source, issuesMappings);
		await seed(source, docs);

		await elasticReindex(source, { mappings: issuesMappings, suffix: "v2" });

		// The old physical index is gone; the public name is now only an alias.
		const dest = `${source}_v2`;
		expect(await indices.owned()).toEqual({
			indices: [dest],
			aliases: [{ name: source, indices: [dest] }],
		});
		expect(await ids(source)).toEqual(docs.map((doc) => doc.issue_id));
	});

	test("refuses a missing source and leaves nothing behind", async () => {
		const source = indices.name("missing");

		await expect(
			elasticReindex(source, { mappings: issuesMappings, suffix: "v2" }),
		).rejects.toThrow(`Source index ${source} does not exist`);
		expect(await indices.owned()).toEqual({ indices: [], aliases: [] });
	});

	// Known defect, tracked in #326: `remove_index` deletes the old index and
	// its backup alias together, so nothing is preserved. This pins the current
	// symptom; when #326 lands it fails, and should become
	// `expect(await ids(backup)).toEqual(docIds)`.
	test("keepOldIndex currently loses the old data (#326)", async () => {
		const source = indices.name("issues");
		await elasticCreateIndex(source, issuesMappings);
		await seed(source, docs);

		await elasticReindex(source, {
			mappings: issuesMappings,
			suffix: "v2",
			keepOldIndex: true,
		});

		await expect(ids(`${source}_old_v2`)).rejects.toThrow(/index_not_found/);
	});
});
