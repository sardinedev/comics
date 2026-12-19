# Comics

An Astro server-side rendered (SSR) application for browsing and managing a personal comics library. Features a clean UI built with Astro components and Preact islands for interactivity, styled using Tailwind CSS.

## Overview

This app helps you:

- Browse your personal comics library
- Track series and issues from Mylar
- View weekly new releases from Comic Vine
- Manage cover images locally

## Tech Stack

- **Framework**: Astro 5 SSR with Node adapter
- **UI**: Astro components + Preact islands for interactivity
- **Styling**: Tailwind CSS 4
- **State**: Nanostores for client-side state management
- **Testing**: Vitest
- **Language**: TypeScript

## Commands

All commands are run from the root of the project:

| Command              | Action                                                       |
| :------------------- | :----------------------------------------------------------- |
| `npm install`        | Install dependencies                                         |
| `npm run dev`        | Start the Astro dev server (hot reload) at `localhost:4321`  |
| `npm run build`      | Build the Node server and sync script to `./dist/`           |
| `npm run preview`    | Run the built Node server from `./dist/` at `localhost:4321` |
| `npm run type:check` | Type-check TS and `.astro` files (tsc)                       |
| `npx vitest run`     | Run tests                                                    |

`npm run build` needs no app secrets, but it downloads the Google Fonts configured in
`astro.config.mjs` from `fonts.google.com` (metadata), `fonts.googleapis.com` (CSS) and
`fonts.gstatic.com` (font files). If a family can't be fetched, the build fails (see
`src/lib/requiredFonts.ts`) instead of shipping fallback fonts. Astro itself only logs a
warning when the font provider is unreachable (it would ship metric fallbacks), so the
integration turns that into a build failure. To reproduce offline:

```bash
echo 'globalThis.fetch = async () => { throw new TypeError("offline"); };' > /tmp/nofetch.mjs
rm -rf node_modules/.astro/fonts
NODE_OPTIONS="--import /tmp/nofetch.mjs" npm run build   # exits 1: "No font files were resolved for Newsreader, Inter"
```

### Previewing the production build

`npm run preview` runs the standalone Node server that `npm run build` writes, the same
entrypoint the Docker image starts. Unlike `npm run dev`, it has no hot reload and serves
only what was last built:

```bash
npm run build
npm run preview
```

It reads configuration from `.env.local` (git-ignored) if present, or from the shell
environment. It needs at least:

- `PUBLIC_URL=http://localhost:4321` (the same origin as `PORT`, if you change it), so login
  runs as a local OAuth client.
- `AUTH_ALLOWED_DID`, the DID allowed to log in.
- `ELASTIC_API_KEY`. Login and library pages return `500` without it.
- `HOST=127.0.0.1`. Login redirects back to `http://127.0.0.1:<port>/oauth/callback`, and the
  default `localhost` can bind IPv6 only (as on macOS), leaving `127.0.0.1` unanswered.

Mylar and Comic Vine keys are only needed for the features that call them. `ELASTIC_URL`
overrides the default cluster, `COVERS_DIR` the cover cache (default `data/covers`), and
`PORT` the listen port (default `4321`). See
[Auth](docs/AUTH.md#environment-variables) and [Data Sources](docs/DATA_SOURCES.md) for the
rest.

Notes:

- `DEV_BYPASS_AUTH` only works on the dev server. The preview requires a real login.
- Astro inlines values from `.env*` files into the build, and those win over the runtime
  environment. After changing `.env.local`, rebuild before previewing.

## Project Structure

```text
/
├── data/
│   └── covers/              # Local cover image cache
├── docs/                    # Project documentation
├── public/                  # Static assets
│   └── icons/
└── src/
    ├── components/          # Astro components + Preact islands
    ├── data/               # Data layer (API clients, models)
    │   ├── comicvine/      # Comic Vine API client
    │   ├── elastic/        # Elasticsearch client & models
    │   └── mylar/          # Mylar API client
    ├── layouts/            # Page layouts
    ├── pages/              # Astro pages & API routes
    ├── stores/             # Nanostores for client state
    ├── styles/             # Global CSS
    └── util/               # Utilities & helpers
```

## Documentation

Detailed documentation is available in the `docs/` folder:

- [Conventions](docs/CONVENTIONS.md) - Coding standards and patterns
- [Data Sources](docs/DATA_SOURCES.md) - API integrations (Mylar, Comic Vine, Elasticsearch)
- [Cover Images](docs/COVER_IMAGES.md) - Cover caching and serving
- [Testing](docs/TESTING.md) - Testing approach
- [Hosting](docs/HOSTING.md) - Deployment and infrastructure

## Requirements

- Node.js 26.15.1 (see `.nvmrc`)
- Elasticsearch instance
- Mylar instance
- Comic Vine API key
