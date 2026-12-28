import React, { useEffect, useMemo, useState } from "react";
import AnimeCard from "@/components/AnimeCard";
import Reveal from "@/components/Reveal";
import Row from "@/components/Row";
import { PosterSkeleton } from "@/components/ui";
import { createAbortController } from "@/lib/browserCompat";
import {
  applySmartFilters,
  computeTasteMatch,
  getTopSeedShows,
  type SmartFilterState,
  type TasteProfile,
  type TasteShowLike,
} from "@/lib/tasteEngine";
import useUserList from "@/lib/userlist";
import { searchShows, type LibraryShowSummary, type ShowSummary } from "@/server/allanime";
import { getAniListDossier } from "@/server/anilist";

interface BecauseYouLovedRailProps {
  libraryShows: Map<string, LibraryShowSummary>;
  tasteProfile: TasteProfile;
  smartFilters: SmartFilterState;
}

const SingleSeedRail: React.FC<{
  seedShow: LibraryShowSummary;
  tasteProfile: TasteProfile;
  smartFilters: SmartFilterState;
}> = ({ seedShow, tasteProfile, smartFilters }) => {
  const entries = useUserList((s) => s.entries);
  const [recs, setRecs] = useState<Array<ShowSummary & { genres?: string[] }>>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    const controller = createAbortController();
    setLoading(true);

    const load = async () => {
      try {
        const dossier = await getAniListDossier({
          aniListId: seedShow.aniListId,
          malId: seedShow.malId,
          search: seedShow.englishName || seedShow.name,
        });
        if (!alive) return;

        if (dossier && dossier.recommendations.length > 0) {
          const mapped = dossier.recommendations.slice(0, 14).map((rec) => ({
            _id: `al-${rec.aniListId}`,
            name: rec.title,
            malId: rec.malId,
            aniListId: rec.aniListId,
            episodeCount: rec.episodes,
            thumbnail: rec.cover,
            score: rec.score,
            type: rec.format,
            rating: null,
            status: rec.status,
            genres: seedShow.genres,
          }));
          setRecs(mapped);
          setLoading(false);
          return;
        }
      } catch {
        // Fall through to genre search
      }

      const primaryGenre = seedShow.genres[0];
      if (!primaryGenre) {
        if (alive) {
          setRecs([]);
          setLoading(false);
        }
        return;
      }

      try {
        const page = await searchShows(
          { genres: primaryGenre, sortBy: "Top", limit: 16 },
          { signal: controller.signal }
        );
        if (!alive) return;
        setRecs(
          page.shows
            .filter((s) => s._id !== seedShow._id && Boolean(s.thumbnail))
            .map((s) => ({ ...s, genres: [primaryGenre] }))
        );
      } catch {
        if (alive) setRecs([]);
      } finally {
        if (alive) setLoading(false);
      }
    };

    void load();
    return () => {
      alive = false;
      controller.abort();
    };
  }, [seedShow]);

  const filtered = useMemo(
    () => applySmartFilters(recs, smartFilters, entries).slice(0, 14),
    [recs, smartFilters, entries]
  );

  if (!loading && filtered.length === 0) return null;

  return (
    <Reveal>
      <Row
        title={`Because you loved ${seedShow.name}`}
        to={
          seedShow.genres[0]
            ? `/browse?genres=${encodeURIComponent(seedShow.genres[0])}&sort=Top`
            : "/browse?sort=Top"
        }
      >
        {loading && filtered.length === 0
          ? Array.from({ length: 6 }).map((_, i) => (
              <PosterSkeleton key={i} className="w-36 shrink-0 md:w-44" />
            ))
          : filtered.map((show) => {
              const match = computeTasteMatch(show as TasteShowLike, tasteProfile);
              return (
                <div key={show._id} className="w-36 shrink-0 md:w-44">
                  <AnimeCard show={show} tasteMatch={match?.percent ?? null} />
                </div>
              );
            })}
      </Row>
    </Reveal>
  );
};

const BecauseYouLovedRail: React.FC<BecauseYouLovedRailProps> = ({
  libraryShows,
  tasteProfile,
  smartFilters,
}) => {
  const entries = useUserList((s) => s.entries);

  const seeds = useMemo(
    () => getTopSeedShows(entries, libraryShows, 2),
    [entries, libraryShows]
  );

  if (seeds.length === 0) return null;

  return (
    <div className="space-y-10" data-testid="because-you-loved-rails">
      {seeds.map((seed) => (
        <SingleSeedRail
          key={seed.id}
          seedShow={seed.show}
          tasteProfile={tasteProfile}
          smartFilters={smartFilters}
        />
      ))}
    </div>
  );
};

export default BecauseYouLovedRail;
