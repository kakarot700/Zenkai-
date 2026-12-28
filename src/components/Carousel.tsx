import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";

import aotPoster from "@/assets/aot.webp";
import deathNotePoster from "@/assets/deathnote.webp";
import demonSlayerPoster from "@/assets/demonslayer.webp";
import narutoPoster from "@/assets/naruto.webp";
import onePiecePoster from "@/assets/onepiece.webp";

/* ── inlined from lab/spring ──────────────────────── */
/* ── one spring, for everything that settles ───────────────

   The maths was already on this bench twice, copied by hand:

   Humidity's wheel and Brightness's column both accumulate

   velocity toward a target, damp it, and snap when both the

   delta and the velocity fall under 0.02. Two copies is a

   coincidence; five would be a policy, so it comes out here

   before the elastic blocks are written against it.



   The two shipped copies are deliberately NOT refactored onto

   this. They work, they are tuned, and rewriting the innards

   of two live components to prove a point about duplication

   is how a good afternoon becomes a bad one. This is the one

   new code uses.



   Frames, not milliseconds. `dt` is expressed in sixtieths of

   a second and the damping is RAISED to it rather than

   multiplied by it, so a dropped frame decays the same amount

   of energy as the two frames it replaced. Multiplying is the

   version that makes a spring behave differently on a busy

   page, which is the hardest kind of bug to see.



   The loop parks itself the moment the value has settled.

   CLAUDE.md is not complimentary about the one permanent

   requestAnimationFrame already on this bench and there is no

   case for five more. */



/* 0..100 into the two numbers a spring actually has.



   50 is what Humidity and Brightness were tuned at, which is

   the rule every elastic knob on this bench follows — see

   lab/motion. Turn the panel to the middle and nothing has

   changed.



   Both ends have to be usable, which is what fixes the range:

   at 0 it is slow and heavy and still arrives, at 100 it is

   quick with a visible overshoot, and nowhere in between does

   it ring for longer than it takes to read. */

/* The pair is chosen by DAMPING RATIO and then written back

   as stiffness and decay, because the ratio is the thing a

   person is actually setting and the two numbers on their own

   do not say what they add up to.



     zeta = -ln(d) / (2 * sqrt(k))



   The first version of this ran 0.06..0.26 stiffness against

   0.93..0.74 decay, which reads as a sensible spread and is

   not one: it puts zeta between 0.15 and 0.16 across the

   WHOLE range, so every setting overshot by about sixty per

   cent and the knob only changed how fast it did it. Pull's

   return went 130px past its own resting position and lifted

   the content off the top of the card.



     0   → zeta ~0.85, heavy, arrives without a ring

     50  → zeta ~0.41, near where Humidity and Brightness sit

     100 → zeta ~0.20, lively, two visible rebounds



   Both ends shippable, which is the constraint that fixed the

   numbers rather than taste. */

const springOf = (tune: number) => ({
  /* stiffness: how hard it is pulled toward the target */
  k: 0.08 + (tune / 100) * 0.16,
  /* decay, per frame: how much of the velocity survives */
  d: 0.62 + (tune / 100) * 0.2,
});

/* Units matter. The snap threshold is absolute, so a caller

   works in pixels or in 0..100 — a spring driven over 0..1

   would be "settled" before it had visibly moved. */

function useSpring(target: number, tune = 50, instant = false) {
  const [at, setAt] = useState(target);
  const cur = useRef(target);
  const vel = useRef(0);
  const raf = useRef(0);

  useEffect(() => {
    if (instant) {
      cur.current = target;
      vel.current = 0;
      setAt(target);
      return;
    }
    const { k, d } = springOf(tune);
    let prev = 0;
    const tick = (t: number) => {
      const dt = prev ? clamp((t - prev) / 16.67, 0, 2.5) : 1;
      prev = t;
      vel.current += (target - cur.current) * k * dt;
      vel.current *= Math.pow(d, dt);
      cur.current += vel.current * dt;
      if (Math.abs(target - cur.current) < 0.02 && Math.abs(vel.current) < 0.02) {
        cur.current = target;
        vel.current = 0;
        setAt(target);
        raf.current = 0;
        return;
      }
      setAt(cur.current);
      raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf.current);
      raf.current = 0;
    };
    /* `tune` sits here beside `target` for the reason

       Brightness spells out: the loop closes over it, so

       without it a knob turned mid-flight would do nothing

       until something else restarted the effect. Restarting

       picks up from the refs, so it continues rather than

       snapping. */
  }, [target, tune, instant]);

  return at;
}

/* Read once, the way the wheel and the pill nav do. A

   preference, not a live input. */

const stillness = () =>
  typeof window !== "undefined" &&
  !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/* ── inlined from lab/motion ──────────────────────── */
/* ── elastic, as numbers a person can hold ─────────────────

   Several blocks here are the same idea in different clothes:

   something travels, stretches on the way, and overshoots

   when it lands. Their character lives in a duration and in

   one control point of a bezier — which is exactly the kind

   of thing nobody should have to name in order to tune.



   So the outside of every elastic knob is 0..100 and the

   inside is real units, and **50 is always what the component

   was already tuned to**. Turn every knob on the bench to the

   middle and nothing has changed. That is what makes these

   safe to expose: the default is not a number somebody has to

   remember, it is the middle of the slider.



   Both ends have to be shippable, which is the constraint

   that actually shapes these curves. The ranges below stop

   where the effect stops being the thing it is — a bar that

   moves in 40ms still reads as a bar snapping to a slot; one

   that moves in 20ms reads as broken. */

/* How long it takes, slower to faster, as a multiplier on

   whatever the component's own tuned duration is. 0 is a

   little over half again as slow, 100 is two and a half times

   as fast, 50 is exactly 1. */

const rate = (speed: number) => 1.6 - (speed / 100) * 1.2;

/* SHOTS was Bencho's own pictures, which is not licensed

   to travel. Point this at yours. */

/* This project's five local posters. They are 2:3-ish or

   wider; `cover` trims the difference, and the ring keeps the

   count the geometry below was tuned for. */

const SHOTS: { name: string; src: string }[] = [
  { name: "Attack on Titan", src: aotPoster },
  { name: "Death Note", src: deathNotePoster },
  { name: "Demon Slayer", src: demonSlayerPoster },
  { name: "Naruto", src: narutoPoster },
  { name: "One Piece", src: onePiecePoster },
];

export interface CarouselItem {
  name: string;
  src: string;
}

/* ══ Carousel ═════════════════════════════════════════════

   Cards on a turntable that drift at rest, give under the

   pointer, and can be swiped round.



   NOTHING EVER LEAVES THE FRAME, and that is the whole

   arrangement. This was a row twice — cards in a line, with

   the ones at the ends either dissolving into a mask or being

   cut by the edge of a box — and both are answers to the same

   question: what happens to a card when it runs out of block?

   A ring does not ask it. The cards go ROUND: out to one

   side, back and small, round to the other side, forward

   again. The furthest a card ever gets is the radius, which

   is a number this component chose, so there is no edge to

   treat and no box to put it in.



   IT IS THEREFORE ENDLESS. A row has a first card and a last

   one and has to decide what to do at each; a ring has

   neither, so the swipe never runs out and never rubber-bands.

   Swipe once and the front card shrinks and goes to the back

   while the next one comes forward — which is the motion he

   described, and it falls out of the geometry rather than

   being animated on top of it.



   THE ANGLE IS NOT TAKEN MODULO ANYTHING. `turn` counts up

   and down without limit and the angle is `(i - turn) * step`.

   Wrapping it to 0..360 would send a card the long way round

   the moment it crossed the seam, which is the one visible bug

   this arrangement can have — the same note the Pro sheet's

   reel carries, for the same reason.



   THREE MOTIONS, THREE ELEMENTS, ONE TRANSFORM EACH. The slot

   carries where the card is on the ring, the floater carries

   the drift, the card carries the tilt. They are nested

   rather than composed into one string because they are owned

   by three different things — the drag, a CSS animation and a

   pair of springs — and a single element cannot be written by

   three authors without one of them losing. */

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/* the card is the PICTURES' own ratio, near enough — 160x226

   is 0.708 against their 2:3, so `cover` trims about six per

   cent off the height. These are photographs with nothing at

   their top or bottom edge, and the card reading as a card

   rather than as a slat is worth the last few rows. */

const CARD_W = 206;
const CARD_H = 292;

/* ── the frame, and it is only a frame ─────────────────────

   No box, no clip, no mask. Nothing here hides its overflow,

   which is what makes the next decision affordable.



   ── SIZED FOR THE DEFAULT, NOT FOR THE EXTREMES ───────────

   This is the decision that matters on the wall. Sized to

   hold Spread 150 with Depth 0 and Float 100 — the widest the

   knobs can make the ring — the frame came to 520x404, and at

   the arrangement it actually SHIPS at that left 40px of air

   either side and 50 top and bottom. Measured. That is dead

   space the wall pays for on every card: a block is fitted to

   its column by its bounding BOX, so air inside the box is

   the block being drawn smaller.



   476x340 is the shipping ring plus about eighteen pixels of

   margin. The card is 37% of the frame where it was 28.6%,

   and the overlay draws it 9% bigger as well, because the fit

   there is LOCK over the larger side.



   What it costs: at the far corners of the knobs the ring

   paints a little outside the frame. Nothing clips, so it

   simply overlaps the padding the wall card keeps around a

   block, and only when Spread, Depth and Float are all at

   once at settings nobody ships. The same trade the Balance

   card makes when it stretches past its own measured box.



   The cards also keep growing faster than the frame, for the

   same reason: 160x226 in 440x340 was 24% of the frame in

   card, 188x266 in 474x384 was 27%, 206x292 in 476x340 is

   37%.



   Fixed at these two numbers, because a frame that grew with

   a knob would rescale the whole block every time one moved —

   which is the thing the ResizeObserver on the wall and the

   overlay would both do. */

const STAGE_W = 476;
const STAGE_H = 340;

const ORBIT = 138;

/* ── how much smaller the back of the ring is ──────────────

   Read as a percentage of the way to half size: 100 puts the

   card at the back at 0.5, which is where this sits. The knob

   runs to 150 — 0.25 — because the ceiling was the default's

   own value and that is a knob with nothing above it, so

   every setting was a step DOWN from where it shipped.



   `1 - depth / 200` rather than the arithmetic it replaced,

   which said the same thing with a 0.5 buried in it. */

const DEPTH = 100;
const DEPTH_MAX = 150;
const CORNER = 20;
const FLOAT = 15;
const SINK = 50;
const SETTLE = 50;

/* ── how far back the ring leans ───────────────────────────

   A card at the back sits this much higher than one at the

   front. Scale alone says smaller, which the eye can read as

   further away OR as literally smaller; a card that also

   rides UP as it recedes is unmistakably going back, because

   that is what a ring seen from slightly above does. It costs

   one term and it is most of what makes the depth read.



   38 rather than 22 for a second reason: at 22 the card at

   the very back was invisible — 226 tall drawn at 0.75 and

   lifted 22 puts its top edge 6px BELOW the front card's, so

   one of the four was hidden completely at rest. At 38 it

   clears by ten, and seeing something behind is what tells

   you the ring goes round. */

const LEAN = 38;

/* how many px of drag turn the ring one position */

const PULL = 140;

/* how far ahead of the release the throw looks, in ms of

   travel. It is what makes a short fast flick move a card:

   without it a swipe is judged on distance alone and a quick

   one that barely moved counts for nothing. */

const TOSS = 150;
/* and how many it may skip. A flick can carry two; past that

   the ring blurs and you have lost your place on it. */

const MOST = 2;

const BASE = 620;

/* ── the pictures ARE the count ────────────────────────────

   It was a 3..6 knob while the cards were coloured faces,

   which is a knob you can only have when the cards carry

   nothing: with photographs, one more card than pictures has

   to be one of them a second time, and the same picture twice

   on one ring reads as a bug rather than as a setting. So the

   number of cards is `SHOTS.length` and nothing else —

   add a file, run the script, and the ring has another

   position. Five today.



   Five is also the better ring. With four, one card sits at

   180 degrees, which is directly behind the front one and out

   of sight; at 72-degree steps nothing is ever exactly

   behind anything, so every card is at least partly visible

   at rest and the ring reads as a ring rather than as three

   cards and a rumour.



   They are inlined by scripts/carousel.sh — drop new files in

   src/assets/carousel and run it. The order is the filenames

   sorted, so renaming one moves it. */

/* (In this project the five posters are imported above

   directly — there is no build script — but the count is

   still five, which is what the angles and periods want.) */

const N = SHOTS.length;

/* ── which one is at the front when it opens ───────────────

   BY NAME, not by index. The order is whatever the filenames

   sort to, so an index here would be a number that silently

   means a different picture the day somebody adds a file —

   and "the card it opens on" is a decision, not an accident

   of the alphabet. Falls back to the middle of the ring if

   the name is not there, which is where it used to open. */

const FRONT = "Demon Slayer";

const OPENS_ON = (() => {
  const i = SHOTS.findIndex((s) => s.name === FRONT);
  return i < 0 ? Math.floor((N - 1) / 2) : i;
})();

/* ── every card sits at its own angle ──────────────────────

   Numbers that are not a pattern: no two the same, no

   symmetry to spot, and they do not alternate. A ring where

   the angles went -4, +4, -4, +4 is an arrangement somebody

   made; numbers that are merely different are a handful of

   photographs somebody put down.



   There is one per picture. It has to be — `i % ANGLE.length`

   would wrap a fifth card onto the first card's angle, and

   two of five sharing an angle is the pattern this list

   exists to avoid.



   They can be this generous again now the cards are on a

   ring. On a row an angle cost width — a turned card sweeps

   its corner sideways into its neighbour's air — and the

   spread knob's floor had to pay for it. Cards at different

   depths are allowed to overlap; that is what depth looks

   like. */

const ANGLE = [-4.2, 2.6, -1.4, 3.8, 1.7];

/* the drift's periods, deliberately awkward so no two cards

   are ever doing the same thing. See the note in index.css. */

const PERIOD = [4.7, 5.9, 6.7, 5.3, 7.1, 6.1];

type Spot = { x: number; y: number; s: number; z: number };

/* ── where a card sits, given where the ring is ────────────

   ONE function, read by the first paint and by the drag both.

   The drag writes transforms straight to the nodes — a render

   per pointermove and the ring visibly trails the finger — so

   there are two callers, and if they were two pieces of code

   they would drift apart the first time the geometry changed.



   `f` is the whole of it: 1 at the front, 0 at the back, and

   it drives the size, the lean and the paint order together.

   Position from the ANGLE rather than from a table of four

   places is what makes the transitions free — the card

   leaving swings out and back, the card arriving swings in

   and forward, and the one behind crosses without any of them

   knowing about the others. */

const spotOf = (i: number, turn: number, orbit: number, depth: number): Spot => {
  const th = (i - turn) * ((Math.PI * 2) / N);
  const f = (Math.cos(th) + 1) / 2;
  return {
    x: Math.sin(th) * orbit,
    y: -(1 - f) * LEAN,
    s: mix(1 - clamp(depth, 0, DEPTH_MAX) / 200, 1, f),
    /* ── paint order is a z-index, by hand ──────────────

       Everything here is 2D — scale and offset, not

       translateZ — so nothing sorts itself and a card would

       otherwise paint in DOM order and sit over the one in

       front of it. `f` already knows which is nearer. */
    z: Math.round(f * 100),
  };
};

const write = (el: HTMLElement, sp: Spot, angle: number) => {
  /* NO OPACITY IS WRITTEN HERE. The cards used to fade with

     distance, which meant dragging dimmed and lit every one of

     them — the whole block pulsed on a gesture that should

     only move things round. Size, lean and paint order say

     which is in front; none of them touch the picture. */
  el.style.transform = `translate(-50%, -50%) translate(${sp.x.toFixed(2)}px, ${sp.y.toFixed(2)}px) rotate(${angle}deg) scale(${sp.s.toFixed(4)})`;
  el.style.zIndex = String(sp.z);
};

const out = (t: number) => 1 - (1 - t) ** 4;

const mod = (v: number, m: number) => ((v % m) + m) % m;

export function Carousel({
  /* the pictures this project wants on the ring. Supplied by
     the trending card; with nothing supplied the five local
     posters above are used, which is the arrangement the
     numbers were tuned for. */
  items: supplied,
  /* how far out to the sides the ring reaches, in px */
  orbit = ORBIT,
  /* how much smaller the back of the ring is, 0..100 */
  depth = DEPTH,
  corner = CORNER,
  /* how much they drift at rest, 0..100 — 0 is a still ring,

     which is a real setting and not a broken one */
  float = FLOAT,
  /* how deep the pointer presses, 0..100 */
  sink = SINK,
  /* how quickly a swipe settles, 0..100 */
  settle = SETTLE,
  /* ── seconds for one whole turn of the ring ──────────────

     0 is off, and off is the default: on the bench this ring

     is a thing you push, and one that also drifts round on its

     own would be answering a gesture nobody made. It is here

     for the places the carousel is a PICTURE rather than a

     control — the Pro sheet, today — where it has to carry

     itself because nobody is going to touch it. */
  spin = 0,
  /* the front card was activated (click, tap, Enter). The
     caller decides whether that opens a title, a page, or
     nothing at all. */
  onOpen,
}: {
  items?: CarouselItem[];
  orbit?: number;
  depth?: number;
  corner?: number;
  float?: number;
  sink?: number;
  settle?: number;
  spin?: number;
  onOpen?: (item: CarouselItem, index: number) => void;
} = {}) {
  const items = supplied && supplied.length ? supplied : SHOTS;
  const count = items.length;
  const still = useMemo(stillness, []);

  const slots = useRef<(HTMLDivElement | null)[]>([]);

  /* The default ring opens where OPENS_ON says; a supplied
     ring opens on the same name if it is there, otherwise the
     middle of its own count. */
  const openAt = useMemo(() => {
    const i = items.findIndex((s) => s.name === FRONT);
    if (i >= 0) return i;
    return supplied ? Math.floor(Math.max(0, count - 1) / 2) : OPENS_ON;
  }, [items, supplied, count]);

  /* ── where the ring is, and it is a REF ──────────────────

     A continuous position in card-steps: 0 puts the first

     card at the front, 1.5 is halfway between the second and

     third. It changes every frame of a drag, which is exactly

     the value that must not be state — React renders when a

     knob moves, the ring is painted.



     It is NOT clamped and NOT wrapped. See the note at the

     top: this is the number a modulo would ruin. */
  const turn = useRef(openAt);
  /* Where the ring is HEADED. Arrow taps and dot taps stack on
     this rather than on `turn`, which is still mid-flight. */
  const dest = useRef(openAt);
  const raf = useRef(0);
  const spinRaf = useRef(0);
  const drag = useRef<{
    x0: number; t0: number; last: number; t: number; vx: number; moved: boolean;
  } | null>(null);
  const [held, setHeld] = useState(false);

  const frameRef = useRef<HTMLDivElement>(null);
  const fitRef = useRef(1);
  const [fit, setFit] = useState(1);

  const frontRef = useRef(openAt);
  const [front, setFront] = useState(openAt);

  const cleanupRef = useRef<() => void>(() => {});
  const downIndexRef = useRef(-1);
  const suppressClickRef = useRef(false);

  /* `sink` is the one thing here that genuinely wants a
     spring: the ring gives under a press and comes back, and
     the eye reads the overshoot as weight. It is expressed in
     0..100 like every other knob, and the CSS turns it into a
     few per cent of scale. */
  const press = useSpring(held ? sink : 0, 50, still);

  const angleAt = useCallback((i: number) => {
    if (i < ANGLE.length) return ANGLE[i];
    /* The default ring is five, so the list above is one per
       picture. A caller that supplies more keeps a stable tilt
       instead of collapsing every extra card onto one angle. */
    return ANGLE[i % ANGLE.length] + Math.floor(i / ANGLE.length) * 0.9;
  }, []);

  const paint = useCallback(
    (at = turn.current) => {
      if (!count) return;
      for (let i = 0; i < count; i++) {
        const el = slots.current[i];
        if (!el) continue;
        const sp = spotOf(i, at, orbit, depth);
        write(el, sp, angleAt(i));
      }
      const next = mod(Math.round(at), count);
      if (next !== frontRef.current) {
        frontRef.current = next;
        setFront(next);
      }
    },
    [count, orbit, depth, angleAt]
  );

  /* The first paint is a layout effect, not a frame later, so
     the cards never appear stacked in the middle. A new ring
     (live trending arriving over the fallback, or a caller
     changing the list) re-opens where it is meant to; the same
     ring keeps the position the visitor left it at. */
  const lastRing = useRef(`${count}:${openAt}:${items[0]?.name ?? ""}`);
  useLayoutEffect(() => {
    const key = `${count}:${openAt}:${items[0]?.name ?? ""}`;
    if (lastRing.current !== key) {
      lastRing.current = key;
      turn.current = openAt;
      dest.current = openAt;
      frontRef.current = openAt;
      setFront(openAt);
    }
    paint(turn.current);
  }, [count, openAt, items, paint]);

  /* The stage is a fixed 476x340 coordinate system; inside a
     narrower card it is scaled down as one piece, which keeps
     every relationship in spotOf intact. */
  useLayoutEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const measure = () => {
      const next = clamp(el.clientWidth / STAGE_W, 0.5, 1);
      fitRef.current = next;
      setFit(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const stopGlide = useCallback(() => {
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = 0;
  }, []);

  /* A programmatic turn is an ease, not a spring: the ring is
     discrete and the target is a whole card, so an overshoot
     would show the next card leaning in and then leaving
     again. `rate` scales BASE by the settle knob, `out` is the
     quart that makes the last few degrees quiet. */
  const glideTo = useCallback(
    (target: number) => {
      stopGlide();
      dest.current = target;
      const from = turn.current;
      if (Math.abs(target - from) < 0.001) {
        if (from !== target) {
          turn.current = target;
          paint(target);
        }
        return;
      }
      if (still) {
        turn.current = target;
        paint(target);
        return;
      }
      const span = Math.min(MOST, Math.max(1, Math.abs(target - from)));
      const dur = BASE * rate(settle) * span;
      const t0 = performance.now();
      const step = (now: number) => {
        const p = clamp((now - t0) / dur, 0, 1);
        turn.current = mix(from, target, out(p));
        paint(turn.current);
        if (p < 1) {
          raf.current = requestAnimationFrame(step);
        } else {
          raf.current = 0;
          turn.current = target;
          paint(target);
        }
      };
      raf.current = requestAnimationFrame(step);
    },
    [paint, settle, still, stopGlide]
  );

  const nudge = useCallback(
    (dir: number) => {
      glideTo(dest.current + dir);
    },
    [glideTo]
  );

  /* Shortest way round, using the continuous `turn`. The
     modulo is only ever a distance calculation here; it is
     never written back to the ring. */
  const turnToCard = useCallback(
    (i: number) => {
      if (!count) return;
      const base = dest.current;
      let delta = mod(i - base, count);
      if (delta > count / 2) delta -= count;
      glideTo(base + delta);
    },
    [count, glideTo]
  );

  const activate = useCallback(
    (i: number) => {
      if (i < 0 || !count) return;
      const frontNow = mod(Math.round(turn.current), count);
      if (i === frontNow) {
        onOpen?.(items[i], i);
        return;
      }
      turnToCard(i);
    },
    [count, items, onOpen, turnToCard]
  );

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      nudge(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      nudge(1);
    }
  };

  /* ── the drag ──────────────────────────────────────────────
     Pointer moves are listened for on the window, not the
     stage: a fast flick regularly leaves the frame before it
     is released, and a lost pointerup leaves the ring stuck
     between two cards. Node transforms are written directly
     in `move`; React is not re-rendered per frame. */
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    cleanupRef.current();
    const hit = (e.target as HTMLElement).closest?.("[data-carousel-index]") as HTMLElement | null;
    downIndexRef.current = hit ? Number(hit.dataset.carouselIndex) : -1;
    stopGlide();
    drag.current = {
      x0: e.clientX,
      t0: performance.now(),
      last: performance.now(),
      t: turn.current,
      vx: 0,
      moved: false,
    };
    setHeld(true);

    const move = (ev: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      const now = performance.now();
      const next = d.t - (ev.clientX - d.x0) / (fitRef.current || 1) / PULL;
      d.vx = (next - turn.current) / Math.max(1, now - d.last);
      d.last = now;
      if (Math.abs(ev.clientX - d.x0) > 4) d.moved = true;
      turn.current = next;
      paint(next);
    };

    const finish = (cancelled: boolean) => {
      cleanupRef.current();
      const d = drag.current;
      drag.current = null;
      setHeld(false);
      if (!d) return;
      if (cancelled) {
        glideTo(Math.round(turn.current));
        return;
      }
      if (!d.moved) {
        glideTo(Math.round(turn.current));
        activate(downIndexRef.current);
        /* The browser still fires a click on the card after
           pointerup. The activation above already happened, so
           swallow that click; keyboard activation never comes
           through here and remains untouched. */
        suppressClickRef.current = true;
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 350);
        return;
      }
      /* A flick is judged on where it was going, not only on
         where it stopped — that is what makes a short, fast
         gesture move a card. MOST caps the throw. */
      const base = Math.round(turn.current);
      const projected = turn.current + d.vx * TOSS;
      const target = clamp(Math.round(projected), base - MOST, base + MOST);
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 350);
      glideTo(target);
    };

    const up = () => finish(false);
    const cancel = () => finish(true);
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      cleanupRef.current = () => {};
    };
    cleanupRef.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  };

  /* Spin is opt-in and never runs at rest in this project. It
     still parks itself when the tab cannot show it: `held`
     stops it during a drag, and reduced-motion turns it off. */
  useEffect(() => {
    if (spin <= 0 || still || held) return;
    let last = 0;
    const tick = (now: number) => {
      if (!last) last = now;
      const dt = now - last;
      last = now;
      turn.current += dt / (spin * 1000);
      paint(turn.current);
      spinRaf.current = requestAnimationFrame(tick);
    };
    spinRaf.current = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(spinRaf.current);
      spinRaf.current = 0;
      last = 0;
    };
  }, [spin, still, held, paint]);

  useEffect(
    () => () => {
      cleanupRef.current();
      stopGlide();
      cancelAnimationFrame(spinRaf.current);
    },
    [stopGlide]
  );

  if (!count) return null;

  return (
    <div
      className={`carousel carousel-perf ${held ? "is-held" : ""}`}
      style={
        {
          "--corner": `${corner}px`,
          "--sink": press,
          "--sway": `${(float / 100) * 7}px`,
        } as CSSProperties
      }
      role="region"
      aria-roledescription="carousel"
      aria-label="Trending anime"
    >
      <div className="carousel__frame" ref={frameRef} style={{ height: STAGE_H * fit }}>
        <div
          className="carousel__stage"
          style={{ transform: `scale(${fit})` }}
          onPointerDown={onPointerDown}
          onKeyDown={onKeyDown}
          tabIndex={0}
          aria-label="Trending cards. Drag, or use the left and right arrow keys."
        >
          {items.map((item, i) => (
            <div
              key={`${item.name}-${i}`}
              ref={(el) => {
                slots.current[i] = el;
              }}
              className="carousel__slot"
              style={{ width: CARD_W, height: CARD_H }}
            >
              <div
                className={`carousel__floater ${float === 0 ? "is-still" : ""}`}
                style={
                  {
                    "--period": `${PERIOD[i % PERIOD.length]}s`,
                    "--delay": `${-i * 0.6}s`,
                  } as CSSProperties
                }
              >
                <button
                  type="button"
                  data-carousel-index={i}
                  className={`carousel__card ${i === front ? "is-front" : ""}`}
                  onClick={() => {
                    if (suppressClickRef.current) return;
                    activate(i);
                  }}
                  aria-label={i === front ? `${item.name} — open` : `${item.name} — bring to front`}
                  tabIndex={i === front ? 0 : -1}
                  draggable={false}
                >
                  <img
                    src={item.src}
                    alt={item.name}
                    loading={i === front ? "eager" : "lazy"}
                    decoding="async"
                    fetchPriority={i === front ? "high" : "low"}
                    draggable={false}
                  />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="carousel__ui">
        <button
          type="button"
          className="carousel__arrow"
          onClick={() => nudge(-1)}
          aria-label="Previous card"
        >
          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
            <path
              d="M10.2 3.4 5.6 8l4.6 4.6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>

        <div className="carousel__caption" aria-live="polite">
          <button
            type="button"
            className="carousel__name"
            onClick={() => onOpen?.(items[front], front)}
            disabled={!onOpen}
          >
            {items[front]?.name ?? ""}
          </button>
          <div className="carousel__dots" role="group" aria-label="Choose a card">
            {items.map((item, i) => (
              <button
                key={`${item.name}-dot-${i}`}
                type="button"
                className={`carousel__dot ${i === front ? "is-on" : ""}`}
                onClick={() => turnToCard(i)}
                aria-label={item.name}
                aria-current={i === front ? "true" : undefined}
              />
            ))}
          </div>
        </div>

        <button
          type="button"
          className="carousel__arrow"
          onClick={() => nudge(1)}
          aria-label="Next card"
        >
          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
            <path
              d="M5.8 3.4 10.4 8l-4.6 4.6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </div>
    </div>
  );
}

export default Carousel;
