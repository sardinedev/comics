// Preloaded into the app server (`node --import`) for the e2e journeys.
// Local fakes are reachable; Comic Vine gets an empty result so pages that
// list weekly releases still render; every other host is refused and logged.
const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
		return realFetch(input, init);
	}
	if (url.hostname === "comicvine.gamespot.com") {
		return Response.json({
			error: "OK",
			status_code: 1,
			limit: 0,
			offset: 0,
			number_of_page_results: 0,
			number_of_total_results: 0,
			results: [],
		});
	}
	console.error(`[e2e] blocked upstream request to ${url.origin}`);
	throw new TypeError(`[e2e] upstream ${url.origin} is isolated`);
};
