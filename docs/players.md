# Playback sources, and what this app borrows from elsewhere

## Where the episodes come from

`src/server/stream.ts` is the whole list: ten engines, several of them served
under more than one domain or addressable by more than one catalogue id, which
is why a long list of entries is not a long list of options. Kuroko
(`kuroko.cc/embed/ani/{aniListId}/{ep}/{sub|dub}`) is AniList-keyed and its
embed route was checked against the live site for AniList id 21. VidNest serves
the same catalogue under `/anime/…` and `/animepahe/…`, so both are listed and
grouped as one row. XXIKU (`player.xxiku.com/embed/anime/{aniListId}/{ep}/{sub|dub}`,
plus a `/mal/` route, 62 servers with ping and one-tap failover, checked live for
AniList 16498) is the newest addition. `availableServers()` returns only the routes
that can play the episode being watched (right language, right id space), and
the picker shows one row per engine with the mirror it would use underneath.

`rankServers()` is the order the automatic choice walks:

1. the source already playing, while it still works — no hopping between episodes;
2. the fastest reachable source from an engine that has not failed this episode;
3. sources nobody has measured;
4. other mirrors of an engine that already failed — same house, wrong door;
5. sources the cross-origin ping could not reach. Last, but not never: a refused
   ping is not a refused episode.

A source is marked failed for exactly two reasons now: it posted an error, or
its document never loaded. Silence is *not* one of them any more — see
"The source stopped changing on its own" below, which is the fix for a player
that walked through every source while a good one was still arriving.

## Playing the file, not the page

Almost every provider here ships a *page*: a player with its own script, its own
ad slots and its own idea of what a tap means. Loading that page is what makes
ads, popups and redirects possible in the first place, and no amount of
sandboxing makes it pleasant — the attribute either breaks the player or lets
the ad through.

A few providers also document a JSON endpoint behind the page:

```
GET <host>/api/{mal|ani}/{id}/{ep}/{sub|dub}
  → { source: "https://…/master.m3u8", tracks: [{ file, label }], intro, outro }
```

That route turned out to be less than the docs suggested, and the checks are
worth recording because they decided the design:

| request | answer (checked against the live hosts) |
| --- | --- |
| `megaplay.buzz/api/mal/21/1/sub` | **404 page** — that host has no `/api/` route at all |
| `megavid.buzz/api/mal/21/1/sub` | `{"success":false,"code":403,"error":"forbidden"}` — the origin gate, working as documented |
| `megaplay.buzz/stream/mal/21/1/sub` | the player page, `<title>File 36396 - MegaPlay</title>`, carrying `data-id="36396"` |
| `megaplay.buzz/videojs/stream/getSources?id=36396` | **JSON, no headers, no key**: `{tracks:[…vtt…], intro, outro, server, enc:"…"}` |
| that `enc`, decrypted with the key its own bundle ships | `{"file":"https://g6erz.theforgottenchapter.org/…/master.m3u8"}` |

So the road that actually works is the page's own two-step: `data-id`, then
`getSources`, then decrypt — the same path the download pipeline has been using
all along, and the only one of the three that needs no origin allowance.
`NATIVE_SPECS` records it as `attempts: ["page"]`, with `["page", "api"]` for the
hosts that document both. `src/components/NativePlayer.tsx` plays the result in
this app's own `<video>`, and nothing from the provider is loaded at all.

What that buys, in order of importance:

- **No ads and no redirects, on those sources.** Not blocked — absent. There is
  no third-party document on screen to contain.
- **Availability is a fact, not a guess.** `{ ok: false, reason: "missing" }` is
  the provider saying it does not have the episode, and the app moves on in one
  request instead of twenty seconds of watching nothing.
- **Honest failure.** A dead stream is an `hls.js` error inside our own element,
  not an event we have to infer across an origin boundary.

One caveat measured here rather than assumed: from this network the resolved
CDN answered HTTP 500, and the provider's own page said *"Playback failed. Try a
VPN if playback isn't working. Your ISP may be blocking our servers. (Error Code:
232011)"*. The resolve steps above are proven; whether the media itself is
reachable depends on the network, which is why every direct attempt still falls
back to the page rather than failing the source.

If the CDN will not talk to a browser (no CORS), the same playlist is reloaded
through `/api/media`, which rewrites every URI inside it — variants, keys, init
segments — so the whole thing comes back through our own origin. Only when both
routes fail does that source fall back to its page.

Everything else still uses its page, and the frame is not sandboxed, on purpose.

## The source stopped changing on its own

Three things used to move the picture without being asked:

1. **late probe results.** Latency answers arrive a second or two *after* the
   frame has started loading. Re-ranking on arrival meant a server could be
   replaced mid-load by a marginally faster one. The choice is now latched per
   episode (`src/lib/sourceChoice.ts`): a decision, once made, is a decision.
   Ranking only decides the *first* pick.
2. **silence counted as failure.** A frame that loaded and posted nothing was
   failed after 20 s. But silence is also a slow network, a busy host, or an ad
   loading first. It is now a **hint** under the picture — "this source has
   loaded but nothing is playing yet", with one tap to move — instead of an
   automatic jump.
3. **unbounded failing over.** Each failure moved to the next source, so an
   episode that was nowhere walked the entire list at 20 s a hop. Automatic
   moves are now capped at `MAX_AUTO_FAILURES` (2) per episode; after that the
   app stops guessing and says so. The next move is the viewer's.

The two automatic moves that survive are the ones that are evidence: a document
that never fired `load`, and an error posted by the player itself.

## The frame is not sandboxed

The iframe carries no `sandbox` attribute, and that is a decision, not an
oversight.

It was sandboxed for a while — scripts, same-origin and forms allowed, popups,
top-level navigation, modals and downloads refused. On paper that is exactly
the right list, and the test suite agreed with it. In practice a lot of players
simply never started: hosts detect the attribute and refuse, and one of them
says so in its own documentation — "use an iframe without sandbox; detectable
restrictions block playback". Tuning it only moved the boundary: a strict
policy broke some sources, a loose one broke others, and the reload ladder
between the two spent the viewer's time to discover what the host already knew.

An empty episode is the worst thing this app can show. A popup is not. So the
attribute is gone, and the frame is held to account by what can still be
measured from outside it:

- **12 s to load** — the document must fire `load`.
- **20 s to play** — a source that reports signals must report playback, and a
  source that cannot must still have loaded a document.
- **the failure counter** — two failed attempts in a row and the episode moves
  to another engine by itself.

What is lost, honestly: a provider can now open a tab or navigate this page if
it is given a gesture. The browser's own popup blocker is the only thing
standing there, and it is weaker than the attribute was. If ads become the
bigger problem, the ladder is in the git history at `7b42c48` and `d64644c`;
bringing back one rung at a time, per source, is the way to do it again.

## Projects that were evaluated

| project | what it is | usable here? |
| --- | --- | --- |
| `LuckDay21/miru-web` | MIT Next.js UI. Its "multi-server fallback" is a `localStorage` preference over a **hardcoded** server list (`src/query/get-episode-servers.ts`), and its `/api/proxy` is the referer/origin hop this app already has in `api/media.ts`. | No code worth taking. Two ideas were taken anyway: the plain retry below, and the fallback ordering. |
| `anipy.stream` (PyPI `anipy-stream` 0.1.1) | MIT, alpha. FastAPI + **Selenium + undetected-chromedriver** scraping AnimePahe. The published wheel contains metadata only, no module code. | Not as a library: it needs a real Chrome, so it cannot run in a serverless function, and its ids are not MAL/AniList. Self-host it separately if wanted. |
| `Zayrix-bit/AnigoScraper` | Python Flask + `curl_cffi` scraper for anigo.to, **no licence file**, one 587-line script. | Only as a separately hosted service, and only with the author's permission — no licence means no copying. |
| `xhclintohn/Anime-Site` (ToxiNime) | TS, no licence; plays an anitaku.to embed. | The one reusable thing was a **technique**, not code: sandbox the frame without `allow-popups`. Tried, then removed — see above. |
| `player.smashy.stream` | Documented routes are TMDB/IMDB only: `/movie/{id}` and `/tv/{id}?s=&e=`. `/anime/16498` answers HTTP 500, and their own docs never claim an anime route. Anime would have to be mapped AniList→TMDB first. | Not added — the route the suggestion names does not exist. |
| `player.xxiku.com` | `/embed/anime/{aniListId}/{ep}/{sub\|dub}` and `/embed/anime/mal/{id}/{ep}/{sub\|dub}`, postMessage events, `?best=1`, `?auto=1`, `?server=ID`. Verified live: *Attack on Titan · EP 1*, 62 servers with host-side ping. | **Added.** It carries its own ads; the frame is unsandboxed so they can appear. Marked `signals: true` on the strength of its documented postMessage bus; if it turns out to post only server events, flip that flag and it will be judged by document load alone. |
| `megavid.buzz`, `megaplay.buzz` | Documented JSON route `/api/{mal\|ani}/{id}/{ep}/{sub\|dub}` → `{ source, tracks, intro, outro }`, cacheable 5 min, gated on "the calling site must be an allowed origin". Also documents the postMessage events (`time`, `complete`, `error`, `watching-log`). | **The native path.** Called server-side, played in our own `<video>`. |
| `miruro.su`, `animeez.live` | Destination sites, not embed providers: no documented iframe route, no API, no postMessage contract. | Not usable as a source. |
| `AnimePub/AniPub` | Does not exist (404). A similarly named repo, `AdnanDLuffy/AniPub`, is a Node.js site with one star and no licence. | No. |

## The plain retry

`fetchUpstream()` in `api/media.ts` sends the player's own headers first and, if
the host answers 401/403, sends the same request once more with no `Referer`, no
`Origin` and no XHR marker. Some CDNs hotlink-check only when the header is
present; the second attempt is one round trip and turns a dead source into a
segment. 404s are not retried — there, the referer was not the problem.
