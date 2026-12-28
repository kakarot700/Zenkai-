declare module "jassub" {
  export interface JassubOptions {
    video?: HTMLVideoElement;
    canvas?: HTMLCanvasElement;
    blendMode?: "js" | "wasm";
    asyncRender?: boolean;
    offscreenRender?: boolean;
    onDemandRender?: boolean;
    targetFps?: number;
    timeOffset?: number;
    debug?: boolean;
    prescaleFactor?: number;
    prescaleHeightLimit?: number;
    maxRenderHeight?: number;
    dropAllAnimations?: boolean;
    dropAllBlur?: boolean;
    workerUrl?: string;
    wasmUrl?: string;
    legacyWasmUrl?: string;
    modernWasmUrl?: string;
    subUrl?: string;
    subContent?: string;
    fonts?: Array<string | Uint8Array>;
    availableFonts?: Record<string, string | Uint8Array>;
    fallbackFont?: string;
    useLocalFonts?: boolean;
    libassMemoryLimit?: number;
    libassGlyphLimit?: number;
  }

  export default class JASSUB extends EventTarget {
    timeOffset: number;
    ready?: Promise<void>;
    _loaded?: Promise<void>;
    _canvas?: HTMLCanvasElement;
    _canvasParent?: HTMLDivElement;
    constructor(options: JassubOptions);
    resize(width?: number, height?: number, top?: number, left?: number, force?: boolean): void;
    setTrack(content: string): void;
    setTrackByUrl(url: string): void;
    freeTrack(): void;
    destroy(err?: unknown): void;
  }
}

declare module "jassub/dist/jassub-worker.js" {}
declare module "jassub/dist/jassub-worker.wasm?url" {
  const url: string;
  export default url;
}
declare module "jassub/dist/default.woff2?url" {
  const url: string;
  export default url;
}
