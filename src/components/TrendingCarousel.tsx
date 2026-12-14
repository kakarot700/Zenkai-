import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { BsStarFill } from "react-icons/bs";
import Carousel, { type CarouselItem } from "./Carousel";
import { Card, GhostPill, IconBadge } from "./ui";
import { getTrending, type TrendingShow } from "@/server/anilist";
import { resolveShowByAniListId, type ShowSummary } from "@/server/allanime";

interface Pick extends CarouselItem {
  /** a resolved destination, or null while the catalog is still being asked */
  to: string | null;
  aniListId?: number;
  altTitle?: string;
}

const SLOTS = 5;

/* Five distinct titles out of the live pool. The stride keeps
   neighbours on the ring from being neighbours in the chart,
   and the seed moves the window so a returning visitor does not
   meet the same five every time. */
function pickShows(list: TrendingShow[], n: number, seed: number): TrendingShow[] {
  if (list.length <= n) return list;
  const stride = Math.max(1, Math.floor(list.length / n));
  const start = seed % list.length;
  const picked: TrendingShow[] = [];
  const used = new Set<number>();
  for (let i = 0; picked.length < n && i < list.length * 2; i++) {
    const idx = (start + i * stride) % list.length;
    if (used.has(idx)) continue;
    used.add(idx);
    picked.push(list[idx]);
  }
  return picked;
}

/* Rotate on a five-minute clock — the same window the server
   module caches for, so the pictures and the ranking behind
   them agree. The extra 0..6 at the front means two visits in
   the same window still open on different cards, while one
   visit keeps a stable ring. A long-lived tab re-picks on its
   own when the window turns over. */
const BUCKET_MS = 5 * 60 * 1000;
const bucket = () => Math.floor(Date.now() / BUCKET_MS);
const freshSeed = () => bucket() * 7 + Math.floor(Math.random() * 7);

export default function TrendingCarousel({ fallback }: { fallback: ShowSummary[] }) {
  const navigate = useNavigate();
  const [live, setLive] = useState<TrendingShow[] | null>(null);
  const [seed, setSeed] = useState(freshSeed);
  /* AniList ids are not the ids this site's routes take, so each
     pick is mapped to an AllAnime show. Prefetched when the ring
     is chosen; a click that beats the lookup just waits on the
     same promise. */
  const [resolved, setResolved] = useState<Record<number, string>>({});

  useEffect(() => {
    let alive = true;
    getTrending(24)
      .then((list) => {
        if (alive && list.length) setLive(list);
      })
      .catch(() => undefined);

    let seen = bucket();
    const timer = window.setInterval(() => {
      const now = bucket();
      if (now !== seen) {
        seen = now;
        setSeed(freshSeed());
      }
    }, 60_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!live || !live.length) return;
    let alive = true;
    /* Staggered rather than a burst: Home already asks the
       catalog for its rails, and five title searches landing on
       top of them is how a rate limit gets found. The front card
       goes first, so the one most likely to be tapped is resolved
       before the pointer arrives. */
    const timers = pickShows(live, SLOTS, seed).map((show, i) =>
      window.setTimeout(() => {
        void resolveShowByAniListId(show.id, show.title, show.altTitle).then((id) => {
          if (!alive || !id) return;
          setResolved((prev) => (prev[show.id] ? prev : { ...prev, [show.id]: id }));
        });
      }, i * 180)
    );
    return () => {
      alive = false;
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, [live, seed]);

  const items = useMemo<Pick[]>(() => {
    if (live && live.length) {
      return pickShows(live, SLOTS, seed).map((s) => {
        const catalogId = resolved[s.id];
        return {
          name: s.title,
          src: s.cover as string,
          aniListId: s.id,
          altTitle: s.altTitle,
          to: catalogId ? `/anime/${catalogId}` : null,
        };
      });
    }
    return fallback
      .filter((s) => s.thumbnail)
      .slice(0, SLOTS)
      .map((s) => ({ name: s.name, src: s.thumbnail as string, to: `/anime/${s._id}` }));
  }, [live, seed, fallback, resolved]);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const busyRef = useRef(false);

  const open = useCallback(
    (i: number) => {
      const pick = itemsRef.current[i];
      if (!pick || busyRef.current) return;

      if (pick.to) {
        navigate(pick.to);
        return;
      }

      busyRef.current = true;
      const search = () => navigate(`/browse?q=${encodeURIComponent(pick.name)}`);

      if (!pick.aniListId) {
        search();
        busyRef.current = false;
        return;
      }

      void resolveShowByAniListId(pick.aniListId, pick.name, pick.altTitle)
        .then((id) => {
          navigate(`/anime/${id ?? `al-${pick.aniListId}`}`);
        })
        .catch(() => {
          navigate(`/anime/al-${pick.aniListId}`);
        })
        .finally(() => {
          busyRef.current = false;
        });
    },
    [navigate]
  );

  if (items.length === 0) return null;

  return (
    <Card
      title="Trending now"
      meta={live ? "Live ranking from AniList" : "Cached from the catalog"}
      badge={
        <IconBadge tone="warm">
          <BsStarFill size={13} />
        </IconBadge>
      }
      action={<GhostPill onClick={() => navigate("/browse?sort=Trending")}>See all</GhostPill>}
      className="rise"
    >
      <div className="py-4">
        <Carousel items={items} onOpen={(_item, i) => open(i)} />
      </div>
    </Card>
  );
}
