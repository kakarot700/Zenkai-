// ─────────────────────────────────────────────────────────────
//  Native Android Voice Search Bridge (ZenkaiSpeech) +
//  Human-readable Web Speech API error mapping.
// ─────────────────────────────────────────────────────────────

export interface ZenkaiSpeechPluginApi {
  isAvailable(): Promise<{ available: boolean }>;
  startListening(options?: {
    language?: string;
    prompt?: string;
  }): Promise<{ transcript: string; cancelled?: boolean }>;
}

interface CapacitorWindow {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    getPlatform?: () => string;
    Plugins?: {
      ZenkaiSpeech?: ZenkaiSpeechPluginApi;
    };
  };
}

export function getNativeSpeechPlugin(): ZenkaiSpeechPluginApi | null {
  if (typeof window === "undefined") return null;
  const cap = (window as unknown as CapacitorWindow).Capacitor;
  if (!cap) return null;
  const isAndroid =
    (typeof cap.getPlatform === "function" && cap.getPlatform() === "android") ||
    (typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
  if (!isAndroid) return null;
  const plugin = cap.Plugins?.ZenkaiSpeech;
  return plugin && typeof plugin.startListening === "function" ? plugin : null;
}

export function isNativeSpeechAvailable(): boolean {
  return getNativeSpeechPlugin() !== null;
}

export async function checkNativeSpeechAvailable(): Promise<boolean> {
  const plugin = getNativeSpeechPlugin();
  if (!plugin) return false;
  if (typeof plugin.isAvailable !== "function") return true;
  try {
    const res = await plugin.isAvailable();
    return Boolean(res?.available);
  } catch {
    return true;
  }
}

export async function listenNativeSpeech(options?: {
  language?: string;
  prompt?: string;
}): Promise<{ transcript: string; cancelled: boolean }> {
  const plugin = getNativeSpeechPlugin();
  if (!plugin) {
    throw new Error("Native voice search unavailable.");
  }
  const res = await plugin.startListening(options);
  const transcript = typeof res?.transcript === "string" ? res.transcript.trim() : "";
  return {
    transcript,
    cancelled: Boolean(res?.cancelled) || !transcript,
  };
}

/**
 * Convert Web Speech API error codes into clear, actionable user messages.
 * Returns null for user-initiated cancellations so no spurious toast fires.
 */
export function describeVoiceError(code?: string | null): string | null {
  switch (code) {
    case "aborted":
      return null;
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone permission denied — allow mic access to use voice search.";
    case "no-speech":
      return "Didn't catch anything — tap the mic and speak clearly.";
    case "audio-capture":
      return "No microphone was found on this device.";
    case "network":
      return "Speech service couldn't connect — check your internet connection.";
    case "language-not-supported":
      return "Voice search doesn't support this language yet.";
    default:
      return "Voice input unavailable — type your search instead.";
  }
}
