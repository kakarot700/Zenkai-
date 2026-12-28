// ─────────────────────────────────────────────────────────────
//  W3C Remote Playback API + Safari AirPlay Helper
//
//  Feature-detected wrapper with zero unsupported API assumptions
//  (Chrome 64+ / Android 7 WebView safe).
// ─────────────────────────────────────────────────────────────

export type RemotePlaybackKind = "airplay" | "remote-playback" | "none";

export interface RemotePlaybackCapability {
  supported: boolean;
  kind: RemotePlaybackKind;
  label: string;
}

interface AirPlayVideoElement extends HTMLVideoElement {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
}

interface W3CRemotePlayback {
  state?: "connecting" | "connected" | "disconnected";
  prompt?: () => Promise<void>;
  watchAvailability?: (callback: (available: boolean) => void) => Promise<number>;
  cancelWatchAvailability?: (id?: number) => Promise<void>;
}

interface RemoteCapableVideoElement extends Omit<AirPlayVideoElement, "remote"> {
  remote?: W3CRemotePlayback;
}

export function getRemotePlaybackCapability(
  video: HTMLVideoElement | null | undefined
): RemotePlaybackCapability {
  if (!video) {
    return { supported: false, kind: "none", label: "Cast" };
  }
  const v = video as RemoteCapableVideoElement;
  if (typeof v.webkitShowPlaybackTargetPicker === "function") {
    return { supported: true, kind: "airplay", label: "AirPlay" };
  }
  if (v.remote && typeof v.remote.prompt === "function") {
    return { supported: true, kind: "remote-playback", label: "Cast / Remote Playback" };
  }
  return { supported: false, kind: "none", label: "Cast" };
}

export function watchRemotePlaybackAvailability(
  video: HTMLVideoElement | null | undefined,
  onChange: (available: boolean) => void
): () => void {
  if (!video) {
    onChange(false);
    return () => {};
  }
  const v = video as RemoteCapableVideoElement;
  const cap = getRemotePlaybackCapability(video);
  if (!cap.supported) {
    onChange(false);
    return () => {};
  }

  let disposed = false;

  if (cap.kind === "airplay") {
    onChange(true);
    const onAvailability = (event: Event) => {
      if (disposed) return;
      const avail = (event as Event & { availability?: string }).availability;
      if (avail === "available" || avail === "not-available") {
        onChange(avail === "available");
      }
    };
    v.addEventListener("webkitplaybacktargetavailabilitychanged", onAvailability);
    return () => {
      disposed = true;
      v.removeEventListener("webkitplaybacktargetavailabilitychanged", onAvailability);
    };
  }

  // W3C Remote Playback API
  let watchId: number | null = null;
  if (v.remote && typeof v.remote.watchAvailability === "function") {
    void v.remote
      .watchAvailability((available) => {
        if (!disposed) onChange(Boolean(available));
      })
      .then((id) => {
        if (disposed) {
          void v.remote?.cancelWatchAvailability?.(id).catch(() => undefined);
          return;
        }
        watchId = id;
      })
      .catch(() => {
        // Browsers that disallow background availability monitoring still allow prompt() on gesture.
        if (!disposed) onChange(true);
      });
  } else {
    onChange(true);
  }

  return () => {
    disposed = true;
    if (watchId !== null && v.remote && typeof v.remote.cancelWatchAvailability === "function") {
      void v.remote.cancelWatchAvailability(watchId).catch(() => undefined);
    }
  };
}

export async function promptRemotePlayback(
  video: HTMLVideoElement | null | undefined
): Promise<{ ok: boolean; kind: RemotePlaybackKind; reason?: string }> {
  const cap = getRemotePlaybackCapability(video);
  if (!video || !cap.supported) {
    return {
      ok: false,
      kind: "none",
      reason: "Remote Playback / AirPlay is not supported on this browser.",
    };
  }

  const v = video as RemoteCapableVideoElement;
  try {
    if (cap.kind === "airplay" && typeof v.webkitShowPlaybackTargetPicker === "function") {
      v.webkitShowPlaybackTargetPicker();
      return { ok: true, kind: "airplay" };
    }
    if (cap.kind === "remote-playback" && v.remote && typeof v.remote.prompt === "function") {
      await v.remote.prompt();
      return { ok: true, kind: "remote-playback" };
    }
    return { ok: false, kind: "none", reason: "No casting picker available." };
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : "Casting canceled or unavailable.";
    return { ok: false, kind: cap.kind, reason: message };
  }
}
