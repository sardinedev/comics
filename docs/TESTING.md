# Testing

This project uses Vitest for unit testing.

## Running tests

```bash
# Run all tests (both projects below)
npm test

# Run tests in watch mode
npx vitest

# Run a single project
npx vitest run --project node
npx vitest run --project browser

# Run tests with coverage
npx vitest run --coverage
```

The browser project needs Playwright's Chromium. Install it once with
`npx playwright install chromium-headless-shell` (CI installs it automatically).

## Test discovery

`vitest.config.ts` defines two projects, and each discovered file runs in exactly one of them:

| Project   | Environment         | Includes                                 |
| --------- | ------------------- | ---------------------------------------- |
| `node`    | Node                | `{src,tests}/**/*.test.ts`               |
| `browser` | Chromium (headless) | `{src,tests}/**/*.browser.test.{ts,tsx}` |

`*.browser.test.*` files are excluded from the `node` project, so they run only in the browser
project. The browser project runs the Tailwind Vite plugin, so a browser test can
`import "../../styles/global.css"` (relative to its folder) and assert real computed styles such as
focus rings, opacity or layout. `ComicReader.browser.test.tsx` does this and uses `page.viewport()` to
check mobile and desktop sizes. Files outside `src/` and `tests/`, and other extensions (such as a non-browser
`*.test.tsx`), are not discovered.

## Test organization

- **Test runner**: Vitest
- **Location**: Colocate tests as `*.test.ts` next to the module under test. Use `*.browser.test.ts(x)`
  for tests that need a real DOM/browser APIs.
- **Root-level `tests/`**: Suites that exercise files outside `src/`, such as the service worker in
  `public/` (`tests/pwa-worker.test.ts`).
- **Mocks**: Upstream fixtures go in `src/util/mocks/`

## Writing tests

Tests should be placed next to the code they're testing with a `.test.ts` extension. For example:

```
src/util/formatter.ts
src/util/formatter.test.ts
```

### Mock data

Mock data for external APIs (Mylar, Comic Vine) should be placed in `src/util/mocks/` for reuse across tests.

Existing mocks:

- `comicvineIssues.mock.ts`: Sample Comic Vine issue data
- `comicvineVolume.mock.ts`: Sample Comic Vine volume data

## Current test coverage

Test files in the codebase:

- `src/data/comicvine/comicvine.test.ts`
- `src/data/elastic/elastic.test.ts`
- `src/util/formatter.test.ts`
