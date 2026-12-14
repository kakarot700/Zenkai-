const ID_MAP_KEY = "otaku-anilist-map-v1";
const memIdMap = new Map<number, string>();
let idMapHydrated = false;

function hydrateIdMap(): void {
  if (idMapHydrated) return;
  idMapHydrated = true;
  try {
    const raw = localStorage.getItem(ID_MAP_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, string>;
    if (parsed && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed)) {
        const n = Number(k);
        if (Number.isSafeInteger(n) && n > 0 && typeof v === "string" && v) {
          memIdMap.set(n, v);
        }
      }
    }
  } catch {
    /* ignore */
  }
}

export function saveIdMapping(aniListId: number, catalogId: string): void {
  hydrateIdMap();
  if (memIdMap.get(aniListId) === catalogId) return;
  memIdMap.set(aniListId, catalogId);
  try {
    const entries = [...memIdMap.entries()].slice(-150);
    const obj: Record<string, string> = {};
    for (const [k, v] of entries) obj[String(k)] = v;
    localStorage.setItem(ID_MAP_KEY, JSON.stringify(obj));
  } catch {
    /* ignore */
  }
}

export function getKnownCatalogId(aniListId: number | null | undefined): string | null {
  if (!aniListId) return null;
  hydrateIdMap();
  return memIdMap.get(aniListId) ?? null;
}

export function canonicalId(id: string) {
  return /^al-\d+$/.test(id) ? getKnownCatalogId(Number(id.slice(3))) ?? id : id;
}
