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
`src/lib/requiredFonts.ts`) instead of shipping fallback fonts.

### Previewing the production build

`npm run preview` runs the standalone Node server that `npm run build` writes
(`node ./dist/server/entry.mjs`), the same entrypoint the Docker image starts. Unlike
`npm run dev`, it has no hot reload and serves only what was last built, so run
`npm run build` first and again after any change.

```bash
npm run build
npm run preview
```

Configuration comes from `.env.local` (git-ignored), which the preview loads if it exists,
or from the shell environment:

| Variable                     | Needed for preview                                                                                |
| :--------------------------- | :------------------------------------------------------------------------------------------------ |
| `PUBLIC_URL`                 | Yes. Use `http://localhost:4321` so login runs as a local OAuth client (see [Auth](docs/AUTH.md)) |
| `AUTH_ALLOWED_DID`           | Yes. The DID allowed to log in; protected pages return `500` without it                           |
| `ELASTIC_API_KEY`            | Yes. Login and library pages return `500` without it. `ELASTIC_URL` overrides the default cluster |
| `MYLAR_URL`, `MYLAR_API_KEY` | For adding series and downloading covers                                                          |
| `COMICVINE_API_KEY`          | For `/new` and issue lookups that fall back to Comic Vine                                         |
| `COVERS_DIR`                 | Optional. Cover cache directory, default `data/covers`                                            |
| `AUTH_SESSION_SECRET`        | Optional on `http://localhost` / `http://127.0.0.1`; required on any other `PUBLIC_URL`           |
| `PORT`, `HOST`               | Optional. Listen port (default `4321`) and host (default `localhost`)                             |

Notes:

- `DEV_BYPASS_AUTH` only works on the dev server. The preview requires a real login.
- Astro inlines values from `.env*` files into the build, and those win over the runtime
  environment. After changing `.env.local`, rebuild before previewing.
- If you change `PORT`, set `PUBLIC_URL` to the same origin.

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
