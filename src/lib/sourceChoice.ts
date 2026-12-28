// ─────────────────────────────────────────────────────────────
//  Which source is on screen, and when it is allowed to change.
//
//  The rule that was missing: a decision, once made, is a decision. Latency
//  probes finish a second or two after the frame has already started loading,
//  and using them to re-rank mid-load is what made the player flick through
//  servers while a perfectly good one was about to play.
//
//  So the choice is latched per episode. It changes for exactly two reasons:
//
//    · the person picked a source themselves, or
//    · the one in use has *failed* — not "has not reported yet".
//
//  Automatic failure is bounded as well. After `MAX_AUTO_FAILURES` moves, the
//  app stops guessing on the viewer's behalf and offers the list instead. An
//  episode that is nowhere still has to end somewhere.
// ─────────────────────────────────────────────────────────────

/** How many times a source may be swapped automatically across independent engine families for one episode. */
export const MAX_AUTO_FAILURES = 6;

export interface ChoiceInput {
  /** source ids, best first (already excluding failed ones is fine, not required) */
  ranked: string[];
  failed: string[];
  /** the person's own pick, or null to let the app choose */
  pinned: string | null;
  /** the source this episode already settled on */
  latched: string | null;
}

export interface Choice {
  activeId: string | null;
  /** what to remember as this episode's decision */
  latch: string | null;
}

export function chooseSource({ ranked, failed, pinned, latched }: ChoiceInput): Choice {
  if (pinned && !failed.includes(pinned)) return { activeId: pinned, latch: pinned };
  // Latched wins over ranking: a late probe result must not move the picture.
  if (latched && ranked.includes(latched) && !failed.includes(latched)) {
    return { activeId: latched, latch: latched };
  }
  const next = ranked.find((id) => !failed.includes(id)) ?? null;
  return { activeId: next, latch: next };
}

/** Is another automatic move allowed, or is it time to ask? */
export const autoFailureAllowed = (failed: number, budget = MAX_AUTO_FAILURES): boolean =>
  failed < budget;
