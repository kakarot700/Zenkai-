// ─────────────────────────────────────────────────────────────
//  Wave 3 — Android TV & D-Pad Navigation Detection Helpers
//
//  Detects Android TV / Leanback / Smart TV user agents and
//  native MainActivity TV flag (`window.__ZENKAI_IS_TV__`),
//  enabling high-contrast D-Pad focus rings without affecting
//  phone, tablet, or desktop layouts.
// ─────────────────────────────────────────────────────────────

export interface TvWindowLike {
  __ZENKAI_IS_TV__?: boolean;
  navigator?: {
    userAgent?: string;
    maxTouchPoints?: number;
  };
  matchMedia?: (query: string) => { matches: boolean };
}

const TV_UA_RE = /\b(?:Android\s*TV|AFT[A-Z0-9]+|BRAVIA|GoogleTV|SHIELD|MiTV|SmartTV|Leanback|Tizen|Web0S)\b/i;

export function isTelevision(
  win: TvWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as TvWindowLike)
    : null
): boolean {
  if (!win) return false;
  if (win.__ZENKAI_IS_TV__ === true) return true;
  const ua = win.navigator?.userAgent ?? "";
  if (TV_UA_RE.test(ua)) return true;
  return false;
}

export function applyTvDocumentAttribute(
  win: TvWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as TvWindowLike)
    : null,
  doc: Pick<Document, "documentElement"> | null | undefined = typeof document !== "undefined"
    ? document
    : null
): boolean {
  const tv = isTelevision(win);
  if (doc?.documentElement) {
    if (tv) {
      doc.documentElement.setAttribute("data-tv", "true");
    } else {
      doc.documentElement.removeAttribute("data-tv");
    }
  }
  return tv;
}
