(function defineComicsPwaPolicy(root) {
	const SAVED_LIBRARY_PATH = "/cache";
	const READER_SHELL_PATH = "/offline/reader";
	// Reading downloads offline needs only these, so readiness depends on them
	// alone. Neither page renders upstream data on the server.
	const ESSENTIAL_PAGES = [SAVED_LIBRARY_PATH, READER_SHELL_PATH];
	// Browsing pages backed by Elasticsearch or Comic Vine. They are saved on a
	// best-effort basis and an upstream outage never blocks readiness.
	const OPTIONAL_PAGES = ["/", "/new", "/series", "/search"];
	const STATIC_ASSETS = [
		"/manifest.webmanifest",
		"/favicon.svg",
		"/logo.svg",
		"/pwa/icon-180.png",
		"/pwa/icon-192.png",
		"/pwa/icon-512.png",
	];
	const AUTH_PATHS = ["/login", "/logout", "/oauth", "/api/auth"];
	const EXCLUDED_PATHS = ["/api", "/client-metadata.json"];
	const STATIC_PATH_PREFIXES = ["/_astro/", "/icons/", "/pwa/"];
	const STATIC_PATHS = ["/favicon.svg", "/logo.svg", "/manifest.webmanifest"];

	function hasPathPrefix(pathname, prefix) {
		return pathname === prefix || pathname.startsWith(`${prefix}/`);
	}

	function isAuthPath(pathname) {
		return AUTH_PATHS.some((path) => hasPathPrefix(pathname, path));
	}

	function isExcludedDocumentPath(pathname) {
		return (
			isAuthPath(pathname) ||
			EXCLUDED_PATHS.some((path) => hasPathPrefix(pathname, path))
		);
	}

	function isDocumentRequest(request) {
		if (request.method !== "GET") return false;
		if (request.mode === "navigate" || request.destination === "document") {
			return true;
		}
		return (request.headers.get("accept") || "").includes("text/html");
	}

	function isComicReaderPath(pathname) {
		return /^\/comic\/[^/]+\/read\/?$/.test(pathname);
	}

	/**
	 * The cached page to serve offline when `pathname` itself is not cached.
	 * Readers open the generic reader shell; an optional browsing page that was
	 * never saved opens the saved library, so launching the app offline still
	 * reaches downloads.
	 */
	function getDocumentFallbackPath(pathname) {
		if (isComicReaderPath(pathname)) return READER_SHELL_PATH;
		const page = pathname.replace(/(.)\/+$/, "$1");
		if (OPTIONAL_PAGES.includes(page)) return SAVED_LIBRARY_PATH;
		return pathname;
	}

	function isCacheableDocumentResponse(url, response) {
		const contentType = response.headers.get("content-type") || "";
		return (
			!isExcludedDocumentPath(url.pathname) &&
			response.status >= 200 &&
			response.status < 300 &&
			!response.redirected &&
			contentType.toLowerCase().includes("text/html")
		);
	}

	function isStaticAssetUrl(url) {
		return (
			STATIC_PATHS.includes(url.pathname) ||
			STATIC_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))
		);
	}

	function isStaticAssetRequest(request, url) {
		return request.method === "GET" && isStaticAssetUrl(url);
	}

	function isOfflineCoverRequest(request, url) {
		return (
			request.method === "GET" &&
			(url.pathname.startsWith("/covers/") ||
				/^\/offline\/comics\/[^/]+\/cover$/.test(url.pathname))
		);
	}

	function isCacheableAssetResponse(response) {
		return (
			response.status >= 200 && response.status < 300 && !response.redirected
		);
	}

	const ASSET_URL_PATTERNS = {
		attribute:
			/(?:src|href|component-url|renderer-url)\s*=\s*["']([^"'#]+)["']/gi,
		cssUrl: /url\(\s*["']?([^"')#]+)["']?\s*\)/gi,
		moduleImport: /(?:from\s*|import\s*\(\s*|import\s*)["']([^"'#]+)["']/gi,
	};

	/**
	 * Same-origin static assets referenced by a document, stylesheet or script.
	 * Scripts are only searched for module imports: minified code is full of
	 * look-alikes such as `[href="${t}"]` or `new URL(e.src,location.href)`.
	 */
	function extractStaticAssetUrls(source, baseUrl, contentType = "text/html") {
		const urls = new Set();
		const { attribute, cssUrl, moduleImport } = ASSET_URL_PATTERNS;
		const patterns = contentType.includes("javascript")
			? [moduleImport]
			: contentType.includes("text/css")
				? [cssUrl, moduleImport]
				: [attribute, cssUrl, moduleImport];

		for (const pattern of patterns) {
			for (const match of source.matchAll(pattern)) {
				// Template placeholders are built at runtime, not files to cache.
				if (match[1].includes("${")) continue;
				try {
					const url = new URL(match[1], baseUrl);
					if (url.origin === baseUrl.origin && isStaticAssetUrl(url)) {
						urls.add(url.href);
					}
				} catch {
					// Ignore malformed URLs in a document that is otherwise cacheable.
				}
			}
		}

		return [...urls];
	}

	root.ComicsPwaPolicy = Object.freeze({
		ESSENTIAL_PAGES,
		OPTIONAL_PAGES,
		READER_SHELL_PATH,
		STATIC_ASSETS,
		extractStaticAssetUrls,
		getDocumentFallbackPath,
		isAuthPath,
		isCacheableAssetResponse,
		isCacheableDocumentResponse,
		isComicReaderPath,
		isDocumentRequest,
		isExcludedDocumentPath,
		isOfflineCoverRequest,
		isStaticAssetRequest,
		isStaticAssetUrl,
	});
})(globalThis);
