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

`vitest.config.ts` defines two projects. Every test file belongs to exactly one:

| Project   | Environment         | Includes                                      |
| --------- | ------------------- | --------------------------------------------- |
| `node`    | Node                | `src/**/*.test.ts`, `tests/**/*.test.ts`      |
| `browser` | Chromium (headless) | `src/**/*.browser.test.{ts,tsx}`              |

Files named `*.browser.test.*` are excluded from the `node` project wherever they live, so they only
run in the browser project. Tests outside `src/` and `tests/` are not discovered.

## Test organization

- **Test runner**: Vitest
- **Location**: Colocate tests as `*.test.ts` next to the module under test. Use `*.browser.test.ts(x)`
  for tests that need a real DOM/browser APIs.
- **Root-level `tests/`**: Suites that exercise files outside `src/`, such as the service worker in
  `public/` (`tests/pwa-worker.test.ts`). These run in the `node` project.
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
