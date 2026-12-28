import { useEffect, useRef, useState } from "react";
import {
  createLiveSearchController,
  type LiveSearchState,
} from "@/lib/liveSearch";
import { hydrateSearchIndexFromCache, searchShows } from "@/server/allanime";

export interface UseLiveSearchOptions {
  query: string;
  enabled?: boolean;
  limit?: number;
  debounceMs?: number;
  abortPrevious?: boolean;
}

const EMPTY_STATE: LiveSearchState = {
  query: "",
  results: [],
  localCount: 0,
  remoteLoaded: false,
  isUpdating: false,
  hasError: false,
};

/**
 * Instant local (<1ms) + fast debounced remote (~135ms) live anime search hook.
 * Preserves instant local matches while remote results stream in and merges
 * them cleanly without flicker or stale-response overwrites.
 */
export function useLiveSearch({
  query,
  enabled = true,
  limit = 7,
  debounceMs = 135,
  abortPrevious = true,
}: UseLiveSearchOptions): LiveSearchState {
  const [state, setState] = useState<LiveSearchState>(EMPTY_STATE);
  const controllerRef = useRef<ReturnType<typeof createLiveSearchController> | null>(null);

  useEffect(() => {
    const ctrl = createLiveSearchController({
      debounceMs,
      limit,
      abortPrevious,
      hydrate: hydrateSearchIndexFromCache,
      fetchRemote: (q, signal) =>
        searchShows({ query: q, limit }, { signal }).then((p) => p.shows.slice(0, limit)),
      onState: setState,
    });
    controllerRef.current = ctrl;
    return () => {
      ctrl.dispose();
      controllerRef.current = null;
    };
  }, [debounceMs, limit, abortPrevious]);

  useEffect(() => {
    controllerRef.current?.setQuery(query, enabled);
  }, [query, enabled]);

  return state;
}
