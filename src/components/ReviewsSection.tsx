import React, { useMemo, useState } from "react";
import { BsFillStarFill } from "react-icons/bs";
import { BlackPill, IconBadge, LightSegmented } from "./ui";
import useToasts from "@/lib/toast";
import useReviews, { sortReviews, type ReviewSort } from "@/lib/reviews";
import useCurrentUser from "@/hooks/useCurrentUser";

interface ReviewsSectionProps {
  animeId: string;
  title: string;
}

const ReviewsSection: React.FC<ReviewsSectionProps> = ({ animeId, title }) => {
  const push = useToasts((s) => s.push);
  const { data: user } = useCurrentUser();
  const storedReviews = useReviews((s) => s.byAnime[animeId]);
  const add = useReviews((s) => s.add);

  const [sort, setSort] = useState<ReviewSort>("newest");
  const [stars, setStars] = useState(5);
  const [text, setText] = useState("");
  const reviews = useMemo(() => sortReviews(storedReviews ?? [], sort), [storedReviews, sort]);

  const avg = useMemo(() => {
    if (reviews.length === 0) return null;
    return reviews.reduce((a, r) => a + r.stars, 0) / reviews.length;
  }, [reviews]);

  const submit = () => {
    const t = text.trim();
    if (!t) {
      push("Write a short review first", "error");
      return;
    }
    add(animeId, { user: user?.name ?? "You", stars, text: t });
    setText("");
    setStars(5);
    push("Review saved on this device", "success");
  };

  return (
    <section id="reviews" className="scroll-mt-24">
      <div className="card-light overflow-hidden rounded-[26px]">
        <header className="flex flex-wrap items-center gap-3 px-5 pb-4 pt-5 md:px-6">
          <IconBadge tone="accent">
            <BsFillStarFill size={13} />
          </IconBadge>
          <div className="min-w-0 flex-1">
            <h2 className="text-[19px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
              Your reviews
            </h2>
            <p className="text-[12.5px] text-[var(--ink-soft)]">
              {avg !== null
                ? `★ ${avg.toFixed(1)} average across ${reviews.length} review${
                    reviews.length > 1 ? "s" : ""
                  }`
                : "No reviews saved on this device"}
            </p>
          </div>
          <LightSegmented
            label="Sort reviews"
            segments={[
              { id: "newest", label: "Newest" },
              { id: "top", label: "Top rated" },
            ]}
            value={sort}
            onChange={setSort}
          />
        </header>

        {/* composer */}
        <div className="px-5 pb-5 md:px-6">
          <div className="rounded-[20px] bg-white/[0.035] p-4">
            <div className="flex items-center gap-1.5">
              {[1, 2, 3, 4, 5].map((n) => (
                <button
                  key={n}
                  onClick={() => setStars(n)}
                  aria-label={`${n} star${n > 1 ? "s" : ""}`}
                  className="press p-0.5"
                >
                  <BsFillStarFill
                    size={19}
                    className={n <= stars ? "text-amber-400" : "text-white/25"}
                  />
                </button>
              ))}
              <span className="tnum ml-1.5 text-[12px] font-semibold text-[var(--ink-soft)]">
                {stars}/5
              </span>
            </div>
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={2}
              placeholder={`Write your thoughts on ${title}…`}
              className="mt-3 w-full resize-none rounded-[16px] liquid-input px-3.5 py-3 text-[13.5px] text-[var(--ink)] placeholder-[var(--ink-faint)] outline-none ring-1 ring-white/[0.07] transition focus:ring-[var(--accent)]"
            />
            <div className="mt-3 flex items-center justify-between gap-3">
              <p className="text-[11.5px] text-[var(--ink-faint)]">
                Saved to this browser only — no account needed
              </p>
              <BlackPill onClick={submit}>Save review</BlackPill>
            </div>
          </div>
        </div>

        {/* list */}
        <div className="border-t border-white/[0.07]">
          {reviews.map((r, i) => (
              <article
                key={r.id}
                className={`px-5 py-4 md:px-6 ${i > 0 ? "border-t border-white/[0.07]" : ""}`}
              >
                <div className="flex items-center gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--accent)]/15 text-[13px] font-bold text-[var(--accent)]">
                    {r.user.charAt(0).toUpperCase()}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13.5px] font-semibold text-[var(--ink)]">
                      {r.user}
                    </p>
                    <p className="text-[11px] text-[var(--ink-faint)]">
                      {new Date(r.createdAt).toLocaleDateString(undefined, {
                        month: "short",
                        day: "numeric",
                        year: "numeric",
                      })}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {[1, 2, 3, 4, 5].map((n) => (
                      <BsFillStarFill
                        key={n}
                        size={11}
                        className={n <= r.stars ? "text-amber-400" : "text-white/25"}
                      />
                    ))}
                  </div>
                </div>
                <p className="mt-3 text-[13.5px] leading-relaxed text-[var(--ink-soft)]">{r.text}</p>
              </article>
            ))}
        </div>
      </div>
    </section>
  );
};

export default ReviewsSection;
