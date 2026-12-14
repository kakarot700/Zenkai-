/**
 * mux.js ships no types. Only the transmuxer surface this app uses is
 * declared, so a library upgrade cannot quietly change the shape we rely on.
 */
declare module "mux.js" {
  interface TransmuxerOptions {
    keepOriginalTimestamps?: boolean;
    remux?: boolean;
    alignGopsAtEnd?: boolean;
  }
  interface TransmuxerSegment {
    type: "video" | "audio" | "combined";
    initSegment?: Uint8Array;
    data: Uint8Array;
  }
  class Transmuxer {
    constructor(options?: TransmuxerOptions);
    on(event: "data", handler: (segment: TransmuxerSegment) => void): void;
    on(event: "done" | "gop", handler: () => void): void;
    push(bytes: Uint8Array): void;
    flush(): void;
  }
  const mp4: { Transmuxer: typeof Transmuxer };
  const _default: { mp4: typeof mp4 };
  export type { Transmuxer, TransmuxerOptions, TransmuxerSegment };
  export { mp4 };
  export default _default;
}
