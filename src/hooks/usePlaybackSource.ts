import { useCallback, useEffect, useState } from "react";
import {
  availableServers,
  getPreferredServer,
  probeServers,
  rankServers,
  savePreferredServer,
  type ServerHealth,
  type StreamLang,
} from "@/server/stream";
import { autoFailureAllowed, chooseSource } from "@/lib/sourceChoice";

/** Probe results and failed frames belong to one episode/track only. A pin
 * is a preference: never silently request a different audio track for it. */
export function usePlaybackSource(
  malId: number | null,
  aniListId: number | null,
  ep: number | null,
  lang: StreamLang,
  skipProbe = false
) {
  const [pin, setPin] = useState(getPreferredServer);
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify([malId, aniListId, ep, lang, revision]);
  const [scan, setScan] = useState<{ key: string; results: ServerHealth[] } | null>(null);
  const [attempt, setAttempt] = useState({ key, failed: [] as string[] });
  /** this episode's decision, once made — see src/lib/sourceChoice.ts */
  const [latch, setLatch] = useState<{ key: string; id: string | null }>({ key: "", id: null });
  /** set when automatic moves are used up, so the app asks instead of guessing */
  const [stalled, setStalled] = useState(false);
  const results = scan?.key === key ? scan.results : null;
  const failed = attempt.key === key ? attempt.failed : [];

  useEffect(() => {
    let alive = true;
    setScan(null);
    setAttempt({ key, failed: [] });
    setStalled(false);
    if (ep === null) return;
    // When Otaku's Own Player handles playback via /api/source, avoid firing 19
    // concurrent cross-origin embed pings unless the user manually clicked Rescan.
    if (skipProbe && revision === 0) {
      setScan({ key, results: [] });
      return;
    }
    probeServers({ malId, aniListId }, ep, lang)
      .then((rows) => { if (alive) setScan({ key, results: rows }); })
      .catch(() => { if (alive) setScan({ key, results: [] }); });
    return () => { alive = false; };
  }, [key, malId, aniListId, ep, lang, skipProbe, revision]);

  /* What this episode can play from at all, best first. Ordering is a hint for
     the *first* decision only; after that the latch below holds the picture. */
  const capable = availableServers({ malId, aniListId }, ep, lang);
  const ranked = rankServers({ capable, health: results ?? [], failed }).map((server) => server.id);
  const pinned = pin && capable.some((server) => server.id === pin) ? pin : null;
  const choice = chooseSource({
    ranked,
    failed,
    pinned,
    latched: latch.key === key ? latch.id : null,
  });
  const activeId = choice.activeId;

  useEffect(() => {
    setLatch((previous) =>
      previous.key === key && previous.id === choice.latch ? previous : { key, id: choice.latch }
    );
  }, [key, choice.latch]);

  /* One automatic move per failure, up to the cap. Past the cap this does
     nothing on purpose: the next move has to be the viewer's. */
  const fail = useCallback(
    (force = false) => {
      if (!activeId) return;
      if (!force && !autoFailureAllowed(failed.length)) {
        setStalled(true);
        return;
      }
      setStalled(false);
      setAttempt((previous) => {
        const tried = previous.key === key ? previous.failed : [];
        return tried.includes(activeId) ? previous : { key, failed: [...tried, activeId] };
      });
    },
    [activeId, failed.length, key]
  );

  const selectMode = (value: string) => {
    setAttempt({ key, failed: [] });
    setStalled(false);
    setLatch({ key, id: value });
    setPin(value);
    savePreferredServer(value);
  };

  /** The viewer's own "try another": not a guess, so the cap does not apply. */
  const allowNext = useCallback(() => {
    setStalled(false);
    if (activeId) {
      setAttempt((previous) => {
        const tried = previous.key === key ? previous.failed : [];
        return tried.includes(activeId) ? previous : { key, failed: [...tried, activeId] };
      });
    }
  }, [activeId, key]);

  return {
    mode: pinned ?? "auto",
    activeId,
    results,
    /* the sources that were tried for this episode and did not play it */
    failed,
    /** automatic moves are exhausted; the viewer should choose */
    stalled,
    probing: ep !== null && results === null,
    fail,
    allowNext,
    selectMode,
    rescan: () => setRevision((v) => v + 1),
  };
}
