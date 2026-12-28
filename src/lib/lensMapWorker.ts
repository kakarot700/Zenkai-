// Off-main-thread Web Worker for liquid-glass displacement map rasterization.
// Uses OffscreenCanvas + convertToBlob so Snell's-law pixel math and PNG encoding
// never block the UI thread during scroll or resize.

import { computeLensMapDimensions, fillLensMapPixels } from "./lensMapMath";

interface LensWorkerRequest {
  id: number;
  width: number;
  height: number;
  radius: number;
}

interface LensWorkerResponse {
  id: number;
  ok: boolean;
  blob?: Blob;
  width?: number;
  height?: number;
  scale?: number;
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<LensWorkerRequest>) => void) | null;
  postMessage: (msg: LensWorkerResponse) => void;
};

workerScope.onmessage = async (event: MessageEvent<LensWorkerRequest>) => {
  const { id, width, height, radius } = event.data;
  try {
    const dims = computeLensMapDimensions(width, height, radius, 192, 128);
    const canvas = new OffscreenCanvas(dims.cw, dims.ch);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      workerScope.postMessage({ id, ok: false });
      return;
    }
    const image = ctx.createImageData(dims.cw, dims.ch);
    fillLensMapPixels(image.data, dims);
    ctx.putImageData(image, 0, 0);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    workerScope.postMessage({
      id,
      ok: true,
      blob,
      width: dims.w,
      height: dims.h,
      scale: dims.scale,
    });
  } catch {
    workerScope.postMessage({ id, ok: false });
  }
};
