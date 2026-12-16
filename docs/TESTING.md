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

# Run both projects with coverage
npm run test:coverage
```

The browser project needs Playwright's Chromium. Install it once with
`npx playwright install chromium-headless-shell` (CI installs it automatically).

## Coverage

`npm run test:coverage` runs `vitest run --coverage` with the `v8` provider
(`@vitest/coverage-v8`, pinned to the installed Vitest version). It prints a text table and writes
`coverage/index.html` and `coverage/coverage-summary.json` (git-ignored).

- **Scope**: every `src/**/*.{ts,tsx}` module, whether or not a test imports it, so untested files
  show up at 0%. Test files, fixtures (`mocks/` directories and `*.mock.ts(x)`) and `*.d.ts`
  declarations are excluded. Type-only modules are listed but have no statements, so they don't
  change the totals.
- **Not measured**: `.astro` pages/components (Vitest doesn't compile them) and the service worker
  in `public/` (`tests/pwa-worker.test.ts` evaluates it with `node:vm`, which v8 coverage doesn't
  attribute to the source file).
- **Projects**: the `node` and `browser` projects are merged into one report. Islands such as
  `ComicReader.tsx` are covered only by browser tests, so `--project node --coverage` reports them
  at 0% and a much lower total; use the full command for the real figure.
- **Thresholds**: none yet; the report is informational and PR CI runs `npm test`, not coverage.
  Add `coverage.thresholds` only from a measured run (round the totals down), and enforce them in
  CI at the same time so the floor is a real gate.

## Elasticsearch contract tests

Most datastore tests mock the Elasticsearch client, so they can't show whether an alias really
points at the right physical index or whether a query's totals match the documents. A small
contract suite in `tests/elastic/*.elastic.test.ts` checks that against a real, disposable
single-node Elasticsearch. It is **opt-in** and never part of `npm test`.

```bash
npm run test:elastic:up    # start Elasticsearch 8.19 in Docker on 127.0.0.1:9250, wait until healthy
npm run test:elastic       # run the contract suite (vitest.elastic.config.ts)
npm run test:elastic:down  # stop it and discard all data
```

Safety rails live in `tests/elastic/endpoint.ts` and `tests/elastic/setup.ts`:

- Only `ELASTIC_TEST_URL` is read (default `http://127.0.0.1:9250`), never `ELASTIC_URL`.
  Anything but a credential-free loopback URL is refused before any request.
- The cluster must report `cluster_name: comics-contract-test`, which only the compose file sets,
  so a developer's own local cluster is refused too.
- The app client must end up targeting exactly that endpoint.
- Each test file creates indices under its own `contract-<time>-<random>-` prefix and deletes only
  those.

Known defects are pinned by a test that asserts the current symptom and names the issue that fixes
it (currently #326, `keepOldIndex`). The fix makes that test fail, so it gets turned into the
regression for the fix.

CI runs the suite in `.github/workflows/elastic-contract.yml`, a separate workflow that is
triggered only by changes under `src/data/`, `src/lib/`, the suite, or its config. The regular PR
checks stay independent of Docker and Elasticsearch.

To add a migration regression, put a `*.elastic.test.ts` file in `tests/elastic/`. Create indices
through `contractIndices().name(...)` and call `cleanup()` in an `afterEach`/`afterAll`.

## Browser journeys

`npm run test:e2e` runs a few end-to-end smoke journeys (`tests/e2e/*.e2e.ts`) against the
**production build**. It uses its own config (`vitest.e2e.config.ts`), so `npm test` never runs it.
CI runs it after the production build in the "Type check and build" job.

```bash
npm run build
npx playwright install chromium webkit   # once
npm run test:e2e
```

- **What they cover**:
  - Homepage controls still work after a ClientRouter navigation away and back.
  - In Chromium and WebKit, a downloaded comic is opened, resumes at the server's page, and its
    progress is saved. It is then reloaded offline through the registered service worker, from
    real Cache Storage and IndexedDB, and resumes at the page read offline. That progress syncs
    once the browser is back online.
- **Isolation**:
  - `tests/e2e/upstreams.ts` starts in-memory Elasticsearch and Mylar fakes on ephemeral ports.
    Mylar serves a generated CBZ.
  - The app server's Elasticsearch and Mylar URLs point at those fakes.
  - The app server is started with `node --import tests/e2e/isolate-upstreams.mjs`. That preload
    answers Comic Vine with an empty result and refuses, and logs, any other non-local `fetch`. It
    only guards `fetch`; clients that open their own sockets, like the Elasticsearch transport,
    stay isolated only because their URLs point at the fakes.
  - Astro inlines `.env*` values into the server build, and those take precedence over the
    runtime overrides. The suite therefore checks the bundled `src/lib/env.ts` in `dist/server` and
    refuses to start if any upstream setting is embedded. Build without them, as CI does.
  - The suite fails if a fake receives a request it doesn't handle, or if anything was blocked.
- **Cleanup**: each journey closes its own browser context. The suite stops the browsers, the app
  server and the fakes in `afterAll`.
- **WebKit**: runs the same reader journey as Chromium. A WebKit-only failure fails the suite; nothing is skipped.
- Keep this suite small. Component and policy logic belongs in the unit and browser projects.

## Test discovery

`vitest.config.ts` defines two projects, and each discovered file runs in exactly one of them:

| Project   | Environment         | Includes                                 |
| --------- | ------------------- | ---------------------------------------- |
| `node`    | Node                | `{src,tests}/**/*.test.ts`               |
| `browser` | Chromium (headless) | `{src,tests}/**/*.browser.test.{ts,tsx}` |

`*.browser.test.*` files are excluded from the `node` project, so they run only in the browser
project. `*.elastic.test.ts` files are excluded from both and run only with `npm run test:elastic`.
The browser project runs the Tailwind Vite plugin, so a browser test can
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
