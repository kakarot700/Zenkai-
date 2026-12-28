import React, { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  BsBookmarkPlus,
  BsCheckCircleFill,
  BsDownload,
  BsExclamationCircle,
  BsLightningChargeFill,
  BsPhone,
  BsSend,
  BsTranslate,
  BsTrash,
} from "react-icons/bs";
import Sheet from "@/components/Sheet";
import { LightSegmented } from "@/components/ui";
import {
  alignDualSubtitles,
  buildAnkiDroidIntentUrl,
  computeSmartSpeedState,
  DEFAULT_ANKI_CONNECT_URL,
  DEFAULT_ANKI_DECK_NAME,
  DEFAULT_ANKI_MODEL_NAME,
  DEFAULT_SMART_SPEED_CONFIG,
  exportCardsToApkgJson,
  exportCardsToCsv,
  exportCardToAnkiConnect,
  findAlignedCueAt,
  formatMediaTimestamp,
  lookupJapaneseTerm,
  PROXY_JISHO_ENDPOINT,
  tokenizeJapanese,
  type AlignedSubtitlePair,
  type DictionaryEntry,
  type JapaneseToken,
  type MinedCard,
  type SmartSpeedConfig,
} from "@/lib/immersionStudio";
import type { VttCue } from "@/lib/subtitles";
import { cn } from "@/utils/cn";

export interface ImmersionStudioDrawerProps {
  open: boolean;
  onClose: () => void;
  animeTitle?: string;
  episodeNumber?: number;
  currentTimeSeconds: number;
  primaryCues: readonly VttCue[];
  secondaryCues?: readonly VttCue[];
  primaryLabel?: string;
  secondaryLabel?: string;
  /** Optional callback to capture a frame data URL (`data:image/jpeg;base64,...`) when mining a card. */
  onCaptureScreenshot?: () => Promise<string | undefined> | string | undefined;
  /** Smart Speed configuration & change handler for player integration. */
  smartSpeedConfig?: Partial<SmartSpeedConfig>;
  onChangeSmartSpeedConfig?: (next: SmartSpeedConfig) => void;
  /** Enable Jisho API fallback when a tapped term is not in the offline mini-dictionary. */
  useJishoFallback?: boolean;
  /** Initial queued mined cards (useful for controlled usage or tests). */
  initialMinedCards?: readonly MinedCard[];
  /** Optional callback invoked whenever a new card is mined. */
  onMineCard?: (card: MinedCard) => void;
  /** Optional stage-clicked `<ruby>` token request forwarded from PlayerSubtitleOverlay. */
  selectedStageToken?: {
    surface: string;
    reading?: string;
    cueText?: string;
    requestId: number;
  } | null;
}

type StudioTab = "subtitles" | "speed" | "deck";

const SMART_SPEED_PRESETS = [1.25, 1.35, 1.5] as const;

function triggerTextDownload(content: string, filename: string, mimeType: string): void {
  if (typeof document === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined") {
    return;
  }
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Lazy-loadable Immersion Studio drawer:
 *  - Live dual-subtitle view with tappable Japanese tokens & inline dictionary popover
 *  - Subtitle-aware Smart Speed controls
 *  - Mined-cards queue with 1-click AnkiConnect / AnkiDroid / CSV / APKG JSON export
 */
export const ImmersionStudioDrawer: React.FC<ImmersionStudioDrawerProps> = memo(
  function ImmersionStudioDrawer({
    open,
    onClose,
    animeTitle,
    episodeNumber,
    currentTimeSeconds,
    primaryCues,
    secondaryCues = [],
    primaryLabel = "Japanese",
    secondaryLabel = "English",
    onCaptureScreenshot,
    smartSpeedConfig,
    onChangeSmartSpeedConfig,
    useJishoFallback = true,
    initialMinedCards = [],
    onMineCard,
    selectedStageToken = null,
  }) {
    const [activeTab, setActiveTab] = useState<StudioTab>("subtitles");
    const [selectedToken, setSelectedToken] = useState<JapaneseToken | null>(null);
    const [lookupEntry, setLookupEntry] = useState<DictionaryEntry | null>(null);
    const [lookupLoading, setLookupLoading] = useState(false);

    const [minedCards, setMinedCards] = useState<MinedCard[]>(() => [...initialMinedCards]);
    const [ankiUrl, setAnkiUrl] = useState(DEFAULT_ANKI_CONNECT_URL);
    const [deckName, setDeckName] = useState(DEFAULT_ANKI_DECK_NAME);
    const [modelName, setModelName] = useState(DEFAULT_ANKI_MODEL_NAME);
    const [exportStatus, setExportStatus] = useState<{
      tone: "idle" | "success" | "error";
      message: string;
    }>({ tone: "idle", message: "" });
    const [exportBusy, setExportBusy] = useState(false);

    const [localSpeedConfig, setLocalSpeedConfig] = useState<SmartSpeedConfig>(() => ({
      ...DEFAULT_SMART_SPEED_CONFIG,
      ...(smartSpeedConfig ?? {}),
    }));

    const effectiveSpeedConfig: SmartSpeedConfig = useMemo(
      () => ({
        ...localSpeedConfig,
        ...(smartSpeedConfig ?? {}),
      }),
      [localSpeedConfig, smartSpeedConfig]
    );

    const updateSpeedConfig = useCallback(
      (patch: Partial<SmartSpeedConfig>) => {
        const next: SmartSpeedConfig = { ...effectiveSpeedConfig, ...patch };
        setLocalSpeedConfig(next);
        onChangeSmartSpeedConfig?.(next);
      },
      [effectiveSpeedConfig, onChangeSmartSpeedConfig]
    );

    const alignedPairs = useMemo<AlignedSubtitlePair[]>(
      () => alignDualSubtitles(primaryCues, secondaryCues),
      [primaryCues, secondaryCues]
    );

    const activePair = useMemo(
      () => findAlignedCueAt(alignedPairs, currentTimeSeconds),
      [alignedPairs, currentTimeSeconds]
    );

    const tokens = useMemo(
      () => (activePair ? tokenizeJapanese(activePair.primary.text) : []),
      [activePair]
    );

    const smartSpeedState = useMemo(
      () => computeSmartSpeedState(primaryCues, currentTimeSeconds, effectiveSpeedConfig),
      [primaryCues, currentTimeSeconds, effectiveSpeedConfig]
    );

    useEffect(() => {
      if (!selectedStageToken || !selectedStageToken.surface) return;
      setActiveTab("subtitles");
      const matched = tokens.find(
        (t) => t.mineable && t.surface === selectedStageToken.surface
      );
      if (matched) {
        setSelectedToken(matched);
      } else {
        const tokenized = tokenizeJapanese(selectedStageToken.surface);
        const firstMineable = tokenized.find((t) => t.mineable);
        setSelectedToken(
          firstMineable ?? {
            surface: selectedStageToken.surface,
            kind: "kanji",
            start: 0,
            end: selectedStageToken.surface.length,
            mineable: true,
            reading: selectedStageToken.reading,
            lemma: selectedStageToken.surface,
          }
        );
      }
    }, [selectedStageToken, tokens]);

    useEffect(() => {
      if (!selectedToken) {
        setLookupEntry(null);
        setLookupLoading(false);
        return;
      }

      let cancelled = false;
      setLookupLoading(true);
      const query = selectedToken.lemma || selectedToken.surface;

      lookupJapaneseTerm(query, {
        useJishoFallback,
        jishoEndpoint: PROXY_JISHO_ENDPOINT,
      })
        .then((entry) => {
          if (!cancelled) {
            setLookupEntry(entry);
            setLookupLoading(false);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setLookupEntry(null);
            setLookupLoading(false);
          }
        });

      return () => {
        cancelled = true;
      };
    }, [selectedToken, useJishoFallback]);

    const handleMineSelectedToken = useCallback(async () => {
      if (!selectedToken || !activePair) return;

      let screenshotDataUrl: string | undefined;
      if (onCaptureScreenshot) {
        try {
          screenshotDataUrl = await onCaptureScreenshot();
        } catch {
          screenshotDataUrl = undefined;
        }
      }

      const expression = lookupEntry?.word || selectedToken.lemma || selectedToken.surface;
      const reading = lookupEntry?.reading || selectedToken.reading || selectedToken.surface;
      const meaning = lookupEntry?.meanings.join("; ") || "(Custom mined term)";
      const timestampLabel = formatMediaTimestamp(currentTimeSeconds);

      const newCard: MinedCard = {
        id: `mine_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        expression,
        reading,
        meaning,
        partOfSpeech: lookupEntry?.partOfSpeech.join(", "),
        sentence: activePair.primary.text,
        secondaryTranslation: activePair.secondary?.text,
        animeTitle,
        episodeNumber,
        timestampSeconds: currentTimeSeconds,
        timestampLabel,
        screenshotDataUrl,
        tags: animeTitle ? [animeTitle.toLowerCase().replace(/[^a-z0-9]+/g, "_")] : [],
        createdAt: Date.now(),
      };

      setMinedCards((prev) => [newCard, ...prev]);
      onMineCard?.(newCard);
      setExportStatus({
        tone: "success",
        message: `Mined "${expression}" to queue (${timestampLabel || "00:00"}).`,
      });
    }, [
      selectedToken,
      activePair,
      onCaptureScreenshot,
      lookupEntry,
      currentTimeSeconds,
      animeTitle,
      episodeNumber,
      onMineCard,
    ]);

    const handleRemoveCard = useCallback((cardId: string) => {
      setMinedCards((prev) => prev.filter((item) => item.id !== cardId));
    }, []);

    const handleSendToAnkiConnect = useCallback(async () => {
      if (minedCards.length === 0 || exportBusy) return;
      setExportBusy(true);
      setExportStatus({ tone: "idle", message: "" });

      let succeeded = 0;
      let lastError = "";
      for (let i = 0; i < minedCards.length; i += 1) {
        const res = await exportCardToAnkiConnect(minedCards[i], {
          url: ankiUrl,
          deckName,
          modelName,
        });
        if (res.error) {
          lastError = res.error;
        } else {
          succeeded += 1;
        }
      }

      setExportBusy(false);
      if (succeeded === minedCards.length) {
        setExportStatus({
          tone: "success",
          message: `Exported ${succeeded} card${succeeded === 1 ? "" : "s"} to AnkiConnect (${deckName}).`,
        });
      } else {
        setExportStatus({
          tone: "error",
          message: `Exported ${succeeded}/${minedCards.length} cards. Last error: ${lastError || "Check AnkiConnect at 127.0.0.1:8765."}`,
        });
      }
    }, [minedCards, exportBusy, ankiUrl, deckName, modelName]);

    const handleExportCsv = useCallback(() => {
      if (minedCards.length === 0) return;
      const csv = exportCardsToCsv(minedCards);
      const slug = (animeTitle || "zenkai").toLowerCase().replace(/[^a-z0-9]+/g, "-");
      triggerTextDownload(csv, `${slug}-mined-cards.csv`, "text/csv;charset=utf-8");
      setExportStatus({
        tone: "success",
        message: `Downloaded RFC-4180 CSV (${minedCards.length} cards).`,
      });
    }, [minedCards, animeTitle]);

    const handleExportApkgJson = useCallback(() => {
      if (minedCards.length === 0) return;
      const json = exportCardsToApkgJson(minedCards, { deckName, modelName });
      const slug = (animeTitle || "zenkai").toLowerCase().replace(/[^a-z0-9]+/g, "-");
      triggerTextDownload(json, `${slug}-apkg-package.json`, "application/json;charset=utf-8");
      setExportStatus({
        tone: "success",
        message: `Downloaded APKG-ready JSON package (${minedCards.length} cards).`,
      });
    }, [minedCards, animeTitle, deckName, modelName]);

    const eyebrow = animeTitle
      ? `${animeTitle}${episodeNumber ? ` · Ep ${episodeNumber}` : ""}`
      : "Language Immersion";

    return (
      <Sheet
        open={open}
        onClose={onClose}
        eyebrow={eyebrow}
        title="Immersion Studio"
        icon={
          <span className="icon-badge bg-indigo-300/20 text-indigo-100">
            <BsTranslate size={14} />
          </span>
        }
      >
        <div className="space-y-4">
          <LightSegmented
            label="Immersion Studio sections"
            className="w-full"
            segments={[
              { id: "subtitles" as const, label: "Dual Subs" },
              { id: "speed" as const, label: "Smart Speed" },
              { id: "deck" as const, label: `Deck (${minedCards.length})` },
            ]}
            value={activeTab}
            onChange={setActiveTab}
          />

          {activeTab === "subtitles" && (
            <section aria-label="Dual subtitle tap-to-mine view" className="space-y-3">
              <div className="glass rounded-2xl p-3.5">
                <div className="mb-2 flex items-center justify-between text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--ink-faint)]">
                  <span>{primaryLabel}</span>
                  <span>{formatMediaTimestamp(currentTimeSeconds) || "00:00"}</span>
                </div>

                {activePair ? (
                  <div className="flex flex-wrap items-baseline gap-1 text-[17px] leading-relaxed text-[var(--ink)]">
                    {tokens.map((token, idx) => {
                      const isSelected =
                        selectedToken !== null &&
                        selectedToken.start === token.start &&
                        selectedToken.surface === token.surface;

                      if (!token.mineable) {
                        return (
                          <span
                            key={`${token.start}-${idx}`}
                            className="text-[var(--ink-soft)]"
                          >
                            {token.surface}
                          </span>
                        );
                      }

                      return (
                        <button
                          key={`${token.start}-${idx}`}
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() => setSelectedToken(isSelected ? null : token)}
                          className={cn(
                            "press rounded-lg px-1.5 py-0.5 text-left transition",
                            isSelected
                              ? "bg-indigo-400/30 text-white ring-1 ring-indigo-300/60"
                              : "bg-white/[0.05] text-[var(--ink)] hover:bg-white/[0.12]"
                          )}
                        >
                          {token.surface}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-[13px] text-[var(--ink-soft)]">
                    No active subtitle cue at the current timestamp.
                  </p>
                )}

                {activePair && (
                  <div className="mt-3 border-t border-white/10 pt-2.5">
                    <p className="mb-1 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[var(--ink-faint)]">
                      {secondaryLabel}
                    </p>
                    <p className="text-[13.5px] leading-snug text-[var(--ink-soft)]">
                      {activePair.secondary
                        ? activePair.secondary.text
                        : "No aligned secondary translation for this cue."}
                    </p>
                  </div>
                )}
              </div>

              {selectedToken && (
                <div
                  role="region"
                  aria-label="Inline dictionary lookup"
                  className="glass rounded-2xl border border-indigo-300/25 p-3.5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[18px] font-semibold text-white">
                          {lookupEntry?.word || selectedToken.surface}
                        </span>
                        {(lookupEntry?.reading || selectedToken.reading) && (
                          <span className="text-[12.5px] text-indigo-200">
                            {lookupEntry?.reading || selectedToken.reading}
                          </span>
                        )}
                      </div>
                      {lookupLoading ? (
                        <p className="mt-1 text-[12.5px] text-[var(--ink-soft)]">
                          Looking up definition…
                        </p>
                      ) : lookupEntry ? (
                        <div className="mt-1 space-y-1">
                          <p className="text-[13px] text-[var(--ink)]">
                            {lookupEntry.meanings.join("; ")}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--ink-faint)]">
                            <span className="rounded-full bg-white/[0.08] px-2 py-0.5 uppercase">
                              {lookupEntry.source}
                            </span>
                            {lookupEntry.jlpt && (
                              <span className="rounded-full bg-indigo-300/20 px-2 py-0.5 text-indigo-100">
                                {lookupEntry.jlpt}
                              </span>
                            )}
                            {lookupEntry.partOfSpeech.length > 0 && (
                              <span>{lookupEntry.partOfSpeech.join(" · ")}</span>
                            )}
                          </div>
                        </div>
                      ) : (
                        <p className="mt-1 text-[12.5px] text-[var(--ink-soft)]">
                          No dictionary match found. You can still mine this token as a custom card.
                        </p>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={handleMineSelectedToken}
                      className="press inline-flex shrink-0 items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-[12px] font-semibold text-[#0a0b0e] transition hover:bg-white/90"
                    >
                      <BsBookmarkPlus size={13} />
                      <span>Mine Card</span>
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}

          {activeTab === "speed" && (
            <section aria-label="Smart Speed controls" className="space-y-3">
              <div className="glass rounded-2xl p-3.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <span className="icon-badge bg-amber-300/20 text-amber-100">
                      <BsLightningChargeFill size={13} />
                    </span>
                    <div>
                      <p className="text-[13.5px] font-semibold text-[var(--ink)]">
                        Subtitle-Aware Smart Speed
                      </p>
                      <p className="text-[11.5px] text-[var(--ink-soft)]">
                        Normal speed during dialogue; boost during silent gaps &gt;{" "}
                        {effectiveSpeedConfig.minSilenceGapSec}s
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={effectiveSpeedConfig.enabled}
                    onClick={() => updateSpeedConfig({ enabled: !effectiveSpeedConfig.enabled })}
                    className={cn(
                      "press rounded-full px-3 py-1 text-[12px] font-semibold transition",
                      effectiveSpeedConfig.enabled
                        ? "bg-white text-[#0a0b0e]"
                        : "bg-white/10 text-[var(--ink-soft)]"
                    )}
                  >
                    {effectiveSpeedConfig.enabled ? "On" : "Off"}
                  </button>
                </div>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
                  <span className="text-[11.5px] text-[var(--ink-soft)]">Silence boost speed</span>
                  <div className="flex items-center gap-1.5" role="group" aria-label="Boost speed">
                    {SMART_SPEED_PRESETS.map((preset) => {
                      const active = Math.abs(effectiveSpeedConfig.fastSpeed - preset) < 0.01;
                      return (
                        <button
                          key={preset}
                          type="button"
                          aria-pressed={active}
                          onClick={() => updateSpeedConfig({ fastSpeed: preset })}
                          className={cn(
                            "press rounded-full px-2.5 py-1 text-[12px] font-semibold transition",
                            active
                              ? "bg-white text-[#0a0b0e]"
                              : "bg-white/[0.08] text-[var(--ink-soft)] hover:bg-white/15"
                          )}
                        >
                          {preset}x
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="mt-3 flex items-center justify-between rounded-xl bg-white/[0.04] px-3 py-2 text-[12px]">
                  <span className="text-[var(--ink-soft)]">Current Smart Speed status</span>
                  <span className="font-semibold text-[var(--ink)]">
                    {smartSpeedState.mode === "fast-forward"
                      ? `Silence Boost · ${smartSpeedState.targetSpeed}x`
                      : smartSpeedState.mode === "disabled"
                        ? `Disabled · ${smartSpeedState.targetSpeed}x`
                        : `Dialogue · ${smartSpeedState.targetSpeed}x`}
                  </span>
                </div>
              </div>
            </section>
          )}

          {activeTab === "deck" && (
            <section aria-label="Mined cards and Anki export" className="space-y-3">
              <div className="glass space-y-2.5 rounded-2xl p-3.5">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="block">
                    <span className="mb-1 block text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[var(--ink-faint)]">
                      AnkiConnect URL
                    </span>
                    <input
                      type="url"
                      value={ankiUrl}
                      onChange={(e) => setAnkiUrl(e.target.value)}
                      className="w-full rounded-xl bg-white/[0.06] px-2.5 py-1.5 text-[12.5px] text-[var(--ink)] outline-none focus:ring-1 focus:ring-white/30"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[var(--ink-faint)]">
                      Deck Name
                    </span>
                    <input
                      type="text"
                      value={deckName}
                      onChange={(e) => setDeckName(e.target.value)}
                      className="w-full rounded-xl bg-white/[0.06] px-2.5 py-1.5 text-[12.5px] text-[var(--ink)] outline-none focus:ring-1 focus:ring-white/30"
                    />
                  </label>
                </div>

                <label className="block">
                  <span className="mb-1 block text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[var(--ink-faint)]">
                    Note Type / Model
                  </span>
                  <input
                    type="text"
                    value={modelName}
                    onChange={(e) => setModelName(e.target.value)}
                    className="w-full rounded-xl bg-white/[0.06] px-2.5 py-1.5 text-[12.5px] text-[var(--ink)] outline-none focus:ring-1 focus:ring-white/30"
                  />
                </label>

                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    disabled={minedCards.length === 0 || exportBusy}
                    onClick={handleSendToAnkiConnect}
                    className="press inline-flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-[12px] font-semibold text-[#0a0b0e] transition hover:bg-white/90 disabled:opacity-40"
                  >
                    <BsSend size={12} />
                    <span>{exportBusy ? "Sending…" : "Send to AnkiConnect"}</span>
                  </button>

                  {minedCards.length > 0 && (
                    <a
                      href={buildAnkiDroidIntentUrl(minedCards[0], { deckName, modelName })}
                      className="press inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3.5 py-1.5 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/15"
                    >
                      <BsPhone size={12} />
                      <span>AnkiDroid</span>
                    </a>
                  )}

                  <button
                    type="button"
                    disabled={minedCards.length === 0}
                    onClick={handleExportCsv}
                    className="press inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3.5 py-1.5 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/15 disabled:opacity-40"
                  >
                    <BsDownload size={12} />
                    <span>Export CSV</span>
                  </button>

                  <button
                    type="button"
                    disabled={minedCards.length === 0}
                    onClick={handleExportApkgJson}
                    className="press inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3.5 py-1.5 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/15 disabled:opacity-40"
                  >
                    <BsDownload size={12} />
                    <span>APKG JSON</span>
                  </button>
                </div>
              </div>

              {minedCards.length === 0 ? (
                <p className="px-1 text-[13px] text-[var(--ink-soft)]">
                  Tap any word in the Dual Subs tab and choose &ldquo;Mine Card&rdquo; to queue
                  cards for Anki export.
                </p>
              ) : (
                <ul className="space-y-2" aria-label="Queued mined cards">
                  {minedCards.map((card) => (
                    <li
                      key={card.id}
                      className="glass flex items-start justify-between gap-3 rounded-2xl p-3"
                    >
                      <div className="min-w-0">
                        <div className="flex items-baseline gap-2">
                          <span className="text-[14.5px] font-semibold text-[var(--ink)]">
                            {card.expression}
                          </span>
                          <span className="text-[12px] text-indigo-200">{card.reading}</span>
                          {card.timestampLabel && (
                            <span className="text-[11px] text-[var(--ink-faint)]">
                              {card.timestampLabel}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[12.5px] text-[var(--ink-soft)]">
                          {card.meaning}
                        </p>
                        <p className="mt-1 truncate text-[11.5px] text-[var(--ink-faint)]">
                          {card.sentence}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveCard(card.id)}
                        aria-label={`Remove ${card.expression}`}
                        className="press flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/[0.06] text-[var(--ink-soft)] transition hover:bg-white/15 hover:text-white"
                      >
                        <BsTrash size={12} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {exportStatus.message && (
            <div
              role="status"
              aria-live="polite"
              className={cn(
                "flex items-center gap-2 rounded-xl px-3 py-2 text-[12.5px]",
                exportStatus.tone === "error"
                  ? "bg-rose-500/20 text-rose-100"
                  : "bg-emerald-500/20 text-emerald-100"
              )}
            >
              {exportStatus.tone === "error" ? (
                <BsExclamationCircle size={14} className="shrink-0" />
              ) : (
                <BsCheckCircleFill size={14} className="shrink-0" />
              )}
              <span>{exportStatus.message}</span>
            </div>
          )}
        </div>
      </Sheet>
    );
  }
);

export default ImmersionStudioDrawer;
