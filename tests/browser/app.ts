import { test as base, expect, type Page, type Route } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";

const html = readFileSync("dist/index.html", "utf8");
const clip = readFileSync("tests/fixtures/clip.webm");
const image = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
export const show = (id = "can-1", name = "Fixture Series", aniListId = 40) => ({
  _id: id, name, malId: aniListId + 10, aniListId, thumbnail: image, score: 8, type: "TV", episodeCount: 3,
  availableEpisodesDetail: { sub: ["1", "2", "3"], dub: ["1", "2"], raw: [] }, genres: [], relatedShows: [],
});
export const media = (id = 40, title = "Fixture Series") => ({
  id, idMal: id + 10, title: { english: title, romaji: title }, format: "TV", coverImage: { large: image }, episodes: 3,
});
export const edges = (rows: object[]) => ({ shows: { edges: rows, pageInfo: { total: rows.length } } });
export const weekly = (slots: unknown[] = []) => ({ Page: { pageInfo: { hasNextPage: false }, airingSchedules: slots } });
export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
interface RequestData { query: string; variables: Record<string, any>; host: string }
interface Options {
  graphql?: (request: RequestData) => object | undefined | Promise<object | undefined>;
  reachable?: (url: URL) => boolean;
  markers?: () => Promise<object>;
  storage?: Record<string, unknown>;
  response?: (url: URL) => Parameters<Route["fulfill"]>[0] | undefined | Promise<Parameters<Route["fulfill"]>[0] | undefined>;
}
export const test = base.extend<{ app: (hash: string, options?: Options) => Promise<void> }>({
  app: async ({ page }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await use(async (hash, opts = {}) => {
      if (opts.storage) await page.addInitScript((values) => {
        if (window !== window.top || sessionStorage.getItem("seeded")) return;
        for (const [k, v] of Object.entries(values)) localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v));
        sessionStorage.setItem("seeded", "1");
      }, opts.storage);
      // Exercise real browser navigation, storage, iframe origins and media
      // events without depending on a live catalog or third-party player.
      await page.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin === "https://otaku.test" && url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
        if (url.origin === "https://otaku.test" && /^\/assets\/[\w.-]+\.(js|css|wasm|woff2)$/.test(url.pathname)) {
          const path = `dist${url.pathname}`;
          if (existsSync(path)) {
            const contentType = url.pathname.endsWith(".wasm")
              ? "application/wasm"
              : url.pathname.endsWith(".woff2")
                ? "font/woff2"
                : undefined;
            return route.fulfill(contentType ? { path, contentType } : { path });
          }
        }
        if (url.origin === "https://otaku.test" && /^\/weights\/[\w.-]+\.z4kw\.bin$/.test(url.pathname)) {
          const path = `dist${url.pathname}`;
          if (existsSync(path)) {
            return route.fulfill({ path, contentType: "application/octet-stream" });
          }
        }
        if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" } });
        const override = await opts.response?.(url);
        if (override) return route.fulfill(override);
        if (req.method() === "POST" && ["api.allanime.day", "graphql.anilist.co"].includes(url.hostname)) {
          const { query, variables = {} } = req.postDataJSON();
          let data: object | undefined;
          try { data = await opts.graphql?.({ query, variables, host: url.hostname }); }
          catch { return route.fulfill({ status: 503, body: "Unavailable" }); }
          if (!data) {
            if (query.includes("WeeklyAiringSchedule")) data = weekly();
            else if (query.includes("SeasonDirectory") || query.includes("UpcomingAnime")) data = { Page: { media: [], pageInfo: { hasNextPage: false } } };
            else if (query.includes("Media(")) data = { Media: media() };
            else if (query.includes("show(_id:")) data = { show: show(variables.id) };
            else if (query.includes("showsWithIds")) data = { showsWithIds: [] };
            else if (query.includes("episodeInfos")) data = { episodeInfos: Array.from({ length: variables.to - variables.from + 1 }, (_, i) => ({ episodeIdNum: variables.from + i, notes: `Fixture episode ${variables.from + i}`, description: `Synopsis ${variables.from + i}` })) };
            else if (query.includes("shows(")) data = edges([show()]);
            else data = { Page: { media: [] } };
          }
          return route.fulfill({ json: { data }, headers: { "access-control-allow-origin": "*" } });
        }
        // The player's own stream, served the way the real host serves it:
        // CORS-open, with the source payload encrypted exactly as it is live.
        if (url.hostname === "megaplay.buzz") {
          const cors = { "access-control-allow-origin": "*" };
          if (url.pathname === "/lib/app.main.js") {
            return route.fulfill({ contentType: "text/javascript", headers: cors,
              body: `const DOMAINS_ENC_KEY="i?LMTAx0Q6,:}50U",DOMAINS_ENC_IV="W0;27ToaUpl_P%'c";` });
          }
          if (url.pathname.endsWith("/getSources")) {
            return route.fulfill({ json: { enc: "wdeBruh3qqn_i5wUNnyaPUtblDK-1As2ZICgXxxb5mZqqTs03NyCjaSZA5gpQmUGI4FpdeThlbOIcqXGlBqymA" }, headers: cors });
          }
          if (url.pathname.startsWith("/stream/mal/")) {
            return route.fulfill({ contentType: "text/html", headers: cors, body: `<div id="megaplay-player" data-id="12345"></div>` });
          }
        }
        if (url.hostname === "cdn.test") {
          const cors = { "access-control-allow-origin": "*" };
          if (url.pathname.endsWith("/master.m3u8")) {
            return route.fulfill({ contentType: "application/vnd.apple.mpegurl", headers: cors,
              body:
                "#EXTM3U\n" +
                "#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720\n720.m3u8\n" +
                "#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\n360.m3u8\n" });
          }
          if (url.pathname.endsWith("/720.m3u8") || url.pathname.endsWith("/360.m3u8")) {
            // Two 6 s fMP4 segments: long enough for a clip, short enough to assert,
            // and valid for MP4-only assembly.
            return route.fulfill({ contentType: "application/vnd.apple.mpegurl", headers: cors,
              body: '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\ns1.m4s\n#EXTINF:6,\ns2.m4s\n#EXT-X-ENDLIST\n' });
          }
          if (url.pathname.endsWith(".mp4") || url.pathname.endsWith(".m4s")) {
            return route.fulfill({ status: 200, headers: { ...cors, "content-type": "video/mp4" }, body: Buffer.from([0, 0, 0, 8, 102, 114, 101, 101]) });
          }
          if (url.pathname.endsWith(".ts")) {
            return route.fulfill({ status: 200, headers: { ...cors, "content-type": "video/mp2t" }, body: Buffer.from([0x47, 1, 2, 3]) });
          }
        }
        if (url.hostname === "api.aniskip.com") return route.fulfill({ json: await opts.markers?.() ?? { found: false }, headers: { "access-control-allow-origin": "*" } });
        // The sample clips ship with the deployment (`public/media`), so the
        // fixture serves them from this origin — the same shape production has.
        // It used to mock `raw.githubusercontent.com`, which meant the suite
        // could not notice the day that third-party repository moved.
        if (url.origin === "https://otaku.test" && url.pathname.startsWith("/media/")) {
          const range = req.headers().range?.match(/^bytes=(\d+)-(\d*)$/);
          const start = range ? Number(range[1]) : 0;
          const end = range?.[2] ? Math.min(Number(range[2]), clip.length - 1) : clip.length - 1;
          return route.fulfill({ status: range ? 206 : 200, contentType: "video/webm", headers: {
            "accept-ranges": "bytes",
            ...(range && { "content-range": `bytes ${start}-${end}/${clip.length}` }),
          }, body: clip.subarray(start, end + 1) });
        }
        if (opts.reachable?.(url)) return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Fixture player</title>" });
        return route.abort();
      });
      await page.goto(`/#${hash}`);
    });
    expect(errors, "uncaught browser exceptions").toEqual([]);
  },
});
export { expect };
export const go = (page: Page, hash: string) => page.evaluate((value) => { window.location.hash = value; }, hash);
export const stored = (page: Page, key: string) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), key);
export const malPlayers = (u: URL) => (u.hostname === "megaplay.buzz" && u.pathname.startsWith("/stream/mal/")) || (u.hostname === "megavid.buzz" && u.pathname.startsWith("/mal/"));
export async function fromPlayer(page: Page, payload: unknown) {
  const frame = page.frameLocator("iframe");
  await frame.locator("html").evaluate((_el, data) => parent.postMessage(data, "https://otaku.test"), payload);
}
