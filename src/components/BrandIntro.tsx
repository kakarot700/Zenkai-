import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router-dom";
import useGlassPreferences from "@/lib/glassPreferences";
import { getBrandLogoEdition, type BrandLogoEdition } from "@/lib/brandLogos";

const INTRO_KEY = "zenkai-intro-seen-v1";

function paintOpticalSweep(
  ctx: CanvasRenderingContext2D,
  size: number,
  tSec: number,
  edition: BrandLogoEdition,
  img: HTMLImageElement | null
) {
  ctx.clearRect(0, 0, size, size);

  const enter = Math.min(1, Math.max(0, tSec / 0.42));
  const ease = 1 - Math.pow(1 - enter, 3);
  const scale = 0.88 + 0.12 * ease;
  const cx = size * 0.5;
  const cy = size * 0.5;

  // Ambient halo behind emblem
  const haloShift = Math.sin(tSec * 2.1) * size * 0.08;
  const halo = ctx.createRadialGradient(
    cx + haloShift,
    cy,
    size * 0.04,
    cx + haloShift,
    cy,
    size * 0.48
  );
  halo.addColorStop(0, `${edition.accentPrimary}38`);
  halo.addColorStop(0.5, `${edition.accentSecondary}1f`);
  halo.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, size, size);

  // Squircle emblem card with smooth optical clip & real-time light sweep
  const tileSize = size * 0.66 * scale;
  const x = (size - tileSize) * 0.5;
  const y = (size - tileSize) * 0.5;
  const r = tileSize * 0.25;

  ctx.save();
  ctx.globalAlpha = 0.2 + 0.8 * ease;

  // Soft studio elevation shadow
  ctx.shadowColor = "rgba(0, 0, 0, 0.72)";
  ctx.shadowBlur = size * 0.14;
  ctx.shadowOffsetY = size * 0.04;

  const clip = new Path2D();
  clip.roundRect(x, y, tileSize, tileSize, r);
  ctx.fillStyle = edition.themeColor;
  ctx.fill(clip);

  // Clip interior for 3D emblem + live dispersion sheen
  ctx.save();
  ctx.shadowColor = "transparent";
  ctx.clip(clip);

  if (img && img.complete && img.naturalWidth > 0) {
    // Subtle breathing zoom inside the 3D render
    const zoom = 1.04 + 0.03 * Math.sin(tSec * 1.6);
    const drawW = tileSize * zoom;
    const drawH = tileSize * zoom;
    ctx.drawImage(img, cx - drawW * 0.5, cy - drawH * 0.5, drawW, drawH);
  }

  // Sweeping chromatic dispersion caustic beam across the 3D bevels
  const wave = ((tSec * 0.72 + 0.06) % 1.45) - 0.22;
  const sweepX = x + wave * tileSize * 1.25;
  ctx.save();
  ctx.translate(sweepX, cy);
  ctx.rotate(0.42);
  ctx.globalCompositeOperation = "screen";
  const beam = ctx.createLinearGradient(-tileSize * 0.34, 0, tileSize * 0.34, 0);
  beam.addColorStop(0.0, "rgba(0,0,0,0)");
  beam.addColorStop(0.28, `${edition.accentPrimary}66`);
  beam.addColorStop(0.46, "rgba(255,255,255,0.48)");
  beam.addColorStop(0.54, "rgba(255,255,255,0.62)");
  beam.addColorStop(0.72, `${edition.accentSecondary}5c`);
  beam.addColorStop(1.0, "rgba(0,0,0,0)");
  ctx.fillStyle = beam;
  ctx.fillRect(-tileSize * 0.36, -tileSize, tileSize * 0.72, tileSize * 2);
  ctx.restore();

  // Secondary micro-glint catchlight traveling diagonally
  const glintT = (tSec * 0.85) % 1.6;
  if (glintT < 1) {
    const gx = x + glintT * tileSize;
    const gy = y + (1 - glintT * 0.7) * tileSize;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const glint = ctx.createRadialGradient(gx, gy, 0, gx, gy, tileSize * 0.28);
    glint.addColorStop(0, "rgba(255,255,255,0.55)");
    glint.addColorStop(0.4, `${edition.accentPrimary}28`);
    glint.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = glint;
    ctx.fillRect(x, y, tileSize, tileSize);
    ctx.restore();
  }

  ctx.restore(); // end clip

  // Precision 1px optical rim bevel catching the moving light
  ctx.shadowColor = "transparent";
  const rim = ctx.createLinearGradient(
    x + wave * tileSize - tileSize * 0.4,
    y,
    x + wave * tileSize + tileSize * 0.4,
    y + tileSize
  );
  rim.addColorStop(0, "rgba(255,255,255,0.16)");
  rim.addColorStop(0.35, `${edition.accentPrimary}cc`);
  rim.addColorStop(0.5, "rgba(255,255,255,0.92)");
  rim.addColorStop(0.68, `${edition.accentSecondary}cc`);
  rim.addColorStop(1, "rgba(255,255,255,0.14)");
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = rim;
  ctx.stroke(clip);

  ctx.restore();
}

interface BrandIntroProps {
  /** Force playback (used when replaying the launch intro from Settings). */
  forcePlay?: boolean;
  onComplete?: () => void;
}

/**
 * Adaptive 60fps Zenkai Cinema Launch Intro.
 *
 * Renders the user's active wallpaper's bespoke 3D Zenkai emblem with a
 * real-time optical dispersion light-sweep shader over a full-viewport stage.
 * Portaled directly into document.body so it always fills the true viewport
 * above fixed navigation and any page stacking contexts.
 */
export default function BrandIntro({ forcePlay = false, onComplete }: BrandIntroProps) {
  const { pathname } = useLocation();
  const wallpaper = useGlassPreferences((s) => s.wallpaper);
  const edition = getBrandLogoEdition(wallpaper);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const [phase, setPhase] = useState<"idle" | "playing" | "exiting" | "done">(() => {
    if (forcePlay) return "playing";
    if (typeof window === "undefined") return "done";
    if (
      window.location.search.includes("autostart=1") ||
      window.location.hash.includes("autostart=1")
    ) {
      return "done";
    }
    if (/^\/(watch|play)(\/|$)/.test(pathname)) return "done";
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      return "done";
    }
    try {
      if (sessionStorage.getItem(INTRO_KEY) === "1") return "done";
    } catch {
      // sessionStorage blocked; still play once in memory
    }
    return "playing";
  });

  const isActive = phase === "playing" || phase === "exiting";

  useEffect(() => {
    if (!isActive) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssSize = 300;
    canvas.width = cssSize * dpr;
    canvas.height = cssSize * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const img = new Image();
    img.referrerPolicy = "no-referrer";
    img.src = edition.image;

    const start = performance.now();
    paintOpticalSweep(ctx, cssSize, 0.08, edition, img);

    let raf = 0;
    const tick = (now: number) => {
      paintOpticalSweep(ctx, cssSize, (now - start) / 1000 + 0.08, edition, img);
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [isActive, edition]);

  useEffect(() => {
    if (phase !== "playing") return;
    if (!forcePlay) {
      try {
        sessionStorage.setItem(INTRO_KEY, "1");
      } catch {
        // ignore storage errors
      }
    }

    const exitTimer = window.setTimeout(() => setPhase("exiting"), 2100);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === " " || e.key === "Enter") {
        setPhase("exiting");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(exitTimer);
      window.removeEventListener("keydown", onKey);
    };
  }, [phase, forcePlay]);

  useEffect(() => {
    if (phase !== "exiting") return;
    const t = window.setTimeout(() => {
      setPhase("done");
      onCompleteRef.current?.();
    }, 450);
    return () => window.clearTimeout(t);
  }, [phase]);

  if (!isActive || typeof document === "undefined") return null;

  return createPortal(
    <div
      role="presentation"
      data-testid="zenkai-brand-intro"
      onClick={() => setPhase("exiting")}
      style={{ background: edition.stageBackground }}
      className={`zenkai-intro fixed inset-0 z-[9999] flex flex-col items-center justify-center overflow-hidden select-none ${
        phase === "exiting"
          ? "zenkai-intro--exit pointer-events-none"
          : "cursor-pointer"
      }`}
    >
      <div className="relative z-10 flex flex-col items-center">
        <canvas
          ref={canvasRef}
          aria-label={`Zenkai ${edition.editionName} emblem animation`}
          className="h-[260px] w-[260px] sm:h-[300px] sm:w-[300px]"
        />

        <div className="zenkai-intro__wordmark -mt-2 text-center">
          <p className="text-[38px] font-bold leading-none tracking-[-0.048em] text-white sm:text-[44px]">
            zenkai<span style={{ color: edition.wordmarkDot }}>.</span>
          </p>
          <p className="mt-2.5 text-[11px] font-medium tracking-[0.26em] text-white/55 uppercase">
            {edition.editionName} · Full Throttle Anime
          </p>
        </div>
      </div>
    </div>,
    document.body
  );
}
