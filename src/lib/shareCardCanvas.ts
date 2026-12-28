// ─────────────────────────────────────────────────────────────
//  Liquid Glass "Zankai Wrapped" & 1-Tap 3×3 Grid Canvas Generator
//
//  Pure client-side HTML5 Canvas PNG renderer with Chrome 64+ safe
//  rounded-rect drawing, CORS-safe image loading with graceful fallback,
//  and Web Share API + PNG download support.
// ─────────────────────────────────────────────────────────────

import { getEntry, listIds, type ListEntry } from "@/lib/userlist";

export interface ShareCardShow {
  _id: string;
  name: string;
  thumbnail: string | null;
  genres?: readonly string[];
  studios?: readonly string[];
  score?: number | null;
  userRating?: number | null;
}

export interface WrappedStats {
  totalTitles: number;
  completedTitles: number;
  totalEpisodes: number;
  hoursWatched: number;
  avgRating: number | null;
  topGenres: Array<{ name: string; count: number }>;
  topStudios: Array<{ name: string; count: number }>;
  topShows: ShareCardShow[];
  archetype: {
    title: string;
    subtitle: string;
  };
}

export function deriveTasteArchetype(
  topGenres: readonly { name: string; count: number }[],
  totalEpisodes: number,
  avgRating: number | null
): { title: string; subtitle: string } {
  const lead = topGenres[0]?.name.toLowerCase() ?? "";
  const second = topGenres[1]?.name.toLowerCase() ?? "";
  const combined = `${lead} ${second}`;

  if (combined.includes("slice of life") || combined.includes("iyashikei")) {
    return {
      title: "Cozy Curator",
      subtitle: "Finds peace in warm atmospheres and quiet character moments",
    };
  }
  if (combined.includes("psychological") || combined.includes("mystery") || combined.includes("thriller")) {
    return {
      title: "Mind-Bending Detective",
      subtitle: "Lives for plot twists, unreliable narrators & late-night theories",
    };
  }
  if (combined.includes("action") || combined.includes("adventure")) {
    return {
      title: "Sakuga Connoisseur",
      subtitle: "Chases peak animation choreography and unforgettable arcs",
    };
  }
  if (combined.includes("romance") || combined.includes("drama")) {
    return {
      title: "Heartstring Devotee",
      subtitle: "Here for catharsis, slow-burn tension & emotional payoffs",
    };
  }
  if (combined.includes("sci-fi") || combined.includes("mecha")) {
    return {
      title: "World-Building Architect",
      subtitle: "Drawn to grand futures, lore depth & bold concepts",
    };
  }
  if (totalEpisodes >= 200) {
    return {
      title: "Marathon Legend",
      subtitle: "Devours entire cours and multi-season sagas effortlessly",
    };
  }
  if (avgRating !== null && avgRating >= 8.5) {
    return {
      title: "Certified Enthusiast",
      subtitle: "Celebrates great storytelling with generous ratings",
    };
  }
  return {
    title: "Eclectic Otaku",
    subtitle: "Samples across genres with an open, curious watchlist",
  };
}

export function buildWrappedStats(input: {
  entries: Record<string, ListEntry>;
  watched: Record<string, number[]>;
  shows: Map<string, ShareCardShow>;
}): WrappedStats {
  const ids = listIds(input.entries);
  const uniqueEps = new Set<string>();
  for (const [key, list] of Object.entries(input.watched)) {
    const showId = key.replace(/:(sub|dub)$/, "");
    for (let i = 0; i < list.length; i += 1) {
      uniqueEps.add(`${showId}:${list[i]}`);
    }
  }
  const totalEpisodes = uniqueEps.size;
  const hoursWatched = Math.round((totalEpisodes * 24) / 60);

  let completedTitles = 0;
  let ratingSum = 0;
  let ratedCount = 0;
  const genreCounts = new Map<string, number>();
  const studioCounts = new Map<string, number>();
  const rankedShows: Array<{ show: ShareCardShow; scoreKey: number }> = [];

  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const entry = getEntry(input.entries, id);
    if (!entry) continue;
    if (entry.status === "completed") completedTitles += 1;
    if (typeof entry.rating === "number") {
      ratingSum += entry.rating;
      ratedCount += 1;
    }

    const show = input.shows.get(id);
    if (!show) continue;

    for (const g of (show.genres ?? []).slice(0, 4)) {
      genreCounts.set(g, (genreCounts.get(g) ?? 0) + 1);
    }
    for (const s of (show.studios ?? []).slice(0, 2)) {
      studioCounts.set(s, (studioCounts.get(s) ?? 0) + 1);
    }

    const scoreKey =
      (entry.rating ?? 0) * 10 +
      (entry.status === "completed" ? 5 : entry.status === "watching" ? 3 : 0) +
      (show.score ?? 0) * 0.4;
    rankedShows.push({
      show: { ...show, userRating: entry.rating },
      scoreKey,
    });
  }

  const topGenres = [...genreCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => ({ name, count }));

  const topStudios = [...studioCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name, count]) => ({ name, count }));

  const topShows = rankedShows
    .sort((a, b) => b.scoreKey - a.scoreKey)
    .slice(0, 9)
    .map((item) => item.show);

  const avgRating = ratedCount > 0 ? ratingSum / ratedCount : null;

  return {
    totalTitles: ids.length,
    completedTitles,
    totalEpisodes,
    hoursWatched,
    avgRating,
    topGenres,
    topStudios,
    topShows,
    archetype: deriveTasteArchetype(topGenres, totalEpisodes, avgRating),
  };
}

/* ── Chrome 64+ Safe Canvas Helpers ────────────────────────── */

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawGlassPanel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r = 28
): void {
  ctx.save();
  drawRoundedRectPath(ctx, x, y, w, h, r);
  const fillGrad = ctx.createLinearGradient(x, y, x, y + h);
  fillGrad.addColorStop(0, "rgba(255, 255, 255, 0.13)");
  fillGrad.addColorStop(1, "rgba(255, 255, 255, 0.05)");
  ctx.fillStyle = fillGrad;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.2)";
  ctx.stroke();
  ctx.restore();
}

function drawLiquidBackdrop(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const base = ctx.createLinearGradient(0, 0, width, height);
  base.addColorStop(0, "#080d1a");
  base.addColorStop(0.5, "#0d1629");
  base.addColorStop(1, "#090d16");
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, width, height);

  const glow1 = ctx.createRadialGradient(width * 0.18, height * 0.15, 20, width * 0.18, height * 0.15, width * 0.6);
  glow1.addColorStop(0, "rgba(127, 142, 249, 0.36)");
  glow1.addColorStop(1, "rgba(127, 142, 249, 0)");
  ctx.fillStyle = glow1;
  ctx.fillRect(0, 0, width, height);

  const glow2 = ctx.createRadialGradient(width * 0.85, height * 0.78, 20, width * 0.85, height * 0.78, width * 0.65);
  glow2.addColorStop(0, "rgba(56, 189, 248, 0.24)");
  glow2.addColorStop(1, "rgba(56, 189, 248, 0)");
  ctx.fillStyle = glow2;
  ctx.fillRect(0, 0, width, height);
}

function loadCorsImage(url: string | null | undefined, timeoutMs = 4500): Promise<HTMLImageElement | null> {
  if (!url || typeof Image === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (result: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(result);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    if (!url.startsWith("data:")) {
      img.crossOrigin = "anonymous";
    }
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    img.src = url;
  });
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number
): void {
  const imgRatio = img.width / Math.max(1, img.height);
  const boxRatio = w / Math.max(1, h);
  let sx = 0;
  let sy = 0;
  let sw = img.width;
  let sh = img.height;
  if (imgRatio > boxRatio) {
    sw = img.height * boxRatio;
    sx = (img.width - sw) / 2;
  } else {
    sh = img.width / boxRatio;
    sy = (img.height - sh) / 2;
  }
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

export async function renderThreeByThreeCanvas(
  canvas: HTMLCanvasElement,
  items: readonly (ShareCardShow | null)[],
  title = "My Favorite Anime 3×3"
): Promise<void> {
  const size = 1080;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  drawLiquidBackdrop(ctx, size, size);

  // Header
  ctx.fillStyle = "rgba(255,255,255,0.62)";
  ctx.font = '600 22px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
  ctx.fillText("ZENKAI · 3×3 GRID", 56, 66);

  ctx.fillStyle = "#ffffff";
  ctx.font = '700 40px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
  ctx.fillText(truncateText(ctx, title, size - 112), 56, 114);

  const gridTop = 148;
  const pad = 56;
  const gap = 18;
  const cellSize = Math.floor((size - pad * 2 - gap * 2) / 3);

  const slots = Array.from({ length: 9 }, (_, i) => items[i] ?? null);
  const loadedImages = await Promise.all(
    slots.map((slot) => loadCorsImage(slot?.thumbnail ?? null))
  );

  for (let i = 0; i < 9; i += 1) {
    const row = Math.floor(i / 3);
    const col = i % 3;
    const x = pad + col * (cellSize + gap);
    const y = gridTop + row * (cellSize + gap);
    const show = slots[i];
    const img = loadedImages[i];

    ctx.save();
    drawRoundedRectPath(ctx, x, y, cellSize, cellSize, 22);
    ctx.clip();

    if (img) {
      drawCoverImage(ctx, img, x, y, cellSize, cellSize);
    } else {
      const hue = (i * 37 + 210) % 360;
      const fallbackGrad = ctx.createLinearGradient(x, y, x + cellSize, y + cellSize);
      fallbackGrad.addColorStop(0, `hsla(${hue}, 52%, 28%, 0.95)`);
      fallbackGrad.addColorStop(1, `hsla(${(hue + 38) % 360}, 45%, 16%, 0.95)`);
      ctx.fillStyle = fallbackGrad;
      ctx.fillRect(x, y, cellSize, cellSize);
    }

    // Bottom legibility gradient
    const shade = ctx.createLinearGradient(x, y + cellSize * 0.55, x, y + cellSize);
    shade.addColorStop(0, "rgba(0,0,0,0)");
    shade.addColorStop(1, "rgba(4,7,14,0.88)");
    ctx.fillStyle = shade;
    ctx.fillRect(x, y + cellSize * 0.5, cellSize, cellSize * 0.5);

    ctx.fillStyle = "#ffffff";
    ctx.font = '600 20px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
    const label = show ? show.name : `Slot ${i + 1}`;
    ctx.fillText(truncateText(ctx, label, cellSize - 28), x + 14, y + cellSize - 18);

    if (show && typeof show.userRating === "number") {
      ctx.fillStyle = "rgba(8,12,24,0.78)";
      drawRoundedRectPath(ctx, x + cellSize - 78, y + 12, 66, 30, 15);
      ctx.fill();
      ctx.fillStyle = "#ffd479";
      ctx.font = '700 16px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
      ctx.fillText(`★ ${show.userRating}`, x + cellSize - 66, y + 32);
    }

    ctx.restore();

    // Specular glass border
    ctx.save();
    drawRoundedRectPath(ctx, x, y, cellSize, cellSize, 22);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.stroke();
    ctx.restore();
  }
}

export async function renderWrappedCanvas(
  canvas: HTMLCanvasElement,
  stats: WrappedStats
): Promise<void> {
  const width = 1080;
  const height = 1350;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  drawLiquidBackdrop(ctx, width, height);

  // Brand + Title
  ctx.fillStyle = "rgba(127, 142, 249, 0.95)";
  ctx.font = '700 22px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
  ctx.fillText("ZENKAI WRAPPED · TASTE DNA", 60, 78);

  ctx.fillStyle = "#ffffff";
  ctx.font = '800 56px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
  ctx.fillText(truncateText(ctx, stats.archetype.title, width - 120), 60, 146);

  ctx.fillStyle = "rgba(255,255,255,0.72)";
  ctx.font = '500 24px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
  ctx.fillText(truncateText(ctx, stats.archetype.subtitle, width - 120), 60, 188);

  // 4 Stat Glass Tiles
  const metrics = [
    { label: "EPISODES", value: String(stats.totalEpisodes) },
    { label: "HOURS", value: `${stats.hoursWatched}h` },
    { label: "TITLES", value: String(stats.totalTitles) },
    { label: "AVG SCORE", value: stats.avgRating ? stats.avgRating.toFixed(1) : "—" },
  ];
  const tileW = 224;
  const tileH = 132;
  const tileGap = 21;
  for (let i = 0; i < metrics.length; i += 1) {
    const x = 60 + i * (tileW + tileGap);
    const y = 232;
    drawGlassPanel(ctx, x, y, tileW, tileH, 24);
    ctx.fillStyle = "rgba(255,255,255,0.58)";
    ctx.font = '700 16px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
    ctx.fillText(metrics[i].label, x + 22, y + 40);

    ctx.fillStyle = "#ffffff";
    ctx.font = '800 44px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
    ctx.fillText(metrics[i].value, x + 22, y + 98);
  }

  // Top Genres panel
  drawGlassPanel(ctx, 60, 396, 960, 320, 28);
  ctx.fillStyle = "rgba(255,255,255,0.62)";
  ctx.font = '700 18px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
  ctx.fillText("TOP GENRES", 92, 442);

  const maxGenre = Math.max(1, stats.topGenres[0]?.count ?? 1);
  if (stats.topGenres.length === 0) {
    ctx.fillStyle = "rgba(255,255,255,0.6)";
    ctx.font = '500 22px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
    ctx.fillText("Rate and track shows to unlock your genre DNA", 92, 505);
  } else {
    for (let i = 0; i < Math.min(5, stats.topGenres.length); i += 1) {
      const g = stats.topGenres[i];
      const rowY = 486 + i * 44;
      ctx.fillStyle = "#ffffff";
      ctx.font = '600 22px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
      ctx.fillText(g.name, 92, rowY);

      const barX = 340;
      const barMaxW = 560;
      const barW = Math.max(24, Math.round((g.count / maxGenre) * barMaxW));
      drawRoundedRectPath(ctx, barX, rowY - 18, barMaxW, 18, 9);
      ctx.fillStyle = "rgba(255,255,255,0.1)";
      ctx.fill();

      drawRoundedRectPath(ctx, barX, rowY - 18, barW, 18, 9);
      const barGrad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
      barGrad.addColorStop(0, "#7f8ef9");
      barGrad.addColorStop(1, "#38bdf8");
      ctx.fillStyle = barGrad;
      ctx.fill();

      ctx.fillStyle = "rgba(255,255,255,0.75)";
      ctx.font = '600 20px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
      ctx.fillText(String(g.count), barX + barMaxW + 22, rowY);
    }
  }

  // Top Studios panel
  drawGlassPanel(ctx, 60, 744, 960, 146, 28);
  ctx.fillStyle = "rgba(255,255,255,0.62)";
  ctx.font = '700 18px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
  ctx.fillText("SIGNATURE STUDIOS", 92, 788);

  if (stats.topStudios.length === 0) {
    ctx.fillStyle = "rgba(255,255,255,0.58)";
    ctx.font = '500 21px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
    ctx.fillText("Explore studios across your favorite series", 92, 844);
  } else {
    let chipX = 92;
    for (let i = 0; i < stats.topStudios.length; i += 1) {
      const label = stats.topStudios[i].name;
      ctx.font = '600 21px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
      const textW = ctx.measureText(label).width;
      const chipW = Math.min(240, textW + 40);
      if (chipX + chipW > 980) break;
      drawRoundedRectPath(ctx, chipX, 812, chipW, 48, 24);
      ctx.fillStyle = "rgba(255,255,255,0.12)";
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,0.2)";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.fillText(truncateText(ctx, label, chipW - 32), chipX + 20, 843);
      chipX += chipW + 14;
    }
  }

  // Top Shows Row
  drawGlassPanel(ctx, 60, 918, 960, 344, 28);
  ctx.fillStyle = "rgba(255,255,255,0.62)";
  ctx.font = '700 18px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
  ctx.fillText("HALL OF FAME", 92, 964);

  const featured = stats.topShows.slice(0, 4);
  const imgs = await Promise.all(featured.map((s) => loadCorsImage(s.thumbnail)));
  const cardW = 208;
  const cardH = 240;
  const cardGap = 20;

  for (let i = 0; i < featured.length; i += 1) {
    const show = featured[i];
    const x = 92 + i * (cardW + cardGap);
    const y = 988;
    const img = imgs[i];

    ctx.save();
    drawRoundedRectPath(ctx, x, y, cardW, cardH, 20);
    ctx.clip();
    if (img) {
      drawCoverImage(ctx, img, x, y, cardW, cardH);
    } else {
      const grad = ctx.createLinearGradient(x, y, x + cardW, y + cardH);
      grad.addColorStop(0, "#24355a");
      grad.addColorStop(1, "#121a2f");
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, cardW, cardH);
    }
    const shade = ctx.createLinearGradient(x, y + cardH * 0.55, x, y + cardH);
    shade.addColorStop(0, "rgba(0,0,0,0)");
    shade.addColorStop(1, "rgba(0,0,0,0.9)");
    ctx.fillStyle = shade;
    ctx.fillRect(x, y + cardH * 0.5, cardW, cardH * 0.5);

    ctx.fillStyle = "#ffffff";
    ctx.font = '600 18px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
    ctx.fillText(truncateText(ctx, show.name, cardW - 24), x + 12, y + cardH - 16);
    ctx.restore();
  }

  // Footer
  ctx.fillStyle = "rgba(255,255,255,0.48)";
  ctx.font = '600 19px "Plus Jakarta Sans", Inter, system-ui, sans-serif';
  ctx.fillText("Generated locally on Zenkai · Liquid Glass", 60, 1308);
}

export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), "image/png");
    } catch {
      resolve(null);
    }
  });
}

export function downloadBlob(blob: Blob, filename: string): boolean {
  if (typeof document === "undefined") return false;
  try {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}

export async function shareOrDownloadCanvas(
  canvas: HTMLCanvasElement,
  filename: string,
  title: string,
  preferShare = true
): Promise<"shared" | "downloaded" | "failed"> {
  const blob = await canvasToPngBlob(canvas);
  if (!blob) return "failed";

  if (
    preferShare &&
    typeof navigator !== "undefined" &&
    typeof navigator.share === "function" &&
    typeof File !== "undefined"
  ) {
    try {
      const file = new File([blob], filename, { type: "image/png" });
      const canShareFiles =
        typeof navigator.canShare === "function" ? navigator.canShare({ files: [file] }) : false;
      if (canShareFiles) {
        await navigator.share({ title, files: [file] });
        return "shared";
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return "shared";
      }
      // Fall through to PNG download
    }
  }

  return downloadBlob(blob, filename) ? "downloaded" : "failed";
}
