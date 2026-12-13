/**
 * Application-boundary contracts: requests go through the middleware and, when
 * it lets them pass, into the real route handler. Every upstream
 * (Elasticsearch, Mylar, OAuth client, cover storage) is mocked and the
 * configuration is synthetic.
 *
 * Route-specific failure cases (e.g. download archive errors) live next to
 * their routes; this suite covers who gets through and the basic status and
 * content-type each caller gets back.
 */
import { expiredSessionResponse } from "@util/mocks/expiredSession.mock";
import type { APIContext, APIRoute } from "astro";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const ORIGIN = "https://comics.example.test";
const ALLOWED_DID = "did:plc:boundary-allowed";
const OTHER_DID = "did:plc:boundary-other";
const PDS_AUTHORIZE_URL = "https://pds.example.test/oauth/authorize?req=1";
const SEARCH_ITEMS = [{ id: "series-1", name: "Synthetic Series" }];

const mocks = vi.hoisted(() => ({
	searchLibrarySeries: vi.fn(),
	getAllSeries: vi.fn(),
	getIssue: vi.fn(),
	mylarDownloadIssue: vi.fn(),
	readCover: vi.fn(),
	authorize: vi.fn(),
	revoke: vi.fn(),
}));

vi.mock("astro:middleware", () => ({
	defineMiddleware: <T>(fn: T) => fn,
}));
vi.mock("@data/elastic/queries", () => ({
	searchLibrarySeries: mocks.searchLibrarySeries,
	getAllSeries: mocks.getAllSeries,
	getIssue: mocks.getIssue,
}));
vi.mock("@data/mylar/mylar", () => ({
	mylarDownloadIssue: mocks.mylarDownloadIssue,
}));
vi.mock("@util/covers", () => ({ readCover: mocks.readCover }));
vi.mock("@lib/auth/client", () => ({
	getOAuthClient: async () => ({
		authorize: mocks.authorize,
		revoke: mocks.revoke,
	}),
}));

// session.ts reads the secret and PUBLIC_URL at module load.
vi.stubEnv("AUTH_SESSION_SECRET", "synthetic-boundary-secret");
vi.stubEnv("PUBLIC_URL", ORIGIN);

const { onRequest } = await import("./middleware");
const { clearSessionCookie, setSessionCookie } = await import(
	"@lib/auth/session"
);
const { AUTH_INVALID_HEADER } = await import("@lib/auth/headers");
const authorizeRoute = await import("./pages/api/auth/authorize");
const logoutRoute = await import("./pages/api/auth/logout");
const searchRoute = await import("./pages/api/search/index");
const seriesRoute = await import("./pages/api/series");
const downloadRoute = await import("./pages/api/comic/[id]/download");
const coversRoute = await import("./pages/covers/[...path]");
const clientMetadataRoute = await import("./pages/client-metadata.json");

/** Stands in for Astro pages, which can't be rendered here. */
const PAGE_HTML = "<!doctype html><title>page</title>";

function cookieFor(did: string): string {
	return setSessionCookie(did).split(";")[0];
}

const ALLOWED_COOKIE = cookieFor(ALLOWED_DID);

const INVALID_CREDENTIALS = {
	missing: undefined,
	tampered: `${ALLOWED_COOKIE.slice(0, -4)}AAAA`,
	disallowed: cookieFor(OTHER_DID),
} as const;

interface DispatchOptions {
	cookie?: string;
	method?: string;
	body?: BodyInit;
	origin?: string;
	/** Handler `next()` runs; omitted means a stand-in HTML page. */
	route?: APIRoute;
	params?: Record<string, string>;
}

/** Runs a request through the middleware and, if it passes, the route. */
async function dispatch(path: string, options: DispatchOptions = {}) {
	const {
		cookie,
		method = "GET",
		body,
		origin = ORIGIN,
		route,
		params = {},
	} = options;
	const url = new URL(path, origin);
	const request = new Request(url, {
		method,
		body,
		headers: cookie ? { cookie } : undefined,
	});
	const locals: { did?: string } = {};
	const next = vi.fn(async () =>
		route
			? route({ request, url, locals, params } as unknown as APIContext)
			: new Response(PAGE_HTML, { headers: { "Content-Type": "text/html" } }),
	);
	// Astro's context.redirect defaults to 302; the spy records the exact call.
	const redirect = vi.fn(
		(location: string, status = 302) =>
			new Response(null, { status, headers: { Location: location } }),
	);
	const context = { url, request, locals, redirect };
	const response = (await onRequest(
		context as unknown as Parameters<typeof onRequest>[0],
		next,
	)) as Response;
	return { response, next, redirect, locals };
}

function postAuthorize(handle: string) {
	const body = new FormData();
	body.set("handle", handle);
	return dispatch("/api/auth/authorize", {
		method: "POST",
		body,
		route: authorizeRoute.POST,
	});
}

const PROTECTED_API = [
	"/api/search?q=batman",
	"/api/series",
	"/api/comic/issue-1/download",
	"/api/comic/issue-1/progress",
	"/api/library/add",
	"/api/search/comicvine?q=batman",
	"/api/docs",
];

const PROTECTED_PAGES = [
	"/",
	"/series",
	"/series/series-1/synthetic-slug",
	"/comic/issue-1",
	"/comic/issue-1/read",
	"/search?q=batman",
	"/new",
	"/cache",
	"/offline/reader",
];

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("PUBLIC_URL", ORIGIN);
	vi.stubEnv("AUTH_ALLOWED_DID", ALLOWED_DID);
	vi.stubEnv("DEV_BYPASS_AUTH", "");
	vi.stubEnv("DEV", false);
	mocks.searchLibrarySeries.mockResolvedValue({ items: SEARCH_ITEMS });
	mocks.getAllSeries.mockResolvedValue({ items: [], total: 0 });
	mocks.getIssue.mockResolvedValue({
		issue_id: "issue-1",
		download_status: "Downloaded",
	});
	mocks.mylarDownloadIssue.mockResolvedValue(
		Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 0),
	);
	mocks.readCover.mockResolvedValue(Uint8Array.of(0xff, 0xd8, 0xff));
	mocks.authorize.mockResolvedValue(new URL(PDS_AUTHORIZE_URL));
	mocks.revoke.mockResolvedValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("requests without a valid session", () => {
	describe.each(Object.entries(INVALID_CREDENTIALS))(
		"%s session",
		(_kind, cookie) => {
			test.each(PROTECTED_API)(
				"%s gets the explicit auth-invalid JSON contract",
				async (path) => {
					const { response, next, locals } = await dispatch(path, { cookie });
					// Client tests use this fixture as the middleware's response; keep
					// it pinned to what the middleware really sends.
					const expected = expiredSessionResponse();

					expect(response.status).toBe(expected.status);
					expect(Object.fromEntries(response.headers)).toEqual(
						Object.fromEntries(expected.headers),
					);
					expect(await response.json()).toEqual(await expected.json());
					expect(next).not.toHaveBeenCalled();
					expect(locals.did).toBeUndefined();
				},
			);

			test.each(PROTECTED_PAGES)(
				"%s redirects the browser to /login",
				async (path) => {
					const { response, next, redirect } = await dispatch(path, {
						cookie,
					});

					// No explicit status, so Astro's default 302 applies.
					expect(redirect.mock.calls).toEqual([["/login"]]);
					expect(response.status).toBe(302);
					expect(response.headers.get("Location")).toBe("/login");
					expect(response.headers.get(AUTH_INVALID_HEADER)).toBeNull();
					expect(next).not.toHaveBeenCalled();
				},
			);
		},
	);
});

describe("requests with the allowed session", () => {
	test.each(PROTECTED_PAGES)(
		"%s reaches the page with locals.did",
		async (path) => {
			const { response, next, locals } = await dispatch(path, {
				cookie: ALLOWED_COOKIE,
			});

			expect(next).toHaveBeenCalledOnce();
			expect(locals.did).toBe(ALLOWED_DID);
			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Type")).toBe("text/html");
		},
	);

	test.each([
		{
			path: "/api/search?q=batman",
			route: searchRoute.GET,
			contentType: "application/json",
			body: SEARCH_ITEMS,
		},
		{
			path: "/api/search?q=b",
			route: searchRoute.GET,
			contentType: "application/json",
			body: [],
		},
		{
			path: "/api/series",
			route: seriesRoute.GET,
			contentType: "application/json",
			body: { items: [], total: 0 },
		},
		{
			path: "/api/comic/issue-1/download",
			route: downloadRoute.GET,
			params: { id: "issue-1" },
			contentType: "application/octet-stream",
		},
	])(
		"$path returns the route's own contract",
		async ({ path, route, params, contentType, body }) => {
			const { response, locals } = await dispatch(path, {
				cookie: ALLOWED_COOKIE,
				route,
				params,
			});

			expect(locals.did).toBe(ALLOWED_DID);
			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Type")).toBe(contentType);
			expect(response.headers.get(AUTH_INVALID_HEADER)).toBeNull();
			if (body) expect(await response.json()).toEqual(body);
		},
	);

	test("short search queries never reach Elasticsearch", async () => {
		await dispatch("/api/search?q=%20b%20", {
			cookie: ALLOWED_COOKIE,
			route: searchRoute.GET,
		});

		expect(mocks.searchLibrarySeries).not.toHaveBeenCalled();
	});

	test("an allowed session in a list of DIDs is accepted", async () => {
		vi.stubEnv("AUTH_ALLOWED_DID", `${OTHER_DID}, ${ALLOWED_DID}`);

		const { locals, next } = await dispatch("/", { cookie: ALLOWED_COOKIE });

		expect(next).toHaveBeenCalledOnce();
		expect(locals.did).toBe(ALLOWED_DID);
	});
});

describe("public routes", () => {
	// Public routes must work even before auth is configured.
	beforeEach(() => {
		vi.stubEnv("AUTH_ALLOWED_DID", "");
	});

	test.each([
		"/login",
		"/oauth/callback?code=synthetic&state=synthetic",
		"/_astro/app.synthetic.js",
	])("%s is served without a session", async (path) => {
		const { response, next, locals } = await dispatch(path);

		expect(next).toHaveBeenCalledOnce();
		expect(locals.did).toBeUndefined();
		expect(response.status).toBe(200);
	});

	test.each([
		["12345.jpg", "image/jpeg"],
		["12345.png", "image/png"],
		["12345.webp", "image/webp"],
	])("/covers/%s is served without a session as %s", async (file, type) => {
		const { response } = await dispatch(`/covers/${file}`, {
			route: coversRoute.GET,
			params: { path: file },
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe(type);
		expect(response.headers.get("Cache-Control")).toBe(
			"public, max-age=31536000, immutable",
		);
		expect(mocks.readCover).toHaveBeenCalledWith("12345");
	});

	test("a missing cover is an uncached 404, not a login redirect", async () => {
		mocks.readCover.mockResolvedValueOnce(null);

		const { response } = await dispatch("/covers/missing.jpg", {
			route: coversRoute.GET,
			params: { path: "missing.jpg" },
		});

		expect(response.status).toBe(404);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("Location")).toBeNull();
	});

	test("/client-metadata.json publishes JSON without the private key", async () => {
		vi.stubEnv(
			"ATPROTO_PRIVATE_KEY_JWK",
			JSON.stringify({
				kty: "EC",
				crv: "P-256",
				x: "synthetic-x",
				y: "synthetic-y",
				d: "synthetic-private-d",
			}),
		);

		const { response } = await dispatch("/client-metadata.json", {
			route: clientMetadataRoute.GET,
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("application/json");
		const text = await response.text();
		expect(text).not.toContain("synthetic-private-d");
		expect(JSON.parse(text)).toMatchObject({
			client_id: `${ORIGIN}/client-metadata.json`,
			jwks: { keys: [{ kid: "key-1", x: "synthetic-x" }] },
		});
	});

	test("GET /api/auth/authorize sends the browser to /login", async () => {
		const { response } = await dispatch("/api/auth/authorize", {
			route: authorizeRoute.GET,
		});

		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe("/login");
	});

	test.each([
		{
			handle: "",
			location: "/login?error=missing_handle",
			authorizedWith: null,
		},
		{
			handle: "   ",
			location: "/login?error=missing_handle",
			authorizedWith: null,
		},
		{
			handle: " reader.example.test ",
			location: PDS_AUTHORIZE_URL,
			authorizedWith: "reader.example.test",
		},
	])(
		"POST /api/auth/authorize with handle '$handle' redirects to $location",
		async ({ handle, location, authorizedWith }) => {
			const { response } = await postAuthorize(handle);

			expect(response.status).toBe(302);
			expect(response.headers.get("Location")).toBe(location);
			if (authorizedWith) {
				expect(mocks.authorize).toHaveBeenCalledWith(authorizedWith, {
					scope: "atproto",
				});
			} else {
				expect(mocks.authorize).not.toHaveBeenCalled();
			}
		},
	);

	test("POST /api/auth/authorize logs OAuth failures and redirects with an error", async () => {
		const failure = new Error("synthetic PAR failure");
		mocks.authorize.mockRejectedValueOnce(failure);
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});

		const { response } = await postAuthorize("reader.example.test");

		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe(
			"/login?error=authorize_failed",
		);
		expect(consoleError).toHaveBeenCalledWith(
			"[auth] authorize error:",
			failure,
		);
	});

	test.each([
		{ session: "allowed", cookie: ALLOWED_COOKIE, revoked: ALLOWED_DID },
		{
			session: "disallowed",
			cookie: INVALID_CREDENTIALS.disallowed,
			revoked: OTHER_DID,
		},
		{
			session: "tampered",
			cookie: INVALID_CREDENTIALS.tampered,
			revoked: null,
		},
		{ session: "missing", cookie: INVALID_CREDENTIALS.missing, revoked: null },
	])(
		"POST /api/auth/logout with a $session session clears the cookie",
		async ({ cookie, revoked }) => {
			const { response } = await dispatch("/api/auth/logout", {
				method: "POST",
				cookie,
				route: logoutRoute.POST,
			});

			expect(response.status).toBe(302);
			expect(response.headers.get("Location")).toBe("/login");
			expect(response.headers.get("Set-Cookie")).toBe(clearSessionCookie());
			if (revoked) expect(mocks.revoke).toHaveBeenCalledWith(revoked);
			else expect(mocks.revoke).not.toHaveBeenCalled();
		},
	);

	test("POST /api/auth/logout still clears the cookie when revocation fails", async () => {
		mocks.revoke.mockRejectedValueOnce(new Error("synthetic revoke failure"));

		const { response } = await dispatch("/api/auth/logout", {
			method: "POST",
			cookie: ALLOWED_COOKIE,
			route: logoutRoute.POST,
		});

		expect(response.status).toBe(302);
		expect(response.headers.get("Set-Cookie")).toBe(clearSessionCookie());
	});
});

describe("auth misconfiguration", () => {
	test.each([
		["", "/"],
		["", "/api/series"],
		[" , ", "/"],
		[" , ", "/api/series"],
	])(
		"AUTH_ALLOWED_DID=%j fails %s closed without the auth-invalid signal",
		async (value, path) => {
			vi.stubEnv("AUTH_ALLOWED_DID", value);
			vi.spyOn(console, "error").mockImplementation(() => {});

			const { response, next } = await dispatch(path, {
				cookie: ALLOWED_COOKIE,
			});

			expect(response.status).toBe(500);
			// A server fault must not tell offline clients the session ended.
			expect(response.headers.get(AUTH_INVALID_HEADER)).toBeNull();
			expect(next).not.toHaveBeenCalled();
		},
	);
});

describe("DEV_BYPASS_AUTH", () => {
	const BYPASS_DID = "did:plc:boundary-dev";

	beforeEach(() => {
		vi.stubEnv("DEV_BYPASS_AUTH", BYPASS_DID);
	});

	test.each([
		"http://localhost:4321",
		"http://127.0.0.1:4321",
		"http://192.168.50.26:4321",
	])("is honored in dev on %s", async (origin) => {
		vi.stubEnv("DEV", true);
		vi.spyOn(console, "info").mockImplementation(() => {});

		const { response, locals } = await dispatch("/api/series", {
			origin,
			route: seriesRoute.GET,
		});

		expect(response.status).toBe(200);
		expect(locals.did).toBe(BYPASS_DID);
	});

	test.each([
		{ dev: true, origin: ORIGIN },
		{ dev: false, origin: "http://localhost:4321" },
	])("is ignored when dev=$dev on $origin", async ({ dev, origin }) => {
		vi.stubEnv("DEV", dev);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const api = await dispatch("/api/series", { origin });
		const page = await dispatch("/", { origin });

		expect(api.response.status).toBe(401);
		expect(api.response.headers.get(AUTH_INVALID_HEADER)).toBe("true");
		expect(page.response.headers.get("Location")).toBe("/login");
		expect(api.locals.did).toBeUndefined();
		expect(warn).toHaveBeenCalled();
	});
});
