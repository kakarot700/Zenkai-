// Personal reviews stored only in this browser.
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { deviceJSONStorage } from "@/lib/deviceStorage";

export interface Review {
  id: string;
  user: string;
  stars: number; // 1–5
  text: string;
  createdAt: number;
}

export type ReviewSort = "newest" | "top";

interface ReviewsStore {
  byAnime: Record<string, Review[]>;
  add: (animeId: string, review: Omit<Review, "id" | "createdAt">) => void;
}

const useReviews = create<ReviewsStore>()(
  persist(
    (set) => ({
      byAnime: {},
      add: (animeId, review) =>
        set((state) => {
          const prev = state.byAnime[animeId] ?? [];
          const next: Review = {
            ...review,
            id: `r-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            createdAt: Date.now(),
          };
          return { byAnime: { ...state.byAnime, [animeId]: [next, ...prev] } };
        }),
    }),
    {
      name: "otaku-reviews", storage: deviceJSONStorage(), version: 1,
      migrate: (saved) => {
        const byAnime = (saved as { byAnime?: Record<string, unknown[]> } | null)?.byAnime ?? {};
        return {
          byAnime: Object.fromEntries(Object.entries(byAnime).map(([id, rows]) => [
            id,
            Array.isArray(rows) ? rows.flatMap((row) => {
              if (!row || typeof row !== "object") return [];
              const r = row as Record<string, unknown>;
              if (r.seeded || typeof r.id !== "string" || typeof r.user !== "string" ||
                  typeof r.text !== "string" || typeof r.stars !== "number" || typeof r.createdAt !== "number") return [];
              return [{ id: r.id, user: r.user, text: r.text, stars: r.stars, createdAt: r.createdAt }];
            }) : [],
          ])),
        };
      },
    }
  )
);

export const sortReviews = (reviews: Review[], sort: ReviewSort): Review[] => {
  const copy = [...reviews];
  if (sort === "newest") copy.sort((a, b) => b.createdAt - a.createdAt);
  if (sort === "top") copy.sort((a, b) => b.stars - a.stars || b.createdAt - a.createdAt);
  return copy;
};

export default useReviews;
