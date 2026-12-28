type HlsModule = typeof import("hls.js");
type HlsImporter = () => Promise<HlsModule>;

let hlsModulePromise: Promise<HlsModule> | null = null;
let hlsImporter: HlsImporter = () => import("hls.js");

/** Eagerly warm the hls.js chunk in parallel with stream discovery. */
export function preloadHlsEngine(): Promise<HlsModule> {
  if (!hlsModulePromise) {
    const pending = hlsImporter().catch((error: unknown) => {
      if (hlsModulePromise === pending) {
        hlsModulePromise = null;
      }
      throw error;
    });
    hlsModulePromise = pending;
  }
  return hlsModulePromise;
}

/** @internal Test helper to reset cache and optionally override the dynamic importer. */
export function __resetHlsPreloadForTests(importer?: HlsImporter): void {
  hlsModulePromise = null;
  hlsImporter = importer ?? (() => import("hls.js"));
}
