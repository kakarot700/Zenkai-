# Downloads

How the Download button saves an episode, and what it deliberately does not do.

## The rule

A browser can only write a file it is allowed to **read**. That single fact decides everything here:

| Case | What works |
| --- | --- |
| A stream the app is permitted to fetch (CORS open) | segment-by-segment download → one file on disk |
| A player page on someone else's origin | nothing: an `<a download>` there is ignored and the click just navigates |
| A "download site" that gates files behind an account | nothing we control — and not something worth sending anyone to |

## What we do instead: the player's own stream

MegaPlay publishes its source through endpoints that answer with `Access-Control-Allow-Origin: *`, so the browser can read them directly. `src/lib/megaplay.ts` walks the chain:

```
1. GET  <host>/stream/mal/<id>/<ep>/<lang>      → HTML, #megaplay-player[data-id]
2. GET  <host>/videojs/stream/getSources?id=…   → { enc }
3. AES-256-CBC decrypt `enc` with the key/IV the player's own bundle carries
   (DOMAINS_ENC_KEY / DOMAINS_ENC_IV in /lib/app.main.js)  → master.m3u8
```

The payload is the player's own obfuscation, and the passphrase is in its public JavaScript: `keysFromBundle()` reads it from the live bundle each time, and a built-in pair is used as a fallback if that read fails (the pair is what the bundle ships today; `padKey` zero-pads the 16-byte passphrase into a 32-byte key).

`src/lib/hls.ts` is just enough HLS to save a file: master → variant (`pickVariant`, capped at 720p for phones; if nothing is under the cap the smallest rendition is used) → media playlist with segments, `EXT-X-KEY` in both `AES-128` and `NONE` states, `EXT-X-MAP` init segments, and relative URL resolution.

`src/lib/episodeDownload.ts` pulls it together: fetch the init segment, then each segment in order (decrypting `AES-128` segments with WebCrypto when the playlist asks for it), concatenate, restate as MP4, and hand the result back as files named `Otaku - <Title> - E03 (SUB).mp4` (+ `.vtt`) with stage-by-stage progress. Aborting stops the loop and saves nothing.

## MP4, subtitles, sub/dub and clips

The sheet is modelled on Anikoto's download sheet, minus the download sites:

- **Audio.** **SUB** / **DUB** are separate embeds, so switching the toggle switches the whole
  pipeline; a track whose players can't be read is disabled rather than offered and then refused.
- **Quality.** The sheet reads the master playlist on open (`probeMedia`) and lists its renditions —
  `1080p`, `720p`, `360p`, best first, one row per height even when the master carries several encodes
  of the same resolution. **Auto — best up to 720p** is the default, because a 1080p episode is a
  few-hundred-MB in-memory assembly on a phone. A chosen height is passed to `loadMedia` as `height`
  (`variantAtHeight`), so exactly that rendition is fetched; a height the master doesn't offer lands
  on the best one under it. The ready panel repeats the rendition that was actually saved.
- **Subtitles.** The sheet resolves the stream on open and lists the player's own WebVTT tracks in a
  **Subtitles** select (`No subtitles` is always first). A subtitled download defaults to the English
  track; the file is saved next to the video under the same basename, which is what VLC, MX Player and
  mpv look for when they auto-load a sidecar. A missing subtitle file never loses the video.
- **Clips.** **Length → Clip** opens the window, immediately on a savable 0:00–1:00 (or the whole
  episode, if it is shorter). The window is chosen two ways at once, and they are the same numbers
  (`src/lib/clip.ts`):
  - **Scroll** — a two-thumb timeline (`ClipPicker`) whose right end is the episode's real length:
    the sheet reads only the media playlist on open (`loadMedia` + `totalDuration`) to learn it, so no
    segments are downloaded just to draw the scale. If the player won't say, the timeline still works
    and is labelled *length unknown — drag or type*.
  - **Write** — the `From` / `To` fields take `1:30`, `01:02:03` or plain seconds; a typo keeps its
    text and says what the window actually is, rather than snapping silently. Quick windows
    (**First 30s**, **First minute**, **Last minute**) cover the usual cases in one tap.

  `sliceSegments()` (in `hls.ts`) keeps the segments that overlap the window, so the cut lands on a
  segment boundary and can start a second or two early — the sheet says so. Cue times in the sidecar
  `.vtt` are shifted by the clip's real start (`shiftVtt`), and cues that fell before the cut are
  dropped, so subtitles still line up. Clip files are named `… - clip.mp4`, and the transmux rebases
  the clip's timestamps to zero (`keepOriginalTimestamps` stays off) so the video starts where the
  subtitle does.
- **Format.** `src/lib/remux.ts` restates the joined transport stream with `mux.js` (loaded on demand,
  ~116 KB). mux.js writes a *fragmented* MP4 whose `mvhd`/`mdhd` durations are "unknown"
  (`0xFFFFFFFF`) — VLC and browsers play that, but a phone's gallery asks the container how long the
  file is, gets nothing, and refuses to open it. `src/lib/progressive.ts` therefore rebuilds the same
  samples as an ordinary indexed MP4: one `moov` with real `stbl` tables (`stts`, `ctts`, `stss`,
  `stsc`, `stsz`, `stco`) and a single `mdat`, samples copied byte for byte, no re-encode, no quality
  loss, track durations filled in from the samples themselves. An fMP4 playlist (`EXT-X-MAP`) is
  rebuilt the same way. If either step produces nothing usable the result keeps the fragmented MP4,
  and if the transmux itself fails it stays MPEG-TS (`.ts`) — the sheet labels what was saved rather
  than failing a download that did work.

Assembling and saving are separate on purpose. `saveEpisode` returns the finished blob; the sheet
shows **File ready · 214 MB** with a real `<a download>` link and a **Share / Save to…** button. An
automatic click fired after minutes of downloading has no user activation left, so mobile engines and
in-app browsers drop it silently — the progress completes and no file appears. Tapping a control keeps
the activation, and `saveWithGesture` tries the share sheet first (where "Save to Files" lives) before
the download manager. A long-press on the link offers "Save link" as the last resort.

Nothing in this path visits a download site, so there is no login wall and no ad interstitial between the tap and the file.

## Every connection is different

A fast connection and a slow one should not be handed the same download. Nothing here can
invent bandwidth, so the work is to spend what each phone has on the smallest file that is
still worth watching, and to stop wasting requests.

**The rendition follows the link.** Chrome on Android will say roughly what the connection is
(`navigator.connection`: `effectiveType`, `downlink`, `rtt`, `saveData`; Firefox and Safari say
nothing). The sheet starts on the rendition that fits — 360p under 1 Mbps or with data-saver on,
480p under 3, 720p under 10, the best above that — and shows what it will cost:

> 480p picked for your 3G-speed connection — change it above any time.
> About 96 MB for 23:40 at 480p, roughly 6:12 on this connection.

Touching the select makes it the person's choice instead. With no hint at all the middle of the
master's range is used, which is the only assumption safe to make.

**The pool follows the measurement.** A fixed number of requests is wrong in both directions:
too few leaves a high-latency link idle, too many queue behind each other on a congested one.
`SpeedTuner` starts at six, measures bytes per second over a window (or six finished segments,
so short downloads decide too), and climbs by two while more parallelism keeps paying; if
throughput drops by more than 15% it halves immediately and remembers that level as the ceiling.
Measured against a simulated link, forty 200 KB segments:

| link | fixed 3 | fixed 8 | adaptive |
| --- | --- | --- | --- |
| 120 ms latency per request | 1,722 ms | 616 ms | **857 ms** |
| 8 Mbps shared (bandwidth-bound) | 8,222 ms | 8,198 ms | 8,233 ms |
| 8 Mbps, stops improving past 4 requests | 8,205 ms (at 4) | 16,427 ms | **11,117 ms** |

So it is about twice as fast as a small fixed pool on a latency-bound link, no slower on a
bandwidth-bound one, and recovers most of a congested one instead of walking into it.

**A dropped request costs a segment, not the episode.** Each segment gets three attempts with a
jittered 250 ms → 500 ms backoff, and a failed key fetch is not cached as a failure. A phone that
loses its cell for a second at the 200th segment should not start over.

**Which button is faster depends on the link.** The native download goes CDN → function → phone
and survives the page being closed. The in-tab build goes CDN → phone directly over several
connections, which on a slow link is often quicker but needs the tab. The sheet says so when the
connection is under 3 Mbps, instead of pretending one answer is universal.

## Handing it to the browser

Building the file in the page has two hard limits: the tab must stay open, and the phone holds the
whole episode in memory. So the sheet's main action is now a **link** — `/api/episode?u=<media
playlist>&name=…&from=…&to=…` — and the function behind it does the assembling:

- it fetches the segments **server to server** (no CORS, twelve in flight instead of the browser's
  six per host) and builds the same indexed MP4 through the same `src/lib` code;
- it answers with `Content-Disposition: attachment` and a `Content-Length`, so **Chrome's own download
  manager owns the transfer**: its progress, its "download complete" notification, and it keeps going
  when the page is closed;
- the phone does no work at all, and nothing is held in its memory.

Vercel's 4.5 MB response cap does not apply to streamed responses, and a Hobby function may run for
300 s with 2 GB — both are checked against the official limits page (`docs` link in the notes). The
function refuses to build more than 700 MB in one go (`maxBytes`) and says to pick a lower quality
instead of dying half way.

Availability is probed (`/api/episode?probe=1`) before the button is offered: on a static host the
URL answers with the app's own HTML, which would download as a broken file, so the sheet silently
falls back to the in-page builder. The link carries **no `download` attribute** on purpose — success
is signalled by the server's `Content-Disposition`, so a failure reads as a message in the browser
rather than being saved as a file called `Error`.

The sidecar subtitle is a second, small, native download (`…&only=vtt`), shifted for a clip like the
in-page one.

## Speed

Three things decide how long a save takes, and only one of them is bandwidth:

1. **Segments are fetched in parallel.** The loop used to await one segment before asking for the
   next, so the download took as long as the *sum of the latencies* plus the bytes. Segments are
   independent files — the playlist decides the order, not the network — so a pool of six
   (`SEGMENT_CONCURRENCY`) keeps the pipe full and still writes into the file by playlist index.
   Measured here against a simulated 120 ms-per-request network, 40 segments:

   | requests in flight | wall clock |
   | --- | --- |
   | 1 (before) | 4,886 ms |
   | 3 | 1,721 ms |
   | 6 (default) | 851 ms |

   Six matches what browsers will open per host over HTTP/1.1, so it is fast without tripping
   throttling. An AES-128 key is fetched once (`Map<uri, Promise>`) no matter how many segments need
   it at the same time.
2. **The player is not asked twice.** The sheet already probes the stream for its qualities and length
   when it opens; that probe now hands `saveEpisode` the media playlist URL (`mediaUrl`), so a save
   starts at the segments instead of re-reading the embed page, the AJAX-gated source payload (usually
   through the relay) and the master. That is three or four round trips removed from the front of
   every download.
3. **A host that already refused is relayed directly.** The first direct read of a gated CDN fails
   (CORS), and the transport now remembers that host, so every later segment goes straight through
   `/api/media` instead of sending a doomed request first. For a 240-segment episode that is 240 fewer
   round trips.
4. **The transmux runs during the download, not after it.** `createMp4Sink()` is fed the segments as
   they arrive, in playlist order, so mux.js works while the network is busy instead of after the last
   byte — the "Building the file…" stage is left with only the final index rebuild, which cannot start
   earlier because the sample tables need every sample. Measured on a 6-minute 720p episode (126.8 MB):
   `push` 724 ms (now hidden behind the network), `finish` 618 ms (unavoidable tail), and the whole
   save 3.29 s → 2.96 s against a 2 s simulated network.
5. **Or the server does it.** The `api/episode.ts` path fetches twelve segments at a time server-side
   and returns one file, so the phone's ceiling (six per host) does not apply and its CPU is idle.
6. **What is left is bandwidth.** A 24-minute 720p episode is 250–500 MB; at 3 MB/s that is one to
   three minutes no matter what the code does. So the sheet now says what it costs *before* the tap —
   "About 210 MB for 23:40 at 720p. Lower the quality for a quicker download." — and while downloading
   shows MB/s and the time left next to the percentage. Six requests in flight is the browser's
   per-host limit over HTTP/1.1; a clip sidesteps the problem by never fetching the rest of the episode.

## When the CDN refuses the page

`src/lib/transport.ts` tries every request twice — straight from the page, then through
`/api/media?u=…`, a same-origin relay (`api/media.ts`) that fetches server-to-server, adding the
`Referer: https://megaplay.buzz/` the CDNs expect. The relay is deliberately narrow: GET/HEAD only,
https only, private and link-local addresses refused, and only HTML bodies turned away (error pages and
single-page fallbacks) — everything else passes, because CDNs label real segments as
`image/jpeg`/`text/css` and the source endpoint itself answers `application/json`. 48 MB per
response.

The player's source endpoint is AJAX-gated: it answers `403` unless the request comes from its own
page (`Referer`/`Origin`) and carries `X-Requested-With: XMLHttpRequest`. A browser can send the last
of those but never the first two, so `megaplay.ts` marks `getSources` as relay-first in the transport,
and `api/media.ts` sends all three headers on the app's behalf.

The relay is a deployment requirement. If the site is published as static files only, the platform
answers `/api/media` with the app's own HTML; the transport recognises that and reports *"the relay
isn't deployed"* rather than pretending the bytes arrived.

The relay call is made with `credentials: "same-origin"` on purpose: a protected deployment
(any Vercel *preview* URL) redirects an unauthenticated `/api/*` request to a sign-in page on another
origin, which a browser reports as `TypeError: Failed to fetch` rather than an HTTP status. With the
session cookie the request is served normally. When the relay still never answers, a `HEAD`-style
probe with `redirect: "manual"` classifies it — sign-in redirect, not deployed, or unreachable — and
that classification goes into the panel.

Every attempt is recorded (`via direct` / `via site`, status or error). If a save fails, the sheet
shows **What was tried (n)** with a **Copy diagnostics** button — the exact URL, path and status for
each step, so a failure can be reported instead of guessed at.

## What is still honest

- **Format.** A plain indexed MP4 is the norm (real duration, `moov` before `mdat`, so it streams and seeks); MPEG-TS is the fallback for segments `mux.js` cannot restate, and the ready panel says which it got.
- **Clip edges.** The cut is snapped outward to segment boundaries (usually 2–6 s), because HLS segments are the smallest unit that can be decoded without a full re-encode. Real frame-accurate cutting needs ffmpeg; that is the one Anikoto feature this cannot copy exactly.
- **Size.** The file is assembled in memory, so the sheet caps the rendition and says so; the rebuild writes into one allocation rather than concatenating twice, which keeps the peak at roughly two copies of the episode. A cancelled or failed fetch saves nothing.
- **Refusal.** If the player won't hand over its stream (no `data-id`, a 403 from the CDN, an undecryptable payload after both key sources), the sheet says *"This player won't hand over its stream to the app"* and offers a retry — it never silently redirects somewhere else.
- **Players.** The stream sources are still listed underneath as **Open** / **Copy** links, and **Save** only where `canSaveDirectly()` is true (same origin or a CORS-friendly file host, via `saveUrl`).

## Where a first-class save also happens

The five clips in `src/lib/movies.ts` are ordinary MP4s on `raw.githubusercontent.com`, so `/play/:movieId` has a **Download** action that fetches and saves the file with progress — the same `saveBlob`, with bytes the browser is allowed to read.

## Entry points

- Watch page → **Playback options → Download episode**
- `/watch/:id/:ep?download=1` (the parameter is stripped when the sheet closes)
- Series page → **Download** pill, which goes to the episode that would play

## Tests

- `tests/unit/megaplay.test.ts` — embed → `data-id`, url-safe base64, key padding, keys read from the bundle, and a **real captured encrypted payload** decrypting to its playlist; refusal paths.
- `tests/unit/hls.test.ts` — master ordering, rendition cap, choosing an exact height (and the fallback under it), segment order, key lifetime, init segment, relative URLs, segment start times and the clip slice (windows, boundaries, ranges past the end).
- `tests/unit/subtitles.test.ts` — track preference, and `shiftVtt` for a whole episode, a clip, and a cut past the end.
- `tests/unit/downloadSheet.test.ts` (speed cases) — the rate and the time left are pure functions (`src/lib/progress.ts`), so "60 of 240 segments · 50.0 MB downloaded · 2.5 MB/s · ~1:30 left" is asserted directly, including the early state where a rate would be a lie.
- `tests/unit/downloadSheet.test.ts` (clip cases) — clock round-trips, `boundWindow` keeping a window ordered and inside the episode, and the picker's markup: two sliders scaled to the real length, fields that agree with the thumbs, quick windows.
- `tests/unit/network.test.ts` — the connection logic: no hint is not assumed to be anything, data-saver outranks the speed class, the suggested rendition, the tuner's climb / ceiling / halving, and retry spacing.
- `tests/unit/episodeApi.test.ts` — the endpoint: probe, attachment headers and `Content-Length`, a clip window fetching only its own segment, the playlist-only guard (http, localhost, non-m3u8 all refused), and a refusing upstream answered with 502 instead of a half-built file.
- `tests/unit/remux.test.ts` — a real captured MPEG-TS segment becoming an `ftyp`-leading MP4, and garbage returning `null` so the caller keeps the `.ts`.
- `tests/unit/progressive.test.ts` — the rebuilt file is `ftyp`/`moov`/`mdat` with no `moof`, states a real duration in milliseconds, carries the full `stbl` tables, and its `mdat` is exactly the sum of the samples the tables list.
- `tests/unit/episodeDownload.test.ts` — the whole chain against a fake player: segment order, progress, the `.mp4` name and type, a real segment transmuxed end to end, the quality probe (one option per height, best first) and fetching exactly the chosen rendition, a clip window fetching only its own segments, subtitle sidecars (shifted for a clip, dropped cue and all), a missing subtitle not losing the video, master narrowing, refusal with nothing saved, abort without a partial file, and which hosts qualify.
- `tests/unit/transport.test.ts` — direct-then-relay order, CORS-style network failures, both paths failing, writes never relayed, and a static fallback page recognised as a missing relay.
- `tests/unit/mediaApi.test.ts` — the relay's address guards, upstream headers, byte/text passthrough, refusal statuses, and method limits.
- `tests/unit/download.test.ts` — filenames, host labelling, the save allowlist, progress reporting.
- `tests/unit/downloadSheet.test.ts` — the sheet rendered for real (server-side markup): the action exists before any verdict, SUB/DUB and clip controls are present with the time fields hidden until a clip is asked for, `parseClock` reads every accepted clock shape, players keep real links, and no save control appears for a cross-origin player.
- `tests/browser/download.spec.ts` — end to end with the player intercepted: tapping Download produces a `.mp4` (or `.ts`) ready-panel link named for the episode, and the players stay links.

Verified live while building this: the embed page and both source endpoints send `Access-Control-Allow-Origin: *`; the live `enc` payload decrypts to a master playlist with the bundle's key; a mismatched episode returns `404`. Not verified here: the browser specs need a Chromium this sandbox could not install, and whether the CDN serves segments to a third-party origin — if it refuses, the sheet reports it rather than pretending.
