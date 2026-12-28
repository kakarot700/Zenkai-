import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  BsArrowCounterclockwise,
  BsArrowRepeat,
  BsBadgeCcFill,
  BsBellFill,
  BsCheck2,
  BsCheckCircleFill,
  BsCloudArrowDown,
  BsCloudDownload,
  BsCompass,
  BsDatabase,
  BsDownload,
  BsDropletHalf,
  BsImage,
  BsLightningChargeFill,
  BsPhone,
  BsPlayBtnFill,
  BsShieldCheck,
  BsSliders,
  BsTrash,
  BsUpload,
  BsX,
} from "react-icons/bs";
import PageShell from "@/components/PageShell";
import BrandIntro from "@/components/BrandIntro";
import { useSpotlightTourStore } from "@/lib/spotlightTourStore";
import { resetAllOnboardingFlags } from "@/lib/onboardingLogic";
import { Card, GhostPill, IconBadge, LightSegmented } from "@/components/ui";
import { useResolvedGraphicsState } from "@/hooks/useGraphicsState";
import useGlassPreferences, {
  WALLPAPER_OPTIONS,
  isGlassWallpaper,
} from "@/lib/glassPreferences";
import {
  MAX_CUSTOM_WALLPAPERS,
  canAddCustomWallpaper,
  clearCustomWallpaper,
  getCachedCustomWallpapers,
  loadCustomWallpapers,
  remainingWallpaperSlots,
  removeCustomWallpaper,
  resolveActiveWallpaper,
  saveCustomWallpaperFile,
  subscribeCustomWallpapers,
  type CustomWallpaperItem,
} from "@/lib/customWallpaper";
import useNotifications, {
  getBrowserNotificationPermission,
  refreshNotificationPermission,
  requestBrowserNotificationPermission,
  sendTestNotification,
  type BrowserPermissionState,
} from "@/lib/notifications";
import usePlayerSettings, {
  SUBTITLE_COLORS,
  SUBTITLE_PRESETS,
  clearAllResumeTimes,
  isGlassSubtitlePreset,
  isSubtitleGlassBox,
  subtitleBoxStyle,
  type DownloadSpeedMode,
  type QualityCap,
  type SubtitleBgColor,
  type SubtitleEdge,
  type SubtitleEnabledMode,
  type SubtitleFont,
  type SubtitlePosition,
  type SubtitleWeight,
} from "@/lib/playerSettings";
import {
  clearDirectStreamCache,
  getDirectOnlyMode,
  saveDirectOnlyMode,
} from "@/lib/directStream";
import { getAutoNext, saveAutoNext } from "@/server/stream";
import { saveBlobAsync } from "@/lib/download";
import { isCapacitorAndroid, type RuntimeWindowLike } from "@/lib/pwa";
import {
  BUNDLED_ANDROID_VERSION,
  FALLBACK_ANDROID_RELEASE,
  fetchLatestAndroidRelease,
  getInstalledAndroidVersion,
  isUpdateAvailable,
  subscribeAndroidUpdateProgress,
  triggerNativeApkUpdate,
  type AndroidReleaseInfo,
  type AndroidUpdateProgress,
  type InstalledAndroidVersion,
} from "@/lib/androidUpdater";
import useToasts from "@/lib/toast";

const SyncImportPanel = lazy(() => import("@/components/SyncImportPanel"));

const SAMPLE_LINES = [
  "Even if the sky falls tonight,",
  "we'll still keep moving forward.",
];

export default function SettingsPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const push = useToasts((s) => s.push);
  const requestReplayTour = useSpotlightTourStore((s) => s.requestReplay);
  const setHubOpen = useSpotlightTourStore((s) => s.setHubOpen);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const subtitles = usePlayerSettings((s) => s.subtitles);
  const playback = usePlayerSettings((s) => s.playback);
  const streaming = usePlayerSettings((s) => s.streaming);
  const downloads = usePlayerSettings((s) => s.downloads);
  const performance = usePlayerSettings((s) => s.performance);
  const setSubtitles = usePlayerSettings((s) => s.setSubtitles);
  const applySubtitlePreset = usePlayerSettings((s) => s.applySubtitlePreset);
  const setPlayback = usePlayerSettings((s) => s.setPlayback);
  const setStreaming = usePlayerSettings((s) => s.setStreaming);
  const setDownloads = usePlayerSettings((s) => s.setDownloads);
  const setPerformance = usePlayerSettings((s) => s.setPerformance);
  const importSettings = usePlayerSettings((s) => s.importSettings);
  const resetPlayerSettings = usePlayerSettings((s) => s.resetAll);

  const {
    tint,
    optics,
    wallpaper,
    customWallpaperActive,
    customWallpaperId,
    customWallpaperName,
    customWallpaperDim,
    setTint,
    setOptics,
    setWallpaper,
    setCustomWallpaperActive,
    setCustomWallpaperDim,
    reset: resetGlass,
  } = useGlassPreferences();

  const autoNotifyWatching = useNotifications((s) => s.autoNotifyWatching);
  const headsUpAlerts = useNotifications((s) => s.headsUpAlerts);
  const browserAlerts = useNotifications((s) => s.browserAlerts);
  const setAutoNotifyWatching = useNotifications((s) => s.setAutoNotifyWatching);
  const setHeadsUpAlerts = useNotifications((s) => s.setHeadsUpAlerts);
  const setBrowserAlerts = useNotifications((s) => s.setBrowserAlerts);
  const [notifPerm, setNotifPerm] = useState<BrowserPermissionState>(getBrowserNotificationPermission);
  const [testingNotif, setTestingNotif] = useState(false);

  const wallpaperInputRef = useRef<HTMLInputElement>(null);
  const [customPhotos, setCustomPhotos] = useState<CustomWallpaperItem[]>(getCachedCustomWallpapers);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);

  const [directOnly, setDirectOnly] = useState<boolean>(getDirectOnlyMode);
  const [autoNext, setAutoNext] = useState<boolean>(getAutoNext);
  const [replayIntro, setReplayIntro] = useState(false);
  const inAndroidApp =
    typeof window !== "undefined" &&
    isCapacitorAndroid(window as unknown as RuntimeWindowLike);
  const graphics = useResolvedGraphicsState();

  useEffect(() => {
    void refreshNotificationPermission().then((p) => setNotifPerm(p));
  }, []);

  useEffect(() => {
    const unsub = subscribeCustomWallpapers((items) => setCustomPhotos(items));
    if (getCachedCustomWallpapers().length === 0) {
      void loadCustomWallpapers().then((items) => {
        if (items.length > 0) setCustomPhotos(items);
      });
    }
    return unsub;
  }, []);

  const activeCustomPhoto = resolveActiveWallpaper(customPhotos, customWallpaperId);

  const handleCustomPhotoChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (selectedFiles.length === 0) return;

    const slotsLeft = remainingWallpaperSlots(customPhotos.length);
    if (slotsLeft <= 0) {
      push(`Maximum of ${MAX_CUSTOM_WALLPAPERS} custom photos reached`, "info", {
        detail: "Remove one photo before adding another.",
      });
      return;
    }

    const batch = selectedFiles.slice(0, slotsLeft);
    setUploadingPhoto(true);
    try {
      let lastSaved: CustomWallpaperItem | null = null;
      for (const file of batch) {
        lastSaved = await saveCustomWallpaperFile(file);
      }
      if (lastSaved) {
        setCustomWallpaperActive(true, lastSaved.label, lastSaved.id);
        push(
          batch.length > 1
            ? `${batch.length} custom wallpapers added`
            : "Main page wallpaper updated",
          "success",
          { detail: lastSaved.label }
        );
      }
      if (selectedFiles.length > batch.length) {
        push(`Saved up to the ${MAX_CUSTOM_WALLPAPERS}-photo limit`, "info");
      }
    } catch (err) {
      push("Couldn't set wallpaper", "error", {
        detail: err instanceof Error ? err.message : "Try another image.",
      });
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handleDeleteSinglePhoto = async (item: CustomWallpaperItem) => {
    const remaining = await removeCustomWallpaper(item.id);
    if (remaining.length === 0) {
      setCustomWallpaperActive(false, null, null);
    } else if (customWallpaperActive && customWallpaperId === item.id) {
      setCustomWallpaperActive(true, remaining[0].label, remaining[0].id);
    }
    push("Photo removed", "info", { detail: item.label });
  };

  const handleRemoveAllCustomPhotos = async () => {
    await clearCustomWallpaper();
    setCustomWallpaperActive(false, null, null);
    push("Custom wallpapers removed", "info");
  };

  const handleToggleBrowserAlerts = async (next: boolean) => {
    if (!next) {
      setBrowserAlerts(false);
      return;
    }
    let perm = await refreshNotificationPermission();
    if (perm === "default") {
      perm = await requestBrowserNotificationPermission();
    }
    setNotifPerm(perm);
    if (perm === "granted") {
      setBrowserAlerts(true);
      push("System episode alerts enabled", "success");
    } else {
      setBrowserAlerts(false);
      push("Notifications blocked or unavailable", "error", {
        detail:
          perm === "denied"
            ? "Enable notifications for Zenkai in your browser or device settings."
            : "This browser doesn't expose system push alerts.",
      });
    }
  };

  const handleTestNotification = async () => {
    setTestingNotif(true);
    try {
      const result = await sendTestNotification();
      setNotifPerm(result.permission);
      if (result.ok) {
        setBrowserAlerts(true);
        push("Test notification sent", "success", {
          detail: "Episode alerts are active on this device.",
        });
      } else {
        push("Couldn't send test alert", "error", { detail: result.reason });
      }
    } finally {
      setTestingNotif(false);
    }
  };

  useEffect(() => {
    const hash = location.hash.replace(/^#/, "");
    if (!hash) return;
    const el = document.getElementById(hash);
    if (el) {
      window.setTimeout(() => el.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
    }
  }, [location.hash]);

  const previewStyle = subtitleBoxStyle(subtitles, true);
  const previewIsGlass = isSubtitleGlassBox(subtitles);
  const previewPosClass =
    subtitles.position === "high"
      ? "top-4"
      : subtitles.position === "mid"
        ? "top-1/2 -translate-y-1/2"
        : "bottom-4";

  const exportJson = async () => {
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      player: { subtitles, playback, streaming, downloads, performance },
      glass: { tint, optics, wallpaper },
      directOnly,
      autoNext,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    try {
      await saveBlobAsync(blob, "zenkai-settings.json");
      push("Settings exported", "success", { detail: "Saved as zenkai-settings.json" });
    } catch (error) {
      push("Couldn't export settings", "error", {
        detail: error instanceof Error && error.message.trim() ? error.message.trim() : undefined,
      });
    }
  };

  const handleImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      if (file.size > 256 * 1024) throw new Error("File is too large.");
      const parsed = JSON.parse(await file.text()) as Record<string, unknown>;
      if (parsed.player) importSettings(parsed.player);
      else importSettings(parsed);
      if (parsed.glass && typeof parsed.glass === "object" && !Array.isArray(parsed.glass)) {
        const g = parsed.glass as Record<string, unknown>;
        if (typeof g.tint === "number") setTint(g.tint);
        if (typeof g.optics === "boolean") setOptics(g.optics);
        if (isGlassWallpaper(g.wallpaper)) setWallpaper(g.wallpaper);
      }
      if (typeof parsed.directOnly === "boolean") {
        setDirectOnly(parsed.directOnly);
        saveDirectOnlyMode(parsed.directOnly);
      }
      if (typeof parsed.autoNext === "boolean") {
        setAutoNext(parsed.autoNext);
        saveAutoNext(parsed.autoNext);
      }
      push("Settings imported", "success");
    } catch {
      push("Couldn't import settings", "error", { detail: "Make sure you selected a valid Zenkai JSON file." });
    }
  };

  const handleResetAll = async () => {
    resetPlayerSettings();
    await clearCustomWallpaper();
    resetGlass();
    setDirectOnly(true);
    saveDirectOnlyMode(true);
    setAutoNext(true);
    saveAutoNext(true);
    setAutoNotifyWatching(true);
    setHeadsUpAlerts(true);
    setBrowserAlerts(false);
    push("All settings restored to defaults", "info");
  };

  const jumpTo = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <PageShell
      eyebrow="Preferences"
      title="Settings"
      subtitle="Customize subtitles, Zenkai's own player, streaming speed, downloads, notifications, and Liquid Glass visuals. Everything is saved on this device."
      action={
        <GhostPill onClick={() => void handleResetAll()}>
          <BsArrowCounterclockwise size={12} />
          Reset all
        </GhostPill>
      }
    >
      {/* Quick section jump rail */}
      <div className="no-scrollbar mb-6 flex gap-2 overflow-x-auto pb-1">
        {[
          { id: "subtitles", label: "Subtitle Studio", icon: <BsBadgeCcFill size={12} /> },
          { id: "playback", label: "Playback", icon: <BsPlayBtnFill size={12} /> },
          { id: "servers", label: "Servers & Shield", icon: <BsShieldCheck size={12} /> },
          { id: "downloads", label: "Downloads", icon: <BsCloudDownload size={12} /> },
          { id: "notifications", label: "Notifications", icon: <BsBellFill size={12} /> },
          { id: "appearance", label: "Appearance & Speed", icon: <BsDropletHalf size={12} /> },
          { id: "data", label: "Data & Backup", icon: <BsDatabase size={12} /> },
          ...(inAndroidApp
            ? [{ id: "app-updates", label: "App Updates", icon: <BsPhone size={12} /> }]
            : []),
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => jumpTo(item.id)}
            className="press inline-flex shrink-0 items-center gap-2 rounded-full bg-white/[0.07] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--ink)] ring-1 ring-white/12 transition hover:bg-white/14"
          >
            <span className="text-[var(--accent)]">{item.icon}</span>
            {item.label}
          </button>
        ))}
      </div>

      <div className="space-y-6">
        {/* ── 1. SUBTITLE STUDIO ──────────────────────────────────────────── */}
        <section id="subtitles" className="scroll-mt-24">
          <Card
            title="Subtitle Studio"
            meta="Live preview updates Zenkai's own player immediately"
            badge={
              <IconBadge tone="accent">
                <BsBadgeCcFill size={14} />
              </IconBadge>
            }
          >
            {/* Interactive Live Cinema Preview */}
            <div className="relative mb-5 h-[185px] w-full overflow-hidden rounded-[20px] bg-gradient-to-br from-[#0b1328] via-[#1b294c] to-[#0a0f1f] ring-1 ring-white/15 [container-type:inline-size] sm:h-[220px]">
              {/* Subtle anime-sky atmospheric glows */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -left-16 -top-20 h-60 w-60 rounded-full bg-[#7f8ef9]/22 blur-3xl"
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -bottom-20 right-6 h-56 w-72 rounded-full bg-[#e9bd9c]/16 blur-3xl"
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/55 to-transparent"
              />
              <span className="pointer-events-none absolute left-3.5 top-3 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-white/45">
                Live Preview
              </span>
              <div
                className={`pointer-events-none absolute inset-x-4 flex flex-col items-center text-center transition-all duration-200 ${previewPosClass}`}
              >
                <span
                  data-testid="subtitle-preview-text"
                  style={previewStyle}
                  className={`max-w-[92%] whitespace-pre-line${previewIsGlass || isGlassSubtitlePreset(subtitles) ? " liquid-subtitle-glass subtitle-box--glass" : ""}`}
                >
                  {SAMPLE_LINES.join("\n")}
                </span>
              </div>
            </div>

            {/* One-tap presets */}
            <div className="mb-5">
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--ink-faint)]">
                Presets
              </p>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
                {SUBTITLE_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => applySubtitlePreset(preset.id)}
                    className="press rounded-[14px] bg-white/[0.05] px-3 py-2.5 text-left ring-1 ring-white/[0.08] transition hover:bg-white/[0.1] hover:ring-white/20"
                  >
                    <span className="block text-[12.5px] font-semibold text-[var(--ink)]">
                      {preset.label}
                    </span>
                    <span className="mt-0.5 block text-[10.5px] leading-snug text-[var(--ink-faint)]">
                      {preset.hint}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* Subtitle customization controls grid */}
            <div className="grid gap-4 md:grid-cols-2">
              <SettingField label="Default subtitle mode" hint="When to turn subtitles on automatically">
                <LightSegmented
                  label="Subtitle default mode"
                  className="w-full"
                  segments={[
                    { id: "sub" as SubtitleEnabledMode, label: "Sub only" },
                    { id: "always" as SubtitleEnabledMode, label: "Always on" },
                    { id: "off" as SubtitleEnabledMode, label: "Off" },
                  ]}
                  value={subtitles.enabledMode}
                  onChange={(enabledMode) => setSubtitles({ enabledMode })}
                />
              </SettingField>

              <SettingField label="Vertical position" hint="Where cues sit when controls are hidden">
                <LightSegmented
                  label="Subtitle vertical position"
                  className="w-full"
                  segments={[
                    { id: "bottom" as SubtitlePosition, label: "Bottom" },
                    { id: "mid" as SubtitlePosition, label: "Middle" },
                    { id: "high" as SubtitlePosition, label: "Top" },
                  ]}
                  value={subtitles.position}
                  onChange={(position) => setSubtitles({ position })}
                />
              </SettingField>

              <SettingField label="Font size" valueLabel={`${subtitles.size}%`}>
                <input
                  type="range"
                  min={75}
                  max={200}
                  step={5}
                  value={subtitles.size}
                  aria-label="Subtitle font size"
                  onChange={(e) => setSubtitles({ size: Number(e.target.value) })}
                  className="glass-settings__range mt-1 w-full"
                />
              </SettingField>

              <SettingField label="Background opacity" valueLabel={`${subtitles.bgOpacity}%`}>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={subtitles.bgOpacity}
                  aria-label="Subtitle background opacity"
                  onChange={(e) => setSubtitles({ bgOpacity: Number(e.target.value) })}
                  className="glass-settings__range mt-1 w-full"
                />
              </SettingField>

              <SettingField label="Font family">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: "cinema", label: "Cinema" },
                      { id: "sans", label: "Inter" },
                      { id: "clean", label: "System" },
                      { id: "rounded", label: "Rounded" },
                      { id: "serif", label: "Serif" },
                      { id: "mono", label: "Mono" },
                    ] as { id: SubtitleFont; label: string }[]
                  ).map((item) => (
                    <ChoiceChip
                      key={item.id}
                      active={subtitles.font === item.id}
                      onClick={() => setSubtitles({ font: item.id })}
                    >
                      {item.label}
                    </ChoiceChip>
                  ))}
                </div>
              </SettingField>

              <SettingField label="Font weight">
                <LightSegmented
                  label="Subtitle font weight"
                  className="w-full"
                  segments={[
                    { id: "normal" as SubtitleWeight, label: "Regular" },
                    { id: "medium" as SubtitleWeight, label: "Medium" },
                    { id: "bold" as SubtitleWeight, label: "Bold" },
                  ]}
                  value={subtitles.weight}
                  onChange={(weight) => setSubtitles({ weight })}
                />
              </SettingField>

              <SettingField label="Text color">
                <div className="flex flex-wrap items-center gap-2">
                  {SUBTITLE_COLORS.map((swatch) => {
                    const active = subtitles.color === swatch.value;
                    return (
                      <button
                        key={swatch.id}
                        type="button"
                        onClick={() => setSubtitles({ color: swatch.value })}
                        aria-label={swatch.label}
                        aria-pressed={active}
                        title={swatch.label}
                        className={`press flex h-9 items-center gap-2 rounded-full px-2.5 text-[11.5px] font-semibold transition ${
                          active
                            ? "bg-white/18 text-white ring-1 ring-[var(--accent)]"
                            : "bg-white/[0.06] text-[var(--ink-soft)] hover:bg-white/12"
                        }`}
                      >
                        <span
                          className="h-3.5 w-3.5 rounded-full ring-1 ring-black/30"
                          style={{ backgroundColor: swatch.value }}
                        />
                        <span className="hidden sm:inline">{swatch.label}</span>
                      </button>
                    );
                  })}
                </div>
              </SettingField>

              <SettingField label="Text edge style">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: "cinema", label: "Cinema Stroke" },
                      { id: "outline", label: "Outline" },
                      { id: "shadow", label: "Drop shadow" },
                      { id: "raised", label: "Raised" },
                      { id: "none", label: "None" },
                    ] as { id: SubtitleEdge; label: string }[]
                  ).map((item) => (
                    <ChoiceChip
                      key={item.id}
                      active={subtitles.edge === item.id}
                      onClick={() => setSubtitles({ edge: item.id })}
                    >
                      {item.label}
                    </ChoiceChip>
                  ))}
                </div>
              </SettingField>

              <SettingField label="Background backdrop">
                <LightSegmented
                  label="Subtitle background color"
                  className="w-full"
                  segments={[
                    { id: "navy" as SubtitleBgColor, label: "Deep Navy" },
                    { id: "black" as SubtitleBgColor, label: "Cinema Black" },
                    { id: "glass" as SubtitleBgColor, label: "Liquid Glass" },
                  ]}
                  value={subtitles.bgColor}
                  onChange={(bgColor) => setSubtitles({ bgColor })}
                />
              </SettingField>

              <SettingField
                label="Timing sync offset"
                valueLabel={`${subtitles.offset >= 0 ? "+" : ""}${subtitles.offset.toFixed(2)}s`}
                hint="Default shift (±30s in 50ms steps); in-player tweaks stay per-episode"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    aria-label="Shift default subtitle offset earlier by 50ms"
                    onClick={() => setSubtitles({ offset: Math.max(-30, Math.round((subtitles.offset - 0.05) * 20) / 20) })}
                    className="press rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-[var(--ink)] hover:bg-white/20"
                  >
                    −0.05s
                  </button>
                  <input
                    type="range"
                    min={-30}
                    max={30}
                    step={0.05}
                    value={subtitles.offset}
                    aria-label="Subtitle timing offset"
                    onChange={(e) => setSubtitles({ offset: Number(e.target.value) })}
                    className="glass-settings__range min-w-[120px] flex-1"
                  />
                  <button
                    type="button"
                    aria-label="Shift default subtitle offset later by 50ms"
                    onClick={() => setSubtitles({ offset: Math.min(30, Math.round((subtitles.offset + 0.05) * 20) / 20) })}
                    className="press rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-[var(--ink)] hover:bg-white/20"
                  >
                    +0.05s
                  </button>
                  <button
                    type="button"
                    disabled={subtitles.offset === 0}
                    onClick={() => setSubtitles({ offset: 0 })}
                    className="press rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-[var(--ink)] hover:bg-white/20 disabled:opacity-40"
                  >
                    Reset
                  </button>
                </div>
              </SettingField>
            </div>

            <div className="mt-4 divide-y divide-white/[0.07] border-t border-white/[0.07] pt-1">
              <SwitchRow
                label="Adaptive Subtitle Contrast"
                hint="Subtly boost subtitle shadow legibility over very bright scenes without moving dialogue or altering your backdrop"
                checked={subtitles.adaptiveContrast}
                onChange={(adaptiveContrast) => setSubtitles({ adaptiveContrast })}
              />
            </div>
          </Card>
        </section>

        {/* ── 2. PLAYBACK ─────────────────────────────────────────────────── */}
        <section id="playback" className="scroll-mt-24">
          <Card
            title="Playback"
            meta="Controls, skipping, speed, and episode flow"
            badge={
              <IconBadge tone="ink">
                <BsPlayBtnFill size={14} />
              </IconBadge>
            }
          >
            <div className="grid gap-4 md:grid-cols-2">
              <SettingField label="Preferred streaming quality">
                <div className="flex flex-wrap gap-1.5">
                  {(["auto", 1080, 720, 480, 360] as QualityCap[]).map((q) => (
                    <ChoiceChip
                      key={String(q)}
                      active={playback.preferredQuality === q}
                      onClick={() => setPlayback({ preferredQuality: q })}
                    >
                      {q === "auto" ? "Auto" : `${q}p`}
                    </ChoiceChip>
                  ))}
                </div>
              </SettingField>

              <SettingField label="Default playback speed">
                <div className="flex flex-wrap gap-1.5">
                  {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((sp) => (
                    <ChoiceChip
                      key={sp}
                      active={playback.defaultSpeed === sp}
                      onClick={() => setPlayback({ defaultSpeed: sp })}
                    >
                      {sp}×
                    </ChoiceChip>
                  ))}
                </div>
              </SettingField>

              <SettingField label="Double-tap & arrow seek step">
                <div className="flex flex-wrap gap-1.5">
                  {([5, 10, 15, 30] as const).map((sec) => (
                    <ChoiceChip
                      key={sec}
                      active={playback.seekStep === sec}
                      onClick={() => setPlayback({ seekStep: sec })}
                    >
                      {sec}s
                    </ChoiceChip>
                  ))}
                </div>
              </SettingField>

              <SettingField
                label="Default audio language"
                hint="Preferred track when opening a show or episode"
              >
                <LightSegmented
                  label="Default audio language"
                  className="w-full"
                  segments={[
                    { id: "sub" as const, label: "Subtitled (SUB)" },
                    { id: "dub" as const, label: "English (DUB)" },
                  ]}
                  value={playback.defaultLang}
                  onChange={(defaultLang) => setPlayback({ defaultLang })}
                />
              </SettingField>

              <SettingField label="Up Next countdown">
                <div className="flex flex-wrap gap-1.5">
                  {([3, 5, 7, 10] as const).map((sec) => (
                    <ChoiceChip
                      key={sec}
                      active={playback.upNextSeconds === sec}
                      onClick={() => setPlayback({ upNextSeconds: sec })}
                    >
                      {sec}s
                    </ChoiceChip>
                  ))}
                </div>
              </SettingField>
            </div>

            <div className="mt-4 divide-y divide-white/[0.07] border-t border-white/[0.07] pt-1">
              <SwitchRow
                label="Auto-next episode"
                hint="Show the Up Next countdown and advance automatically when an episode finishes"
                checked={autoNext}
                onChange={(val) => {
                  setAutoNext(val);
                  saveAutoNext(val);
                }}
              />
              <SwitchRow
                label="Resume where you left off"
                hint="Remember exact playback timestamps for every episode locally"
                checked={playback.resumePosition}
                onChange={(resumePosition) => setPlayback({ resumePosition })}
              />
              <SwitchRow
                label="Show Skip Intro / Outro buttons"
                hint="Display a clean floating skip button when chapter timestamps exist"
                checked={playback.showSkipButtons}
                onChange={(showSkipButtons) => setPlayback({ showSkipButtons })}
              />
              <SwitchRow
                label="Auto-skip Intro"
                hint="Jump past the opening sequence automatically"
                checked={playback.autoSkipIntro}
                onChange={(autoSkipIntro) => setPlayback({ autoSkipIntro })}
              />
              <SwitchRow
                label="Auto-skip Outro"
                hint="Jump past the ending credits automatically"
                checked={playback.autoSkipOutro}
                onChange={(autoSkipOutro) => setPlayback({ autoSkipOutro })}
              />
              <SwitchRow
                label="Auto-skip Recap"
                hint="Jump past episode recap segments automatically"
                checked={playback.autoSkipRecap}
                onChange={(autoSkipRecap) => setPlayback({ autoSkipRecap })}
              />
              <SwitchRow
                label="Prefetch next episode"
                hint="Warm the next episode's direct stream in the background for instant transitions"
                checked={playback.prefetchNext}
                onChange={(prefetchNext) => setPlayback({ prefetchNext })}
              />
            </div>
          </Card>
        </section>

        {/* ── 3. SERVERS & AD-FREE SHIELD ─────────────────────────────────── */}
        <section id="servers" className="scroll-mt-24">
          <Card
            title="Servers & Ad-Free Shield"
            meta="Universal Own Player and instant multi-server racing"
            badge={
              <IconBadge tone="accent">
                <BsShieldCheck size={14} />
              </IconBadge>
            }
          >
            <div className="divide-y divide-white/[0.07]">
              <SwitchRow
                label="Use Zenkai's own player for all servers"
                hint="Route every server choice into Zenkai's Liquid Glass player with zero popups or redirects"
                checked={streaming.universalOwnPlayer}
                onChange={(universalOwnPlayer) => setStreaming({ universalOwnPlayer })}
              />
              <SwitchRow
                label="Strict ad-free mode"
                hint="Never fall back to third-party embed pages if direct streams are temporarily unreachable"
                checked={directOnly}
                onChange={(val) => {
                  setDirectOnly(val);
                  saveDirectOnlyMode(val);
                }}
              />
              <SwitchRow
                label="Parallel ultra-fast server race"
                hint="Query MegaPlay, MegaVid, Kuroko, Zokoanime, and XXIKU simultaneously in one request"
                checked={streaming.parallelRace}
                onChange={(parallelRace) => setStreaming({ parallelRace })}
              />
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-white/[0.07] pt-3.5">
              <button
                type="button"
                onClick={() => {
                  clearDirectStreamCache();
                  push("Stream cache cleared", "success", { detail: "Next episode will re-race all direct servers." });
                }}
                className="press inline-flex items-center gap-2 rounded-full bg-white/[0.08] px-4 py-2 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/14"
              >
                <BsLightningChargeFill size={12} className="text-[var(--accent)]" />
                Clear stream cache
              </button>
            </div>
          </Card>
        </section>

        {/* ── 4. DOWNLOADS ────────────────────────────────────────────────── */}
        <section id="downloads" className="scroll-mt-24">
          <Card
            title="Downloads"
            meta="Parallel segment speed and default offline format"
            badge={
              <IconBadge tone="ink">
                <BsCloudDownload size={14} />
              </IconBadge>
            }
          >
            <div className="grid gap-4 md:grid-cols-2">
              <SettingField
                label="Download speed engine"
                hint="Turbo pulls up to 32 parallel segments for maximum speed on Android and desktop"
              >
                <LightSegmented
                  label="Download speed mode"
                  className="w-full"
                  segments={[
                    { id: "turbo" as DownloadSpeedMode, label: "Turbo (20–32×)" },
                    { id: "balanced" as DownloadSpeedMode, label: "Balanced (12–18×)" },
                    { id: "saver" as DownloadSpeedMode, label: "Saver (6–8×)" },
                  ]}
                  value={downloads.speedMode}
                  onChange={(speedMode) => setDownloads({ speedMode })}
                />
              </SettingField>

              <SettingField label="Default download quality">
                <div className="flex flex-wrap gap-1.5">
                  {(["auto", 1080, 720, 480, 360] as QualityCap[]).map((q) => (
                    <ChoiceChip
                      key={String(q)}
                      active={downloads.defaultQuality === q}
                      onClick={() => setDownloads({ defaultQuality: q })}
                    >
                      {q === "auto" ? "Auto" : `${q}p`}
                    </ChoiceChip>
                  ))}
                </div>
              </SettingField>
            </div>

            <div className="mt-4 border-t border-white/[0.07] pt-1">
              <SwitchRow
                label="Include matching subtitles (.vtt)"
                hint="Automatically bundle the preferred subtitle track beside downloaded episodes"
                checked={downloads.includeSubtitles}
                onChange={(includeSubtitles) => setDownloads({ includeSubtitles })}
              />
            </div>
          </Card>
        </section>

        {/* ── 4B. NOTIFICATIONS & ALERTS ──────────────────────────────────── */}
        <section id="notifications" className="scroll-mt-24">
          <Card
            title="Notifications & Alerts"
            meta="Episode release reminders and push alerts for your Watching list"
            badge={
              <IconBadge tone="accent">
                <BsBellFill size={14} />
              </IconBadge>
            }
          >
            <div className="divide-y divide-white/[0.07]">
              <SwitchRow
                label="Auto-notify Watching & Plan list"
                hint="Automatically track airing dates for shows saved to your Watching or Plan lists"
                checked={autoNotifyWatching}
                onChange={(val) => setAutoNotifyWatching(val)}
              />
              <SwitchRow
                label="60-minute airing heads-up"
                hint="Alert you an hour before a tracked episode premieres"
                checked={headsUpAlerts}
                onChange={(val) => setHeadsUpAlerts(val)}
              />
              <SwitchRow
                label="System push notifications"
                hint={
                  notifPerm === "denied"
                    ? "Blocked in browser or Android settings — re-enable notifications there to turn this on"
                    : "Deliver release alerts even while Zenkai is in the background"
                }
                checked={browserAlerts && notifPerm === "granted"}
                onChange={(val) => void handleToggleBrowserAlerts(val)}
              />
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-white/[0.07] pt-3.5">
              <button
                type="button"
                disabled={testingNotif}
                onClick={() => void handleTestNotification()}
                className="press inline-flex items-center gap-2 rounded-full bg-white/[0.08] px-4 py-2 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/14 disabled:opacity-60"
              >
                <BsBellFill size={12} className="text-[var(--accent)]" />
                {testingNotif ? "Sending…" : "Send test notification"}
              </button>
            </div>
          </Card>
        </section>

        {/* ── 5. APPEARANCE & PERFORMANCE ─────────────────────────────────── */}
        <section id="appearance" className="scroll-mt-24">
          <Card
            title="Appearance & Performance"
            meta="Liquid Glass material depth and ultra-fast Lite mode"
            badge={
              <IconBadge tone="accent">
                <BsDropletHalf size={14} />
              </IconBadge>
            }
          >
            <div className="grid gap-4 md:grid-cols-2">
              <SettingField
                label="Glass tint"
                valueLabel={tint === 0 ? "Ultra clear" : `${tint}%`}
              >
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={tint}
                  aria-label="Liquid Glass tint"
                  onChange={(e) => setTint(Number(e.target.value))}
                  className="glass-settings__range mt-1 w-full"
                />
              </SettingField>

              <SettingField
                label="Launch animation & walkthrough"
                hint="Replay the opening studio emblem or step through the full Zenkai feature guide anytime"
              >
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() => setReplayIntro(true)}
                    className="press inline-flex items-center gap-2 rounded-full bg-[var(--ink)] px-3.5 py-2 text-[12px] font-semibold text-[#0a0b0e] transition hover:brightness-95"
                  >
                    <BsPlayBtnFill size={12} />
                    Replay launch intro
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      resetAllOnboardingFlags(window.localStorage);
                      requestReplayTour();
                      navigate("/");
                    }}
                    className="press inline-flex items-center gap-2 rounded-full bg-white/[0.09] px-3.5 py-2 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/16"
                  >
                    <BsCompass size={12} />
                    Replay Tutorial
                  </button>
                  <button
                    type="button"
                    data-testid="settings-open-tutorial-hub"
                    onClick={() => setHubOpen(true)}
                    className="press inline-flex items-center gap-2 rounded-full bg-[var(--accent)]/20 px-3.5 py-2 text-[12px] font-semibold text-[#cfe3ff] ring-1 ring-[var(--accent)]/35 transition hover:bg-[var(--accent)]/32 hover:text-white"
                  >
                    <BsCompass size={12} />
                    All Feature Tutorials
                  </button>
                </div>
              </SettingField>
            </div>

            <div className="mt-4">
              <SettingField
                label="Gradient wallpaper"
                hint="Choose the ambient backdrop behind Liquid Glass"
              >
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
                  {WALLPAPER_OPTIONS.map((option) => {
                    const active = !customWallpaperActive && wallpaper === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setWallpaper(option.id)}
                        className={`press group rounded-[14px] p-1.5 text-left transition ${
                          active
                            ? "bg-white/14 ring-1 ring-[#7eb8ff]"
                            : "bg-white/[0.04] ring-1 ring-white/[0.08] hover:bg-white/[0.09]"
                        }`}
                      >
                        <span
                          className="relative block h-14 w-full overflow-hidden rounded-[10px] ring-1 ring-white/15 transition group-hover:scale-[1.02]"
                          style={{ background: option.swatch }}
                          aria-hidden="true"
                        />
                        <span className="mt-1.5 block px-1 text-[12px] font-semibold text-[var(--ink)]">
                          {option.label}
                        </span>
                        <span className="block px-1 text-[10px] leading-tight text-[var(--ink-faint)]">
                          {option.tagline}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </SettingField>
            </div>

            <div className="mt-4">
              <SettingField
                label="Custom photo wallpapers"
                valueLabel={`${customPhotos.length} / ${MAX_CUSTOM_WALLPAPERS} saved`}
                hint={`Save up to ${MAX_CUSTOM_WALLPAPERS} photos from your phone or computer and switch between them anytime behind Liquid Glass`}
              >
                {customPhotos.length > 0 && (
                  <div className="mb-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
                    {customPhotos.map((item) => {
                      const isSelected = customWallpaperActive && activeCustomPhoto?.id === item.id;
                      return (
                        <div
                          key={item.id}
                          className={`group relative overflow-hidden rounded-[12px] ring-2 transition ${
                            isSelected
                              ? "ring-[#7eb8ff]"
                              : "ring-white/15 hover:ring-white/35"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => setCustomWallpaperActive(true, item.label, item.id)}
                            aria-pressed={isSelected}
                            aria-label={`Use wallpaper ${item.label}`}
                            className="block h-20 w-full overflow-hidden text-left"
                          >
                            <img
                              src={item.url}
                              alt={item.label}
                              className="h-full w-full object-cover transition group-hover:scale-[1.04]"
                              decoding="async" />
                            <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/80 via-black/40 to-transparent px-2 pb-1.5 pt-4 text-[10.5px] font-semibold text-white">
                              {item.label}
                            </span>
                            {isSelected && (
                              <span
                                aria-hidden="true"
                                className="absolute left-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-[#7eb8ff] text-[#08101c] shadow"
                              >
                                <BsCheck2 size={13} />
                              </span>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteSinglePhoto(item)}
                            aria-label={`Remove ${item.label}`}
                            className="press absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-black/70 text-white/90 transition hover:bg-black hover:text-white"
                          >
                            <BsX size={15} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => wallpaperInputRef.current?.click()}
                    disabled={uploadingPhoto || !canAddCustomWallpaper(customPhotos.length)}
                    className="press inline-flex items-center gap-2 rounded-full bg-[var(--ink)] px-3.5 py-2 text-[12px] font-semibold text-[#0a0b0e] transition hover:brightness-95 disabled:opacity-50"
                  >
                    <BsImage size={12} />
                    {uploadingPhoto
                      ? "Optimizing…"
                      : canAddCustomWallpaper(customPhotos.length)
                        ? customPhotos.length === 0
                          ? "Upload photos"
                          : `Add photo (${remainingWallpaperSlots(customPhotos.length)} left)`
                        : `Limit reached (${MAX_CUSTOM_WALLPAPERS}/${MAX_CUSTOM_WALLPAPERS})`}
                  </button>
                  {customPhotos.length > 0 && !customWallpaperActive && activeCustomPhoto && (
                    <button
                      type="button"
                      onClick={() =>
                        setCustomWallpaperActive(true, activeCustomPhoto.label, activeCustomPhoto.id)
                      }
                      className="press inline-flex items-center gap-1.5 rounded-full bg-white/[0.1] px-3 py-2 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/18"
                    >
                      Apply saved photo
                    </button>
                  )}
                  {customPhotos.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleRemoveAllCustomPhotos()}
                      className="press inline-flex items-center gap-1.5 rounded-full bg-white/[0.06] px-3 py-2 text-[12px] font-semibold text-[var(--ink-soft)] transition hover:bg-white/14 hover:text-white"
                    >
                      <BsTrash size={11} />
                      Remove all
                    </button>
                  )}
                  <input
                    ref={wallpaperInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    aria-label="Upload custom wallpaper photos"
                    onChange={(e) => void handleCustomPhotoChange(e)}
                    className="hidden"
                  />
                </div>
                {activeCustomPhoto && customWallpaperActive && (
                  <div className="mt-3 max-w-sm">
                    <div className="flex items-center justify-between text-[11px] text-[var(--ink-soft)]">
                      <span>{customWallpaperName || activeCustomPhoto.label} · Dimming overlay</span>
                      <span className="tnum font-semibold text-[var(--accent)]">{customWallpaperDim}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={75}
                      step={5}
                      value={customWallpaperDim}
                      aria-label="Custom wallpaper dimming overlay"
                      onChange={(e) => setCustomWallpaperDim(Number(e.target.value))}
                      className="glass-settings__range mt-1 w-full"
                    />
                  </div>
                )}
              </SettingField>
            </div>

            <div className="mt-4 divide-y divide-white/[0.07] border-t border-white/[0.07] pt-1">
              <SwitchRow
                label="Optical edge refraction"
                hint={
                  graphics.solidAccessibility
                    ? "Overridden by system accessibility preferences"
                    : graphics.liteActive
                      ? "Inactive while Lite mode is active"
                      : graphics.tier === "balanced"
                        ? "Inactive in Balanced tier (CSS layered glass)"
                        : "Live glass lens refraction on desktop floating navigation chrome"
                }
                checked={graphics.opticsActive}
                onChange={(val) => {
                  if (val && graphics.tier !== "full") {
                    setPerformance({ graphicsTier: "full", liteGlass: false });
                  }
                  setOptics(val);
                }}
              />
              <SwitchRow
                label="Ambient Cinema Glow"
                hint="Softly bathes the area around the player in the anime's atmosphere on desktop"
                checked={performance.ambientGlow && !graphics.liteActive}
                onChange={(ambientGlow) => {
                  if (ambientGlow && graphics.liteActive) {
                    setPerformance({
                      ambientGlow: true,
                      liteGlass: false,
                      graphicsTier: graphics.detectedTier === "lite" ? "balanced" : "auto",
                    });
                  } else {
                    setPerformance({ ambientGlow });
                  }
                }}
              />
              <SwitchRow
                label="Ultra-Fast Performance Mode (Lite Glass)"
                hint="Keeps real Liquid Glass blur at a lighter radius while disabling heavy optics and samplers for smooth frame rates on mobile and older hardware"
                checked={graphics.liteActive}
                onChange={(liteGlass) =>
                  setPerformance({
                    liteGlass,
                    graphicsTier: liteGlass
                      ? "lite"
                      : graphics.detectedTier === "lite"
                        ? "balanced"
                        : "auto",
                  })
                }
              />
            </div>
          </Card>
        </section>
        {replayIntro && (
          <BrandIntro forcePlay onComplete={() => setReplayIntro(false)} />
        )}

        {/* ── 6. DATA & BACKUP ────────────────────────────────────────────── */}
        <section id="data" className="scroll-mt-24">
          <Card
            title="Data & Backup"
            meta="Everything lives locally on your device — export or move anytime"
            badge={
              <IconBadge tone="ink">
                <BsSliders size={14} />
              </IconBadge>
            }
          >
            <div className="flex flex-wrap gap-2.5">
              <button
                type="button"
                onClick={() => void exportJson()}
                className="press inline-flex items-center gap-2 rounded-full bg-[var(--ink)] px-4 py-2.5 text-[12.5px] font-semibold text-[#0a0b0e] transition hover:brightness-95"
              >
                <BsDownload size={13} />
                Export settings (.json)
              </button>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="press inline-flex items-center gap-2 rounded-full bg-white/[0.09] px-4 py-2.5 text-[12.5px] font-semibold text-[var(--ink)] transition hover:bg-white/16"
              >
                <BsUpload size={13} />
                Import settings
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                onChange={(e) => void handleImportFile(e)}
                className="hidden"
              />

              <button
                type="button"
                onClick={() => {
                  clearAllResumeTimes();
                  push("Saved episode timestamps cleared", "info");
                }}
                className="press inline-flex items-center gap-2 rounded-full bg-white/[0.06] px-4 py-2.5 text-[12.5px] font-semibold text-[var(--ink-soft)] transition hover:bg-white/12 hover:text-[var(--ink)]"
              >
                Clear resume positions
              </button>
            </div>
          </Card>
        </section>

        <section aria-label="AniList and MAL Sync">
          <Suspense fallback={null}>
            <SyncImportPanel />
          </Suspense>
        </section>

        {inAndroidApp && <AndroidUpdatesSection />}
      </div>
    </PageShell>
  );
}

function AndroidUpdatesSection() {
  const push = useToasts((s) => s.push);
  const [installedVer, setInstalledVer] = useState<InstalledAndroidVersion>(BUNDLED_ANDROID_VERSION);
  const [release, setRelease] = useState<AndroidReleaseInfo>(FALLBACK_ANDROID_RELEASE);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [progress, setProgress] = useState<AndroidUpdateProgress | null>(null);

  useEffect(() => {
    let alive = true;
    void getInstalledAndroidVersion().then((ver) => {
      if (alive) setInstalledVer(ver);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let dispose: (() => void) | undefined;
    void subscribeAndroidUpdateProgress((event) => {
      setProgress(event);
      if (event.phase === "error") setUpdating(false);
    }).then((fn) => {
      dispose = fn;
    });
    return () => {
      dispose?.();
    };
  }, []);

  const hasUpdate = isUpdateAvailable(installedVer, release);

  const checkUpdates = async () => {
    setChecking(true);
    try {
      const [latest, current] = await Promise.all([
        fetchLatestAndroidRelease(),
        getInstalledAndroidVersion(),
      ]);
      setRelease(latest);
      setInstalledVer(current);
      setChecked(true);
      if (isUpdateAvailable(current, latest)) {
        push(`Zenkai · v${latest.versionName} is available`, "success");
      } else {
        push(`Zenkai is up to date (v${current.versionName})`, "info");
      }
    } finally {
      setChecking(false);
    }
  };

  const installUpdate = async () => {
    setUpdating(true);
    setProgress({ phase: "downloading", progress: 5, downloadedBytes: 0, totalBytes: 0 });
    try {
      const res = await triggerNativeApkUpdate(release);
      if (res.status === "permission_required") {
        push("Allow installs from Zenkai in Android settings, then tap Update again", "info");
        setUpdating(false);
        setProgress(null);
      } else if (res.status === "installing") {
        push("Opening Android installer…", "success");
        setUpdating(false);
      } else {
        setUpdating(false);
        setProgress(null);
      }
    } catch (err) {
      push("Update failed", "error", {
        detail: err instanceof Error ? err.message : undefined,
      });
      setUpdating(false);
      setProgress(null);
    }
  };

  return (
    <section id="app-updates" className="scroll-mt-24">
      <Card
        title="App Updates"
        meta={`Installed version v${installedVer.versionName} (build ${installedVer.versionCode})`}
        badge={
          <IconBadge tone="accent">
            <BsPhone size={14} />
          </IconBadge>
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <BsCheckCircleFill
              size={15}
              className={`mt-0.5 shrink-0 ${
                hasUpdate ? "text-[var(--accent)]" : "text-[var(--success)]"
              }`}
              aria-hidden="true"
            />
            <div>
              <p className="text-[13.5px] font-semibold text-[var(--ink)]">
                {hasUpdate
                  ? `Zenkai · v${release.versionName} is ready`
                  : checked
                    ? `You're up to date · v${installedVer.versionName}`
                    : `Zenkai Android · v${installedVer.versionName}`}
              </p>
              <p className="mt-0.5 text-[11.5px] text-[var(--ink-faint)]">
                {hasUpdate
                  ? "Install the latest build directly inside Zenkai."
                  : "Zenkai automatically notifies you when a newer version is available."}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {hasUpdate && (
              <button
                type="button"
                onClick={() => void installUpdate()}
                disabled={updating}
                className="press inline-flex items-center gap-2 rounded-full bg-[var(--ink)] px-4 py-2 text-[12px] font-semibold text-[#0a0b0e] transition hover:brightness-95 disabled:opacity-60"
              >
                <BsCloudArrowDown size={13} />
                {updating ? `Updating ${progress?.progress ?? 0}%` : `Update to v${release.versionName}`}
              </button>
            )}
            <button
              type="button"
              onClick={() => void checkUpdates()}
              disabled={checking || updating}
              className="press inline-flex items-center gap-1.5 rounded-full bg-white/[0.08] px-4 py-2 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/15 disabled:opacity-60"
            >
              <BsArrowRepeat size={13} className={checking ? "animate-spin" : undefined} />
              {checking ? "Checking…" : "Check for updates"}
            </button>
          </div>
        </div>

        {progress && updating && (
          <div className="mt-3 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-[var(--ink-soft)]">
              <span>
                {progress.phase === "installing"
                  ? "Opening Android installer…"
                  : "Downloading update…"}
              </span>
              <span className="tnum font-semibold text-[var(--ink)]">{progress.progress}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full w-full origin-left rounded-full bg-[var(--accent)] transition-transform duration-200"
                style={{ transform: `scaleX(${Math.max(0.04, Math.min(1, progress.progress / 100))})` }}
              />
            </div>
          </div>
        )}
      </Card>
    </section>
  );
}

/* ── Local form primitives ─────────────────────────────────────────────── */

function SettingField({
  label,
  valueLabel,
  hint,
  children,
}: {
  label: string;
  valueLabel?: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-[16px] bg-white/[0.035] p-3.5 ring-1 ring-white/[0.06]">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <span className="text-[12.5px] font-semibold text-[var(--ink)]">{label}</span>
        {valueLabel && (
          <span className="tnum text-[11.5px] font-semibold text-[var(--accent)]">{valueLabel}</span>
        )}
      </div>
      {children}
      {hint && <p className="mt-2 text-[11px] leading-snug text-[var(--ink-faint)]">{hint}</p>}
    </div>
  );
}

function ChoiceChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`press rounded-full px-3 py-1.5 text-[12px] font-semibold transition ${
        active
          ? "bg-[var(--ink)] text-[#0a0b0e]"
          : "bg-white/[0.07] text-[var(--ink-soft)] hover:bg-white/14 hover:text-[var(--ink)]"
      }`}
    >
      {children}
    </button>
  );
}

function SwitchRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="flex w-full items-center justify-between gap-4 py-3 text-left transition hover:opacity-95"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[13.5px] font-semibold text-[var(--ink)]">{label}</span>
        <span className="mt-0.5 block text-[11.5px] leading-snug text-[var(--ink-faint)]">{hint}</span>
      </span>
      <span
        data-checked={checked ? "true" : "false"}
        className="liquid-switch shrink-0 scale-[0.84]"
        aria-hidden="true"
      >
        <span className="liquid-switch__thumb" />
      </span>
    </button>
  );
}
