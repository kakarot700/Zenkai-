import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

interface ImgProps {
  src?: string | null;
  alt: string;
  className?: string;
  imgClassName?: string;
  eager?: boolean;
  fetchPriority?: "high" | "low" | "auto";
  /** kept for call-site compatibility; no glyph is rendered any more */
  glyph?: string;
}

/**
 * Append a silent cache-busting retry parameter for transient image load failures.
 * Data and blob URIs are returned unchanged.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function buildRetryImageSrc(src: string, attempt: number): string {
  if (!src || attempt <= 0) return src;
  if (/^(?:data|blob):/i.test(src)) return src;
  try {
    const isAbsolute = /^https?:\/\//i.test(src);
    const parsed = new URL(src, isAbsolute ? undefined : "https://zenkai.local");
    parsed.searchParams.set("_img_retry", String(attempt));
    return isAbsolute ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    const sep = src.includes("?") ? "&" : "?";
    return `${src}${sep}_img_retry=${attempt}`;
  }
}

/**
 * Production image: shimmer placeholder until decoded, soft fade-in,
 * keeps the shimmer element mounted (toggling opacity & data-loaded instead of
 * removing DOM nodes so global MutationObservers stay quiet during scroll),
 * resets cleanly when `src` changes on reused cards/heroes, performs 1 silent
 * retry on transient failure, and shows a calm fallback tile when offline.
 */
const MAX_DECODED_IMAGE_CACHE = 500;
const decodedImageUrls = new Set<string>();

function markImageDecoded(url: string): void {
  if (!url) return;
  if (decodedImageUrls.size >= MAX_DECODED_IMAGE_CACHE) {
    const oldest = decodedImageUrls.values().next().value;
    if (typeof oldest === "string") decodedImageUrls.delete(oldest);
  }
  decodedImageUrls.add(url);
}

const Img: React.FC<ImgProps> = ({
  src,
  alt,
  className = "",
  imgClassName = "",
  eager = false,
  fetchPriority,
}) => {
  const normalizedSrc = src ?? "";
  const imgRef = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(() => Boolean(normalizedSrc && decodedImageUrls.has(normalizedSrc)));
  const [failed, setFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    const el = imgRef.current;
    if (
      normalizedSrc &&
      (decodedImageUrls.has(normalizedSrc) || (el && el.complete && el.naturalWidth > 0))
    ) {
      markImageDecoded(normalizedSrc);
      setLoaded(true);
      setFailed(false);
      setRetryCount(0);
      return;
    }
    setLoaded(false);
    setFailed(false);
    setRetryCount(0);
  }, [normalizedSrc]);

  useLayoutEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0 && normalizedSrc && !loaded) {
      markImageDecoded(normalizedSrc);
      setLoaded(true);
    }
  }, [normalizedSrc, loaded]);

  const onLoad = useCallback(() => {
    if (normalizedSrc) markImageDecoded(normalizedSrc);
    setLoaded(true);
    setFailed(false);
  }, [normalizedSrc]);

  const onError = useCallback(() => {
    setRetryCount((prev) => {
      if (prev < 1 && normalizedSrc && !/^(?:data|blob):/i.test(normalizedSrc)) {
        return prev + 1;
      }
      setFailed(true);
      return prev;
    });
  }, [normalizedSrc]);

  const resolvedPriority = fetchPriority ?? (eager ? "high" : undefined);
  const effectiveSrc = retryCount > 0 ? buildRetryImageSrc(normalizedSrc, retryCount) : normalizedSrc;

  return (
    <div className={`relative overflow-hidden bg-white/[0.07] ${className}`}>
      {!failed && effectiveSrc ? (
        <>
          <div
            className={`shimmer pointer-events-none absolute inset-0 transition-opacity duration-150 ${
              loaded ? "opacity-0" : "opacity-100"
            }`}
            data-loaded={loaded ? "true" : undefined}
            aria-hidden="true"
          />
          <img
            ref={imgRef}
            src={effectiveSrc}
            alt={alt}
            loading={eager ? "eager" : "lazy"}
            decoding="async"
            fetchPriority={resolvedPriority}
            onLoad={onLoad}
            onError={onError}
            className={`h-full w-full object-cover transition-opacity duration-150 ${
              loaded ? "opacity-100" : "opacity-0"
            } ${imgClassName}`}
          />
        </>
      ) : (
        <div
          className="flex h-full w-full items-center justify-center bg-gradient-to-br from-white/[0.1] to-white/[0.03]"
          role="img"
          aria-label={alt}
        >
          <span className="h-7 w-7 rounded-full border border-white/25 bg-white/10" />
        </div>
      )}
    </div>
  );
};

export default Img;
