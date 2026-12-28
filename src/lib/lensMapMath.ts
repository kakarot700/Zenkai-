// Pure Snell's-law squircle bezel displacement field math.
// Shared between the OffscreenCanvas Web Worker and the main-thread async fallback.

export interface LensMapDimensions {
  key: string;
  w: number;
  h: number;
  r: number;
  cw: number;
  ch: number;
  ratio: number;
  bezel: number;
  magnitude: number;
  scale: number;
}

export function computeLensMapDimensions(
  width: number,
  height: number,
  radius: number,
  maxWidth = 192,
  maxHeight = 128
): LensMapDimensions {
  const w = Math.max(8, Math.round(width / 8) * 8);
  const h = Math.max(8, Math.round(height / 8) * 8);
  const r = Math.min(Math.round(radius / 2) * 2, w / 2, h / 2);
  const key = `${w}:${h}:${r}`;
  const ratio = Math.min(1, maxWidth / w, maxHeight / h);
  const cw = Math.max(2, Math.round(w * ratio));
  const ch = Math.max(2, Math.round(h * ratio));
  const bezel = Math.min(18, Math.max(5, Math.min(w, h) * 0.22));
  const magnitude = Math.min(16, Math.max(5, bezel * 0.82));
  return {
    key,
    w,
    h,
    r,
    cw,
    ch,
    ratio,
    bezel,
    magnitude,
    scale: magnitude * 2,
  };
}

export function fillLensMapPixels(data: Uint8ClampedArray, dims: LensMapDimensions): void {
  const { w, h, r, cw, ch, ratio, bezel } = dims;
  const neutral = new Uint8ClampedArray([128, 128, 128, 255]);
  new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4).fill(
    new Uint32Array(neutral.buffer)[0]
  );
  const core = Math.max(r, bezel);

  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const px = (x + 0.5) / ratio - w / 2;
      const py = (y + 0.5) / ratio - h / 2;
      if (Math.abs(px) <= w / 2 - core && Math.abs(py) <= h / 2 - core) continue;
      const qx = Math.abs(px) - (w / 2 - r);
      const qy = Math.abs(py) - (h / 2 - r);
      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      const length = Math.hypot(ox, oy);
      const sdf = length + Math.min(Math.max(qx, qy), 0) - r;
      const distance = Math.max(0, -sdf);
      let nx = 0;
      let ny = 0;
      if (length > 0.0001) {
        nx = (ox / length) * Math.sign(px);
        ny = (oy / length) * Math.sign(py);
      } else if (qx > qy) nx = Math.sign(px);
      else ny = Math.sign(py);

      const t = Math.min(1, distance / bezel);
      const u = 1 - Math.max(0.001, t);
      const slope = Math.pow(u, 3) / Math.pow(Math.max(0.001, 1 - Math.pow(u, 4)), 0.75);
      const incidence = Math.atan(slope);
      const refracted = Math.asin(Math.sin(incidence) / 1.5);
      const bend = sdf <= 0 && t < 1 ? Math.sin(incidence - refracted) * (1 - t * t) : 0;
      const i = (y * cw + x) * 4;
      data[i] = Math.round(128 - nx * bend * 127);
      data[i + 1] = Math.round(128 - ny * bend * 127);
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
  }
}
