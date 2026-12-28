import React, { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  BsArrowRepeat,
  BsBookmarkHeartFill,
  BsBuilding,
  BsMicFill,
  BsPersonFill,
  BsStarFill,
} from "react-icons/bs";
import Sheet from "@/components/Sheet";
import { BlackPill, IconBadge } from "@/components/ui";
import {
  fetchExplorerData,
  partitionByMyList,
  type ExplorerProfileData,
  type ExplorerTarget,
  type ExplorerWorkItem,
  type HighlightedExplorerWork,
} from "@/lib/anilistExplorer";
import useUserList, { STATUS_META } from "@/lib/userlist";

interface ExplorerSheetProps {
  target: ExplorerTarget | null;
  onClose: () => void;
}

const WorkCard: React.FC<{
  work: ExplorerWorkItem;
  highlighted?: HighlightedExplorerWork;
  onNavigate: () => void;
}> = ({ work, highlighted, onNavigate }) => (
  <Link
    to={`/anime/${work.routeId}`}
    onClick={onNavigate}
    className={`group press flex items-center gap-3 rounded-[16px] border p-2.5 transition ${
      highlighted
        ? "border-[var(--accent)]/35 bg-[var(--accent)]/[0.09] hover:border-[var(--accent)]/60 hover:bg-[var(--accent)]/[0.15]"
        : "border-white/[0.08] bg-white/[0.035] hover:border-white/20 hover:bg-white/[0.08]"
    }`}
  >
    <div className="h-[72px] w-[50px] shrink-0 overflow-hidden rounded-[10px] bg-white/[0.06] ring-1 ring-white/10">
      {work.cover ? (
        <img
          src={work.cover}
          alt={work.title}
          loading="lazy"
          className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
        />
      ) : null}
    </div>
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-1.5">
        {highlighted?.userStatus && (
          <span className="rounded-full bg-[var(--accent)]/25 px-2 py-0.5 text-[9.5px] font-bold uppercase tracking-[0.06em] text-[var(--accent)]">
            {STATUS_META[highlighted.userStatus].label}
          </span>
        )}
        {typeof highlighted?.userRating === "number" && (
          <span className="tnum inline-flex items-center gap-0.5 rounded-full bg-amber-400/20 px-2 py-0.5 text-[10px] font-bold text-amber-300">
            <BsStarFill size={8} />
            {highlighted.userRating}/10
          </span>
        )}
        {work.roleLabel && (
          <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-faint)]">
            {work.roleLabel}
          </span>
        )}
      </div>

      <p className="mt-1 line-clamp-1 text-[13px] font-semibold text-[var(--ink)] transition group-hover:text-white">
        {work.title}
      </p>

      {work.characterName && (
        <p className="mt-0.5 truncate text-[11.5px] text-[var(--ink-soft)]">
          as <span className="font-medium text-white/90">{work.characterName}</span>
        </p>
      )}

      <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-[var(--ink-muted)]">
        {work.format && <span>{work.format}</span>}
        {work.year && <span>· {work.year}</span>}
        {work.episodes ? <span>· {work.episodes} eps</span> : null}
        {work.score ? (
          <span className="tnum inline-flex items-center gap-0.5 text-[#ffd479]">
            · ★ {work.score.toFixed(1)}
          </span>
        ) : null}
      </p>
    </div>
  </Link>
);

const ExplorerSheet: React.FC<ExplorerSheetProps> = ({ target, onClose }) => {
  const entries = useUserList((s) => s.entries);
  const [data, setData] = useState<ExplorerProfileData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  const targetKey = target
    ? target.kind === "va"
      ? `va:${target.staffId}:${target.name}`
      : `${target.kind}:${target.name}`
    : "";

  useEffect(() => {
    if (!target) {
      setData(null);
      setError(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    void fetchExplorerData(target)
      .then((res) => {
        if (!alive) return;
        setData(res);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : "Could not load AniList filmography.");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, retryCount]);

  const partitioned = useMemo(
    () => (data ? partitionByMyList(data.works, entries) : { inMyList: [], otherWorks: [] }),
    [data, entries]
  );

  const eyebrow =
    target?.kind === "va"
      ? "Where have I heard that voice?"
      : target?.kind === "character"
        ? "Character Explorer"
        : "Studio Explorer";

  const icon =
    target?.kind === "va" ? (
      <IconBadge tone="accent">
        <BsMicFill size={13} />
      </IconBadge>
    ) : target?.kind === "character" ? (
      <IconBadge tone="warm">
        <BsPersonFill size={14} />
      </IconBadge>
    ) : (
      <IconBadge tone="ink">
        <BsBuilding size={13} />
      </IconBadge>
    );

  const displayName = data?.name ?? target?.name ?? "";
  const displayNative = data?.native ?? (target && "native" in target ? target.native ?? null : null);
  const displayImage = data?.image ?? (target && "image" in target ? target.image ?? null : null);

  return (
    <Sheet
      open={Boolean(target)}
      onClose={onClose}
      eyebrow={eyebrow}
      title={displayName}
      icon={icon}
    >
      <div className="space-y-5" data-testid="explorer-sheet-body">
        {/* Profile header */}
        <div className="flex items-start gap-3.5 rounded-[18px] border border-white/[0.08] bg-white/[0.04] p-3.5">
          {displayImage && (
            <img
              src={displayImage}
              alt={displayName}
              className="h-20 w-16 shrink-0 rounded-[12px] object-cover ring-1 ring-white/15"
            />
          )}
          <div className="min-w-0 flex-1">
            <p className="text-[14px] font-semibold text-white">
              {displayName}
              {displayNative && (
                <span className="font-jp ml-2 text-[12px] font-normal text-white/55">
                  {displayNative}
                </span>
              )}
            </p>
            {data?.subtitle && (
              <p className="mt-0.5 text-[12px] text-[var(--accent)]">{data.subtitle}</p>
            )}
            {data?.description && (
              <p className="mt-1.5 line-clamp-3 text-[12px] leading-relaxed text-[var(--ink-soft)]">
                {data.description}
              </p>
            )}
          </div>
        </div>

        {loading && (
          <div className="space-y-2.5" aria-label="Loading filmography">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="shimmer h-[92px] rounded-[16px]" />
            ))}
          </div>
        )}

        {!loading && error && (
          <div className="rounded-[18px] border border-white/10 bg-white/[0.04] p-5 text-center">
            <p className="text-[13px] text-[var(--ink-soft)]">{error}</p>
            <div className="mt-3 flex justify-center">
              <BlackPill onClick={() => setRetryCount((n) => n + 1)}>
                <BsArrowRepeat size={13} />
                Retry
              </BlackPill>
            </div>
          </div>
        )}

        {!loading && !error && data && (
          <>
            {partitioned.inMyList.length > 0 && (
              <section data-testid="explorer-in-mylist">
                <div className="mb-2.5 flex items-center gap-2">
                  <BsBookmarkHeartFill size={12} className="text-[var(--accent)]" />
                  <h3 className="text-[12px] font-bold uppercase tracking-[0.09em] text-[var(--accent)]">
                    In Your My List ({partitioned.inMyList.length})
                  </h3>
                </div>
                <div className="space-y-2">
                  {partitioned.inMyList.map((work) => (
                    <WorkCard
                      key={`my-${work.aniListId}`}
                      work={work}
                      highlighted={work}
                      onNavigate={onClose}
                    />
                  ))}
                </div>
              </section>
            )}

            <section>
              <h3 className="mb-2.5 text-[12px] font-bold uppercase tracking-[0.09em] text-white/55">
                {partitioned.inMyList.length > 0
                  ? `More Works (${partitioned.otherWorks.length})`
                  : `Filmography (${data.works.length})`}
              </h3>
              {partitioned.otherWorks.length === 0 && partitioned.inMyList.length === 0 ? (
                <p className="py-4 text-center text-[12.5px] text-[var(--ink-soft)]">
                  No anime credits found on AniList.
                </p>
              ) : (
                <div className="space-y-2">
                  {partitioned.otherWorks.map((work) => (
                    <WorkCard
                      key={`other-${work.aniListId}`}
                      work={work}
                      onNavigate={onClose}
                    />
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </Sheet>
  );
};

export default ExplorerSheet;
