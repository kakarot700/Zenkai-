// ─────────────────────────────────────────────────────────────
//  Sync & Import Panel — AniList & MyAnimeList Two-Way Sync +
//  Zero-OAuth 1-Click Library Importer.
//
//  Lazy-loaded by SettingsPage and MyListPage to keep entry
//  chunks lean.
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef, useState } from "react";
import {
  BsArrowRepeat,
  BsCheckCircleFill,
  BsCloudArrowUp,
  BsLink45Deg,
  BsUpload,
  BsX,
} from "react-icons/bs";
import { Card, GhostPill, IconBadge, LightSegmented } from "@/components/ui";
import {
  applyLibraryImport,
  buildImportPreview,
  fetchAniListPublicImport,
  parseMalXmlExport,
  readMalExportFile,
  type LibraryImportPreview,
} from "@/lib/libraryImport";
import {
  buildTrackerOAuthAuthorizeUrl,
  completeTrackerOAuthExchange,
  fetchServerOAuthStatus,
  syncTrackerTwoWay,
  useTrackerSyncStore,
  type ServerOAuthStatus,
  type TrackerProvider,
} from "@/lib/trackerSync";
import useUserList, { type ImportMergeStrategy } from "@/lib/userlist";
import useToasts from "@/lib/toast";

type ImportTab = "anilist" | "mal";

const MERGE_STRATEGIES: { id: ImportMergeStrategy; label: string }[] = [
  { id: "merge", label: "Smart merge" },
  { id: "overwrite", label: "Overwrite" },
  { id: "keep-existing", label: "Skip existing" },
];

export default function SyncImportPanel({ compact = false }: { compact?: boolean }) {
  const push = useToasts((s) => s.push);
  const accounts = useTrackerSyncStore((s) => s.accounts);
  const autoScrobbleEnabled = useTrackerSyncStore((s) => s.autoScrobbleEnabled);
  const syncing = useTrackerSyncStore((s) => s.syncing);
  const lastSyncedAt = useTrackerSyncStore((s) => s.lastSyncedAt);
  const lastSummary = useTrackerSyncStore((s) => s.lastSummary);
  const lastError = useTrackerSyncStore((s) => s.lastError);
  const setAutoScrobbleEnabled = useTrackerSyncStore((s) => s.setAutoScrobbleEnabled);
  const disconnectAccount = useTrackerSyncStore((s) => s.disconnectAccount);
  const existingEntries = useUserList((s) => s.entries);

  const [oauthStatus, setOauthStatus] = useState<Partial<Record<TrackerProvider, ServerOAuthStatus>>>({});
  const [importTab, setImportTab] = useState<ImportTab>("anilist");
  const [aniListUsername, setAniListUsername] = useState("");
  const [malXmlText, setMalXmlText] = useState("");
  const [strategy, setStrategy] = useState<ImportMergeStrategy>("merge");
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [preview, setPreview] = useState<LibraryImportPreview | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [lastImportResult, setLastImportResult] = useState<{
    added: number;
    updated: number;
    skipped: number;
  } | null>(null);
  const malFileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    void Promise.all([
      fetchServerOAuthStatus("anilist"),
      fetchServerOAuthStatus("mal"),
    ]).then(([al, mal]) => {
      if (!alive) return;
      setOauthStatus({ anilist: al, mal });
    });
    return () => {
      alive = false;
    };
  }, []);

  // Complete OAuth callback if redirected back with ?code=...&state=anilist|mal
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const state = params.get("state");
    if (!code || (state !== "anilist" && state !== "mal")) return;
    const redirectUri = `${window.location.origin}${window.location.pathname}`;
    void completeTrackerOAuthExchange(state, code, redirectUri)
      .then((account) => {
        push(`Connected ${account.provider === "anilist" ? "AniList" : "MyAnimeList"}`, "success", {
          detail: `Signed in as ${account.username}`,
        });
        params.delete("code");
        params.delete("state");
        const nextQuery = params.toString();
        const cleanUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}${window.location.hash}`;
        window.history.replaceState({}, "", cleanUrl);
      })
      .catch((err) => {
        push("OAuth sign-in failed", "error", {
          detail: err instanceof Error ? err.message : "Could not complete OAuth handshake.",
        });
      });
  }, [push]);

  const handleConnectOAuth = (provider: TrackerProvider) => {
    const status = oauthStatus[provider];
    const envClientId =
      provider === "anilist"
        ? (import.meta.env.VITE_ANILIST_CLIENT_ID as string | undefined)
        : (import.meta.env.VITE_MAL_CLIENT_ID as string | undefined);
    const clientId = status?.clientId || envClientId?.trim() || "";
    if (!clientId) {
      push(`${provider === "anilist" ? "AniList" : "MyAnimeList"} OAuth not configured`, "info", {
        detail: "Use the Zero-OAuth 1-Click Importer below, or configure OAuth client credentials on the server.",
      });
      return;
    }
    const redirectUri = `${window.location.origin}${window.location.pathname}`;
    const url = buildTrackerOAuthAuthorizeUrl(provider, clientId, redirectUri);
    window.location.assign(url);
  };

  const handleSyncNow = async (provider: TrackerProvider) => {
    try {
      const summary = await syncTrackerTwoWay(provider);
      push("Two-way sync complete", "success", {
        detail: `Pulled ${summary.pulled} · Added ${summary.added} · Updated ${summary.updated} · Pushed ${summary.pushed}`,
      });
    } catch (err) {
      push("Sync failed", "error", {
        detail: err instanceof Error ? err.message : "Could not sync tracker account.",
      });
    }
  };

  const handlePreviewAniList = async () => {
    setImportError(null);
    setLastImportResult(null);
    const clean = aniListUsername.trim();
    if (!clean) {
      setImportError("Enter your public AniList username first.");
      return;
    }
    setLoadingPreview(true);
    try {
      const items = await fetchAniListPublicImport(clean);
      setPreview(buildImportPreview("anilist", items, existingEntries, strategy));
    } catch (err) {
      setPreview(null);
      setImportError(err instanceof Error ? err.message : "Could not fetch public AniList library.");
    } finally {
      setLoadingPreview(false);
    }
  };

  const handlePreviewMalText = (rawXml?: string) => {
    setImportError(null);
    setLastImportResult(null);
    const text = (rawXml ?? malXmlText).trim();
    if (!text) {
      setImportError("Upload a MAL .xml / .xml.gz export or paste XML content first.");
      return;
    }
    try {
      const items = parseMalXmlExport(text);
      setPreview(buildImportPreview("mal", items, existingEntries, strategy));
    } catch (err) {
      setPreview(null);
      setImportError(err instanceof Error ? err.message : "Could not parse MAL XML.");
    }
  };

  const handleMalFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setImportError(null);
    setLastImportResult(null);
    setLoadingPreview(true);
    try {
      const xml = await readMalExportFile(file);
      setMalXmlText(xml);
      const items = parseMalXmlExport(xml);
      setPreview(buildImportPreview("mal", items, existingEntries, strategy));
    } catch (err) {
      setPreview(null);
      setImportError(err instanceof Error ? err.message : "Could not read MAL export file.");
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleStrategyChange = (nextStrategy: ImportMergeStrategy) => {
    setStrategy(nextStrategy);
    if (preview) {
      setPreview(buildImportPreview(preview.source, preview.items, existingEntries, nextStrategy));
    }
  };

  const handleApplyImport = () => {
    if (!preview || preview.items.length === 0) return;
    const result = applyLibraryImport(preview.items, strategy);
    setLastImportResult(result);
    push("Library imported", "success", {
      detail: `${result.added} added · ${result.updated} updated · ${result.skipped} unchanged`,
    });
  };

  return (
    <div id="sync" data-testid="sync-import-panel">
    <Card
      title="AniList & MAL Sync + 1-Click Import"
      meta="Two-way OAuth sync, >= 80% auto-scrobble, and zero-OAuth library migration"
      badge={
        <IconBadge tone="ink">
          <BsArrowRepeat size={13} />
        </IconBadge>
      }
    >
      <div className={compact ? "space-y-4" : "space-y-5"}>
        {/* Connected Accounts + Auto-Scrobble */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {(["anilist", "mal"] as const).map((provider) => {
            const label = provider === "anilist" ? "AniList" : "MyAnimeList";
            const account = accounts[provider];
            const status = oauthStatus[provider];
            const configured = Boolean(status?.configured);
            return (
              <div
                key={provider}
                data-testid={`tracker-card-${provider}`}
                className="rounded-2xl border border-white/10 bg-white/[0.04] p-4"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-[13.5px] font-semibold text-white">{label}</p>
                    <p className="mt-0.5 text-[11.5px] text-white/60">
                      {account
                        ? `Connected as ${account.username}`
                        : configured
                          ? "Ready for two-way OAuth sync"
                          : "OAuth env vars not set · Zero-OAuth import available"}
                    </p>
                  </div>
                  {account ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 text-[10.5px] font-semibold text-emerald-300">
                      <BsCheckCircleFill size={10} />
                      Connected
                    </span>
                  ) : null}
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {account ? (
                    <>
                      <GhostPill
                        type="button"
                        disabled={syncing}
                        onClick={() => void handleSyncNow(provider)}
                      >
                        <BsArrowRepeat size={12} className={syncing ? "animate-spin" : undefined} />
                        {syncing ? "Syncing…" : "Sync Now"}
                      </GhostPill>
                      <button
                        type="button"
                        onClick={() => disconnectAccount(provider)}
                        className="press rounded-full bg-white/[0.06] px-3 py-1.5 text-[11.5px] font-medium text-white/70 transition hover:bg-white/12 hover:text-white"
                      >
                        Disconnect
                      </button>
                    </>
                  ) : (
                    <GhostPill
                      type="button"
                      data-testid={`connect-${provider}-btn`}
                      onClick={() => handleConnectOAuth(provider)}
                    >
                      <BsLink45Deg size={14} />
                      Connect {label}
                    </GhostPill>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Auto-scrobble toggle */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-white/[0.03] px-4 py-3">
          <div>
            <p className="text-[13px] font-semibold text-white">Auto-Scrobble at 80% completion</p>
            <p className="text-[11.5px] text-white/60">
              Automatically marks episodes watched and syncs progress once per watch at &ge; 80%.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoScrobbleEnabled}
            data-testid="auto-scrobble-toggle"
            onClick={() => setAutoScrobbleEnabled(!autoScrobbleEnabled)}
            className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition ${
              autoScrobbleEnabled ? "bg-[var(--accent)]" : "bg-white/15"
            }`}
          >
            <span
              className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                autoScrobbleEnabled ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        {(lastSyncedAt || lastError) && (
          <div className="rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-2.5 text-[11.5px] text-white/75">
            {lastError ? (
              <span className="text-rose-300">Last sync error: {lastError}</span>
            ) : lastSummary ? (
              <span>
                Last synced {lastSummary.provider === "anilist" ? "AniList" : "MAL"}:{" "}
                {lastSummary.pulled} pulled, {lastSummary.pushed} pushed (
                {new Date(lastSummary.syncedAt).toLocaleTimeString()}).
              </span>
            ) : null}
          </div>
        )}

        {/* Zero-OAuth 1-Click Library Importer */}
        <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[13.5px] font-semibold text-white">
                Zero-OAuth 1-Click Library Importer
              </p>
              <p className="mt-0.5 text-[11.5px] text-white/60">
                Import your status, episode progress, scores, and rewatches in seconds without signing in.
              </p>
            </div>
            <LightSegmented
              segments={[
                { id: "anilist" as const, label: "AniList Username" },
                { id: "mal" as const, label: "MAL XML" },
              ]}
              value={importTab}
              onChange={(next) => {
                setImportTab(next);
                setPreview(null);
                setImportError(null);
                setLastImportResult(null);
              }}
            />
          </div>

          {importTab === "anilist" ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={aniListUsername}
                onChange={(e) => setAniListUsername(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handlePreviewAniList();
                }}
                placeholder="Public AniList username (e.g. Josh)"
                aria-label="Public AniList username"
                data-testid="anilist-username-input"
                className="h-10 min-w-[210px] flex-1 rounded-full border border-white/15 bg-white/[0.06] px-4 text-[12.5px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
              />
              <GhostPill
                type="button"
                disabled={loadingPreview}
                data-testid="anilist-preview-btn"
                onClick={() => void handlePreviewAniList()}
              >
                <BsCloudArrowUp size={13} />
                {loadingPreview ? "Fetching…" : "Fetch Library"}
              </GhostPill>
            </div>
          ) : (
            <div className="mt-3 space-y-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={malFileInputRef}
                  type="file"
                  accept=".xml,.gz,application/xml,text/xml,application/gzip"
                  onChange={(e) => void handleMalFileChange(e)}
                  className="hidden"
                />
                <GhostPill
                  type="button"
                  disabled={loadingPreview}
                  onClick={() => malFileInputRef.current?.click()}
                >
                  <BsUpload size={12} />
                  Upload .xml / .xml.gz
                </GhostPill>
                <GhostPill
                  type="button"
                  data-testid="mal-parse-btn"
                  onClick={() => handlePreviewMalText()}
                >
                  Parse Pasted XML
                </GhostPill>
              </div>
              <textarea
                rows={4}
                value={malXmlText}
                onChange={(e) => setMalXmlText(e.target.value)}
                placeholder="Or paste your MyAnimeList XML export (<myanimelist><anime>...</anime></myanimelist>)"
                aria-label="MyAnimeList XML export"
                data-testid="mal-xml-textarea"
                className="w-full rounded-2xl border border-white/15 bg-white/[0.05] p-3 font-mono text-[11.5px] text-white placeholder:text-white/35 focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          )}

          {importError && (
            <p data-testid="import-error" className="mt-2.5 text-[12px] text-rose-300">
              {importError}
            </p>
          )}

          {preview && (
            <div
              data-testid="import-preview"
              className="mt-4 rounded-2xl border border-white/12 bg-black/25 p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-[12.5px] font-semibold text-white">
                    Ready to import {preview.total} title{preview.total === 1 ? "" : "s"}
                  </p>
                  <p className="mt-0.5 text-[11px] text-white/65">
                    {preview.newCount} new · {preview.updateCount} updated · {preview.unchangedCount} unchanged
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="Clear preview"
                  onClick={() => setPreview(null)}
                  className="rounded-full p-1 text-white/55 hover:bg-white/10 hover:text-white"
                >
                  <BsX size={16} />
                </button>
              </div>

              <div className="mt-2.5 flex flex-wrap gap-1.5 text-[10.5px] text-white/75">
                <span className="rounded-full bg-white/[0.07] px-2.5 py-0.5">
                  Watching: {preview.byStatus.watching}
                </span>
                <span className="rounded-full bg-white/[0.07] px-2.5 py-0.5">
                  Completed: {preview.byStatus.completed}
                </span>
                <span className="rounded-full bg-white/[0.07] px-2.5 py-0.5">
                  Plan: {preview.byStatus.plan}
                </span>
                <span className="rounded-full bg-white/[0.07] px-2.5 py-0.5">
                  On Hold: {preview.byStatus.hold}
                </span>
                <span className="rounded-full bg-white/[0.07] px-2.5 py-0.5">
                  Dropped: {preview.byStatus.dropped}
                </span>
              </div>

              {preview.sample.length > 0 && (
                <ul className="mt-2.5 space-y-1 text-[11.5px] text-white/75">
                  {preview.sample.map((item) => (
                    <li key={item.id} className="flex items-center justify-between gap-2 truncate">
                      <span className="truncate">{item.title}</span>
                      <span className="tnum shrink-0 text-[10.5px] text-white/50">
                        Ep {item.progress}
                        {item.rating ? ` · ★${item.rating}` : ""}
                        {item.rewatches > 0 ? ` · ${item.rewatches}x` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
                <LightSegmented
                  segments={MERGE_STRATEGIES}
                  value={strategy}
                  onChange={handleStrategyChange}
                />
                <button
                  type="button"
                  data-testid="confirm-import-btn"
                  onClick={handleApplyImport}
                  className="glass liquid-primary press inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[12px] font-semibold text-[var(--ink)]"
                >
                  <BsCheckCircleFill size={12} />
                  Import {preview.total} Title{preview.total === 1 ? "" : "s"}
                </button>
              </div>
            </div>
          )}

          {lastImportResult && (
            <p data-testid="import-success" className="mt-2.5 text-[12px] text-emerald-300">
              Imported cleanly: {lastImportResult.added} added, {lastImportResult.updated} updated,{" "}
              {lastImportResult.skipped} unchanged.
            </p>
          )}
        </div>
      </div>
    </Card>
    </div>
  );
}
