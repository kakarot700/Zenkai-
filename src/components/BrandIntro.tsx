import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router-dom";
import { BRAND_LOGO } from "@/lib/brandLogos";
import {
  evaluateIntroFrame,
  INTRO_STORAGE_KEY,
  shouldPlayBrandIntro,
} from "@/lib/brandIntroLogic";
import { isCapacitorAndroid, type RuntimeWindowLike } from "@/lib/pwa";

/** Per-process guard so Android cold starts always play once, never on route transitions. */
let hasPlayedThisProcess = false;

/**
 * Synthesizes a whisper-clean, zero-asset crystalline studio chord matching the
 * obsidian liquid-chrome aesthetic. Fails silently if browser autoplay policy
 * suspends audio — zero console warnings, zero external media requests.
 */
function playTheatricalChime(): () => void {
  if (typeof window === "undefined") return () => undefined;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return () => undefined;

  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioCtx();
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => undefined);
    }
    if (ctx.state !== "running") {
      void ctx.close().catch(() => undefined);
      return () => undefined;
    }

    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, now);
    master.gain.exponentialRampToValueAtTime(0.09, now + 0.35);
    master.gain.exponentialRampToValueAtTime(0.045, now + 1.5);
    master.gain.exponentialRampToValueAtTime(0.0001, now + 2.6);

    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(620, now);
    filter.frequency.exponentialRampToValueAtTime(2600, now + 0.95);
    filter.frequency.exponentialRampToValueAtTime(980, now + 2.5);

    filter.connect(master);
    master.connect(ctx.destination);

    // Warm obsidian D-minor-9 studio swell (D3 + A3 + E4 + A4 + D5 shimmer)
    const voices: { freq: number; type: OscillatorType; gain: number; delay: number }[] = [
      { freq: 146.83, type: "sine", gain: 0.48, delay: 0 },
      { freq: 220.0, type: "sine", gain: 0.28, delay: 0.04 },
      { freq: 329.63, type: "triangle", gain: 0.14, delay: 0.12 },
      { freq: 587.33, type: "sine", gain: 0.12, delay: 0.22 },
      { freq: 880.0, type: "sine", gain: 0.06, delay: 0.36 },
    ];

    for (const v of voices) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = v.type;
      osc.frequency.setValueAtTime(v.freq, now + v.delay);
      g.gain.setValueAtTime(0.0001, now + v.delay);
      g.gain.exponentialRampToValueAtTime(v.gain, now + v.delay + 0.32);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 2.55);
      osc.connect(g);
      g.connect(filter);
      osc.start(now + v.delay);
      osc.stop(now + 2.65);
    }

    const activeCtx = ctx;
    return () => {
      try {
        master.gain.cancelScheduledValues(activeCtx.currentTime);
        master.gain.exponentialRampToValueAtTime(0.0001, activeCtx.currentTime + 0.14);
        window.setTimeout(() => {
          void activeCtx.close().catch(() => undefined);
        }, 180);
      } catch {
        void activeCtx.close().catch(() => undefined);
      }
    };
  } catch {
    if (ctx) void ctx.close().catch(() => undefined);
    return () => undefined;
  }
}

function drawDiamondStarFlare(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  intensity: number,
  tintHex: string
) {
  if (intensity <= 0.01) return;

  ctx.save();
  ctx.translate(x, y);
  ctx.globalCompositeOperation = "lighter";
  ctx.globalAlpha = intensity;

  // Soft chromatic bloom
  const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, radius * 0.95);
  glow.addColorStop(0, "rgba(255, 255, 255, 0.92)");
  glow.addColorStop(0.24, `${tintHex}88`);
  glow.addColorStop(0.62, `${tintHex}1f`);
  glow.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(0, 0, radius * 0.95, 0, Math.PI * 2);
  ctx.fill();

  // Razor-sharp anamorphic horizontal & vertical spikes
  const drawSpike = (length: number, thickness: number, angle: number) => {
    ctx.save();
    ctx.rotate(angle);
    const grad = ctx.createLinearGradient(-length, 0, length, 0);
    grad.addColorStop(0, "rgba(255,255,255,0)");
    grad.addColorStop(0.42, `${tintHex}80`);
    grad.addColorStop(0.5, "rgba(255,255,255,0.98)");
    grad.addColorStop(0.58, `${tintHex}80`);
    grad.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(0, 0, length, thickness, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  drawSpike(radius * 1.45, Math.max(1.1, radius * 0.042), 0);
  drawSpike(radius * 0.85, Math.max(1.0, radius * 0.036), Math.PI / 2);
  drawSpike(radius * 0.42, Math.max(0.8, radius * 0.025), Math.PI / 4);
  drawSpike(radius * 0.42, Math.max(0.8, radius * 0.025), -Math.PI / 4);

  ctx.restore();
}

function paintTheatricalObsidianEmblem(
  ctx: CanvasRenderingContext2D,
  size: number,
  tSec: number,
  img: HTMLImageElement | null
) {
  ctx.clearRect(0, 0, size, size);
  const f = evaluateIntroFrame(tSec);
  const cx = size * 0.5;
  const cy = size * 0.5;

  // 1. Orbiting dual-chromatic studio rim aura (sapphire blue & molten amber)
  const orbitR = size * 0.14;
  const blueX = cx - Math.cos(f.orbitAngle) * orbitR;
  const blueY = cy - Math.sin(f.orbitAngle) * orbitR * 0.72;
  const amberX = cx + Math.cos(f.orbitAngle) * orbitR;
  const amberY = cy + Math.sin(f.orbitAngle) * orbitR * 0.72;

  ctx.save();
  ctx.globalAlpha = f.auraIntensity;
  ctx.globalCompositeOperation = "screen";

  const blueAura = ctx.createRadialGradient(blueX, blueY, size * 0.02, blueX, blueY, size * 0.42);
  blueAura.addColorStop(0, "rgba(59, 130, 246, 0.34)");
  blueAura.addColorStop(0.45, "rgba(37, 99, 235, 0.14)");
  blueAura.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = blueAura;
  ctx.fillRect(0, 0, size, size);

  const amberAura = ctx.createRadialGradient(amberX, amberY, size * 0.02, amberX, amberY, size * 0.38);
  amberAura.addColorStop(0, "rgba(255, 123, 28, 0.28)");
  amberAura.addColorStop(0.45, "rgba(234, 88, 12, 0.10)");
  amberAura.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = amberAura;
  ctx.fillRect(0, 0, size, size);
  ctx.restore();

  // 2. Frameless 3D Liquid-Chrome Obsidian Z composited directly into pure black
  const drawSize = size * 0.84 * f.scale;
  const dx = cx - drawSize * 0.5;
  const dy = cy - drawSize * 0.5;

  ctx.save();
  ctx.globalAlpha = f.reveal;
  if (img && img.complete && img.naturalWidth > 0) {
    // Use `lighten` so the #000000 backdrop of the studio render vanishes seamlessly
    // into the pure OLED #000000 stage while preserving every chrome bevel & shadow.
    ctx.globalCompositeOperation = "lighten";
    ctx.drawImage(img, dx, dy, drawSize, drawSize);
  }
  ctx.restore();

  // 3. Sweeping diagonal prismatic specular light beam across the metallic bevels
  if (f.causticProgress >= 0 && f.causticProgress <= 1) {
    const p = f.causticProgress;
    const beamAlpha = Math.sin(p * Math.PI) * 0.62 * f.reveal;
    const sweepX = cx + (p - 0.5) * drawSize * 1.45;
    ctx.save();
    // Soft circular clip around the Z core so light never illuminates empty black corners
    ctx.beginPath();
    ctx.arc(cx, cy, drawSize * 0.43, 0, Math.PI * 2);
    ctx.clip();
    ctx.translate(sweepX, cy);
    ctx.rotate(0.54);
    ctx.globalCompositeOperation = "screen";
    ctx.globalAlpha = beamAlpha;
    const beam = ctx.createLinearGradient(-drawSize * 0.24, 0, drawSize * 0.24, 0);
    beam.addColorStop(0, "rgba(0,0,0,0)");
    beam.addColorStop(0.28, "rgba(96, 165, 250, 0.42)");
    beam.addColorStop(0.5, "rgba(255, 255, 255, 0.72)");
    beam.addColorStop(0.72, "rgba(255, 138, 61, 0.36)");
    beam.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = beam;
    ctx.fillRect(-drawSize * 0.26, -drawSize * 0.7, drawSize * 0.52, drawSize * 1.4);
    ctx.restore();
  }

  // 4. Precision anamorphic 4-point star-flare glints on the sculpted Z corners
  drawDiamondStarFlare(
    ctx,
    dx + drawSize * 0.715,
    dy + drawSize * 0.255,
    drawSize * 0.145,
    f.topRightFlare,
    "#ff9f43"
  );
  drawDiamondStarFlare(
    ctx,
    dx + drawSize * 0.285,
    dy + drawSize * 0.735,
    drawSize * 0.13,
    f.bottomLeftFlare,
    "#60a5fa"
  );
}

interface BrandIntroProps {
  /** Force playback (used when replaying the launch intro from Settings). */
  forcePlay?: boolean;
  onComplete?: () => void;
}

/**
 * Theatrical Pure-Obsidian Zenkai Launch Opening Screen.
 *
 * Designed for seamless handoff from Android's pure-#000000 native splash
 * screen into a frameless, 60fps 3D Liquid-Chrome `Z` studio reveal with
 * orbiting sapphire/amber lighting, corner star-flares, and silk cinema dissolve.
 */
export default function BrandIntro({ forcePlay = false, onComplete }: BrandIntroProps) {
  const { pathname } = useLocation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const [phase, setPhase] = useState<"playing" | "exiting" | "done">(() => {
    if (typeof window === "undefined") return "done";
    const androidApp = isCapacitorAndroid(window as unknown as RuntimeWindowLike);
    let seenInSessionStorage = false;
    try {
      seenInSessionStorage = sessionStorage.getItem(INTRO_STORAGE_KEY) === "1";
    } catch {
      seenInSessionStorage = false;
    }
    const shouldPlay = shouldPlayBrandIntro({
      forcePlay,
      isAndroidApp: androidApp,
      pathname,
      search: window.location.search,
      hash: window.location.hash,
      reducedMotion: Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches),
      hasPlayedInMemory: hasPlayedThisProcess,
      seenInSessionStorage,
    });
    return shouldPlay ? "playing" : "done";
  });

  const isActive = phase === "playing" || phase === "exiting";

  useEffect(() => {
    if (!isActive) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const cssSize = 360;
    canvas.width = Math.round(cssSize * dpr);
    canvas.height = Math.round(cssSize * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const img = new Image();
    img.referrerPolicy = "no-referrer";
    img.src = BRAND_LOGO.image;

    const start = performance.now();
    paintTheatricalObsidianEmblem(ctx, cssSize, 0.04, img);

    let raf = 0;
    const tick = (now: number) => {
      paintTheatricalObsidianEmblem(ctx, cssSize, (now - start) / 1000, img);
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [isActive]);

  useEffect(() => {
    if (phase !== "playing") return;
    if (!forcePlay) {
      hasPlayedThisProcess = true;
      try {
        sessionStorage.setItem(INTRO_STORAGE_KEY, "1");
      } catch {
        // ignore storage errors
      }
    }

    const androidApp = isCapacitorAndroid(window as unknown as RuntimeWindowLike);
    const stopChime = androidApp || forcePlay ? playTheatricalChime() : () => undefined;
    const exitTimer = window.setTimeout(() => setPhase("exiting"), 3000);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === " " || e.key === "Enter") {
        setPhase("exiting");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      stopChime();
      window.clearTimeout(exitTimer);
      window.removeEventListener("keydown", onKey);
    };
  }, [phase, forcePlay]);

  const didNotifyCompleteRef = useRef(false);

  useEffect(() => {
    if (phase !== "exiting") return;
    const t = window.setTimeout(() => {
      setPhase("done");
    }, 520);
    return () => window.clearTimeout(t);
  }, [phase]);

  useEffect(() => {
    if (phase !== "done" || didNotifyCompleteRef.current) return;
    didNotifyCompleteRef.current = true;
    onCompleteRef.current?.();
  }, [phase]);

  if (!isActive || typeof document === "undefined") return null;

  return createPortal(
    <div
      role="presentation"
      data-testid="zenkai-brand-intro"
      data-phase={phase}
      onClick={() => setPhase("exiting")}
      className={`zenkai-intro fixed inset-0 z-[9999] flex flex-col items-center justify-center overflow-hidden bg-black select-none ${
        phase === "exiting"
          ? "zenkai-intro--exit pointer-events-none"
          : "cursor-pointer"
      }`}
    >
      {/* Frameless studio obsidian stage */}
      <div className="relative z-10 flex flex-col items-center">
        <canvas
          ref={canvasRef}
          aria-label="Zenkai opening animation"
          className="h-[min(78vw,320px)] w-[min(78vw,320px)] sm:h-[360px] sm:w-[360px]"
        />

        <div className="zenkai-intro__wordmark -mt-3 flex flex-col items-center text-center">
          <span
            aria-hidden="true"
            className="zenkai-intro__hairline mb-4 block h-px w-24"
          />
          <p className="text-[32px] font-semibold leading-none tracking-[-0.04em] text-white/95 sm:text-[38px]">
            zenkai<span style={{ color: BRAND_LOGO.wordmarkDot }}>.</span>
          </p>
        </div>
      </div>
    </div>,
    document.body
  );
}
