import { useEffect, useState, useSyncExternalStore } from "react";
import { useMatch } from "react-router-dom";
import { subscribeMediaQuery } from "@/lib/browserCompat";
import { useResolvedGraphicsState } from "@/hooks/useGraphicsState";
import useGlassPreferences from "@/lib/glassPreferences";
import {
  getCachedCustomWallpapers,
  loadCustomWallpapers,
  resolveActiveWallpaper,
  subscribeCustomWallpapers,
  type CustomWallpaperItem,
} from "@/lib/customWallpaper";

type ArtworkSource = "poster" | "banner" | "cover";
interface Scene {
  key: string;
  title: string;
  artwork: string;
  portrait: boolean;
  source: ArtworkSource;
}

const PORTRAIT = "(orientation: portrait)";
const isPortraitViewport = () => window.matchMedia(PORTRAIT).matches;
const subscribeToOrientation = (onChange: () => void) => {
  const media = window.matchMedia(PORTRAIT);
  return subscribeMediaQuery(media, onChange);
};

function imageUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value, window.location.href);
    return ["https:", "http:"].includes(url.protocol) || value.startsWith("data:image/") ? url.href : null;
  } catch {
    return null;
  }
}

/** Art direction, not just a smaller crop of the desktop wallpaper.
 * Wide screens prefer banners; portrait screens prefer actual tall covers.
 * Portrait layouts fit the complete artwork over a soft extension, avoiding
 * cropped-off faces even when the cover ratio differs from the phone ratio.
 */
export default function SceneBackdrop() {
  const detail = useMatch("/anime/:id");
  const watch = useMatch("/watch/:id/:ep");
  const classic = useMatch("/play/:movieId");
  const catalogId = detail?.params.id ?? watch?.params.id;
  const movieId = classic?.params.movieId;
  const sceneKey = catalogId ? `anime:${catalogId}` : movieId ? `clip:${movieId}` : null;
  const portraitViewport = useSyncExternalStore(subscribeToOrientation, isPortraitViewport, () => false);
  const [scene, setScene] = useState<Scene | null>(null);
  const graphics = useResolvedGraphicsState();
  const constrainedBackdrop = graphics.tier === "lite";

  const customWallpaperActive = useGlassPreferences((s) => s.customWallpaperActive);
  const customWallpaperId = useGlassPreferences((s) => s.customWallpaperId);
  const customWallpaperDim = useGlassPreferences((s) => s.customWallpaperDim);
  const [customWallpapers, setCustomWallpapers] = useState<CustomWallpaperItem[]>(
    getCachedCustomWallpapers
  );

  useEffect(() => {
    const unsub = subscribeCustomWallpapers((items) => setCustomWallpapers(items));
    if (customWallpaperActive && getCachedCustomWallpapers().length === 0) {
      void loadCustomWallpapers().then((items) => setCustomWallpapers(items));
    }
    return unsub;
  }, [customWallpaperActive]);

  const activeCustomPhoto = resolveActiveWallpaper(customWallpapers, customWallpaperId);
  const customPhotoUrl = activeCustomPhoto?.url ?? null;

  useEffect(() => {
    let alive = true;
    let bestQuality = -1;
    const pending = new Map<HTMLImageElement, () => void>();
    let graceTimer: number | undefined;

    if (!sceneKey) {
      setScene(null);
      return;
    }
    setScene((current) => current?.key === sceneKey ? current : null);

    const preload = (artwork: string, title: string, source: ArtworkSource): Promise<Scene | null> => new Promise((resolve) => {
      const image = new Image();
      image.decoding = "async";
      let done = false;
      const finish = (result: Scene | null) => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        image.onload = null;
        image.onerror = null;
        pending.delete(image);
        resolve(result);
      };
      const timer = window.setTimeout(() => { finish(null); image.src = ""; }, 10000);
      pending.set(image, () => { finish(null); image.src = ""; });
      image.onerror = () => finish(null);
      image.onload = () => {
        if (!image.naturalWidth || !image.naturalHeight) { finish(null); return; }
        // Check dimensions: a field named "thumbnail" may still be a wallpaper.
        const portrait = image.naturalHeight > image.naturalWidth * 1.1;
        const result = { key: sceneKey, title, artwork, portrait, source };
        const quality = portraitViewport
          ? (portrait ? 10 : 0) + (source === "cover" ? 3 : source === "poster" ? 2 : 1)
          : source === "banner" ? 3 : 1;
        if (alive && quality >= bestQuality) {
          bestQuality = quality;
          setScene(result);
        }
        finish(result);
      };
      image.src = artwork;
    });

    const loadArtwork = async (title: string, poster: string | null, banner: string | null, aniListId?: number | null, malId?: number | null) => {
      // On constrained tiers (lite), load a single best-fit
      // backdrop image instead of racing up to 3 full-resolution decodes at once.
      if (constrainedBackdrop) {
        const primary = portraitViewport ? (poster ?? banner) : (banner ?? poster);
        const primarySource: ArtworkSource = primary === banner ? "banner" : "poster";
        if (primary) {
          await preload(primary, title, primarySource);
        }
        return;
      }

      const first = poster ? preload(poster, title, "poster") : Promise.resolve(null);
      if (!portraitViewport) {
        if (banner && banner !== poster) void preload(banner, title, "banner");
        return;
      }

      // A good catalog poster needs no other API or desktop-banner download.
      // Don't wait ten seconds for an unresponsive image host before trying a cover.
      const ready = await Promise.race([
        first,
        new Promise<null>((resolve) => { graceTimer = window.setTimeout(() => resolve(null), 700); }),
      ]);
      window.clearTimeout(graceTimer);
      if (!alive || ready?.portrait) return;
      if (banner && banner !== poster) void preload(banner, title, "banner");
      const { getBackdropCover } = await import("@/server/anilist");
      const cover = imageUrl(await getBackdropCover(aniListId, malId));
      if (alive && cover && cover !== poster && cover !== banner) void preload(cover, title, "cover");
    };

    const load = async () => {
      if (catalogId) {
        const { getShow } = await import("@/server/allanime");
        const show = await getShow(catalogId);
        if (!alive) return;
        await loadArtwork(show.name, imageUrl(show.thumbnail), imageUrl(show.banner), show.aniListId, show.malId);
      } else if (movieId) {
        const { getMovie } = await import("@/lib/movies");
        if (!alive) return;
        const movie = getMovie(movieId);
        if (movie) await loadArtwork(movie.title, imageUrl(movie.thumbnailUrl), null, null, movie.malId);
      }
    };
    void load().catch(() => { if (alive) setScene(null); });

    return () => {
      alive = false;
      window.clearTimeout(graceTimer);
      [...pending.values()].forEach((cancel) => cancel());
    };
  }, [catalogId, movieId, sceneKey, portraitViewport, constrainedBackdrop]);

  const active = scene?.key === sceneKey && sceneKey !== null;
  // Reframe immediately on rotation, even while a better source is loading.
  const fitted = portraitViewport && Boolean(scene);
  const showCustomPhoto = customWallpaperActive && Boolean(customPhotoUrl) && !active;

  return (
    <>
      <div className="aurora" aria-hidden="true" />
      {showCustomPhoto && customPhotoUrl && (
        <div
          className="custom-wallpaper"
          aria-hidden="true"
          data-testid="custom-wallpaper-layer"
          style={{ ["--custom-wallpaper-dim" as string]: String(customWallpaperDim / 100) }}
        >
          <img
            src={customPhotoUrl}
            alt=""
            decoding="async"
            className="custom-wallpaper__img"
          />
        </div>
      )}
      <div className={`anime-backdrop ${active ? "is-active" : ""}`} aria-hidden="true"
        data-scene={active ? scene.key : undefined} data-title={active ? scene.title : undefined}
        data-layout={portraitViewport ? "portrait" : "landscape"} data-framing={fitted ? "fit" : "cover"}
        data-artwork={active ? scene.source : undefined} data-image-shape={scene?.portrait ? "portrait" : "landscape"}>
        {scene && <>
          {fitted && !constrainedBackdrop && (
            <img src={scene.artwork} alt="" decoding="async" className="anime-backdrop__ambient" />
          )}
          <img key={scene.artwork} src={scene.artwork} alt="" decoding="async"
            className={scene.portrait ? "anime-backdrop__art anime-backdrop__art--portrait" : "anime-backdrop__art"} />
        </>}
      </div>
    </>
  );
}
