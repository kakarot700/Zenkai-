# Zenkai

Zenkai is an anime discovery and streaming app with a React web/PWA client,
Capacitor Android app, account-backed library sync, native downloads, and a
browser-side remuxer. It talks to the AniList catalogue and several third-party
players, while keeping provider failures distinct from providers that have not
answered yet.

## Android release

- **Current release:** v1.4.2 (versionCode 9)
- **Download page:** <https://zenkai.devs.surf>
- **Direct APK:** <https://zenkai.devs.surf/downloads/zenkai-1.4.2.apk>
- **Live release manifest:** <https://zenkai.devs.surf/android-release.json>
- **Minimum Android version:** 7.0+
- **APK size:** 23,411,638 bytes
- **SHA-256:** `7423973628fcbe4e9f7fb9f647b64b7ccb7d768849fb043ef1512d72e685c870`

Version 1.4.2 uses the same signing identity as v1.4.0 and v1.4.1 and can
update them in place. The signing identity changed between v1.3.0 and v1.4.0,
so installations on v1.3.0 must be reinstalled before moving to a newer build.

```bash
npm ci
npm run dev        # http://localhost:5173
```

Nothing is required to boot: every environment variable has a working default
(see [`.env.example`](./.env.example)). `npm run dev` needs Node 20.19+ (see
[`.nvmrc`](./.nvmrc)).

## What it does

| Route | What it is |
| --- | --- |
| `/#/` | Browse and search the AniList catalogue |
| `/#/anime/:id` | Detail, cast, relations, tracking |
| `/#/watch/:id/:ep` | The episode player: source picker, subtitles, skip markers |
| `/#/play/:movieId` | A sample-clip player for the five bundled showcase titles |
| `/#/schedule` | The week's airing schedule |
| `/#/mylist`, `/#/stats` | Local library and viewing statistics |
| `/#/downloads` | The download sheet — what can be saved, and what cannot |

## How it is built

```
src/
  lib/          the decisions: playlist parsing, byte ranges, remuxing,
                provider resolving, download planning. No React.
  server/       per-domain logic the UI calls: stream ranking, health probes,
                schedule windows, search.
  components/   presentation.
api/            Vercel functions: the relay endpoints and their guards.
tests/
  unit/         node:test, run against the real modules through `tsx`.
  browser/      Playwright, against the built app with the network intercepted.
```

Three constraints shape the design, and each has a document:

- **[`docs/players.md`](./docs/players.md)** — where episodes come from, how a
  source is chosen, and why silence is not failure.
- **[`docs/downloads.md`](./docs/downloads.md)** — a browser can only save a
  file it is allowed to read. Everything the download sheet does follows from
  that.
- **[`docs/liquid-glass.md`](./docs/liquid-glass.md)** — the visual language.

## Commands

| Command | What it runs |
| --- | --- |
| `npm run dev` | Vite dev server |
| `npm run build` | Production build into `dist/` |
| `npm run build:single` | One self-contained HTML file (`SINGLE_FILE=1`) |
| `npm run preview` | Serve `dist/` |
| `npm test` | Unit tests |
| `npm run test:e2e` | Build, then Playwright |
| `npm run typecheck` | `tsc` over `src/` and `api/` |
| `npm run typecheck:tests` | `tsc` over the tests, which the main config skips |
| `npm run typecheck:api` | `tsc` using NodeNext rules for Vercel's ESM functions |
| `npm run lint` | ESLint — hooks rules are the point |
| `npm run check` | All five gates, in order |
| `npm run bundle` | Assert the entry payload stays small (see below) |
| `npm run icons` | Regenerate the icons and the social card |

## The relay endpoints

`api/media.ts`, `api/episode.ts` and `api/source.ts` fetch other people's bytes
on the app's behalf, which makes them worth abusing. `src/server/guard.ts` holds
the two guards in front of all three: an origin policy (`ALLOWED_RELAY_ORIGINS`) and a
per-caller budget (`RELAY_RATE_LIMIT`, 60 s window). Both are configured there;
neither will be relaxed by accident, because a test asserts a private DNS
answer is refused *before* any fetch happens.

`api/health.ts` is what an uptime monitor should watch. It deliberately does
**not** call the streaming hosts: a check that depends on somebody else's uptime
reports their outage as yours.

## Bundling

`npm run build` emits a document plus one entry chunk; `hls.js` (≈580 kB) and
`mux.js` (≈115 kB) are behind dynamic imports, and posters are files rather than
base64. This is asserted by `scripts/bundle-report.mjs`, because the regression
is invisible otherwise — the app still works when everything is inlined, it is
just slow on the phones it is for.

## License

MIT — see [`LICENSE`](./LICENSE). The bundled sample clip is a two-second
generated fixture, and the posters are AniList cover art, used to identify the
titles they depict.
