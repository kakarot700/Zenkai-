import { useCallback, useEffect, useRef, useState } from "react";
import {
  checkNativeSpeechAvailable,
  describeVoiceError,
  isNativeSpeechAvailable,
  listenNativeSpeech,
} from "@/lib/androidSpeech";
import useToasts from "@/lib/toast";

interface SpeechRecognitionResultLike {
  readonly isFinal?: boolean;
  readonly [index: number]: { readonly transcript: string };
}

interface SpeechRecognitionEventLike {
  readonly results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  readonly error?: string;
}

interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: SpeechRecognitionErrorEventLike) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type VoiceWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};

function getWebSpeechCtor(): (new () => Recognition) | undefined {
  if (typeof window === "undefined") return undefined;
  const w = window as VoiceWindow;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

/**
 * Shared, feature-detected voice search hook for both search inputs.
 * Uses native Android RecognizerIntent via `ZenkaiSpeech` inside Capacitor APK
 * and Web Speech API in desktop/mobile browsers, with clear error handling and
 * clean unmount teardown.
 */
export function useVoiceInput(
  onText: (value: string) => void,
  options?: { onFinal?: (value: string) => void }
) {
  const webCtor = getWebSpeechCtor();
  const nativeBridge = isNativeSpeechAvailable();
  const [nativeAvailable, setNativeAvailable] = useState(nativeBridge);
  const [listening, setListening] = useState(false);

  const recognitionRef = useRef<Recognition | null>(null);
  const nativeActiveRef = useRef(false);
  const mountedRef = useRef(true);
  const acceptRef = useRef(onText);
  acceptRef.current = onText;
  const finalRef = useRef(options?.onFinal);
  finalRef.current = options?.onFinal;

  useEffect(() => {
    mountedRef.current = true;
    if (nativeBridge) {
      void checkNativeSpeechAvailable().then((ok) => {
        if (mountedRef.current) setNativeAvailable(ok);
      });
    }
    return () => {
      mountedRef.current = false;
      nativeActiveRef.current = false;
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      if (rec) {
        rec.onresult = rec.onerror = rec.onend = null;
        try {
          rec.abort();
        } catch {
          /* unmount during shutdown */
        }
      }
    };
  }, [nativeBridge]);

  const stop = useCallback(() => {
    nativeActiveRef.current = false;
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = rec.onerror = rec.onend = null;
      try {
        rec.abort();
      } catch {
        /* recognition already ended */
      }
    }
    setListening(false);
  }, []);

  const toggle = useCallback(() => {
    if (listening || recognitionRef.current || nativeActiveRef.current) {
      stop();
      return;
    }

    // 1. Capacitor Android native voice search (reliable in WebView)
    if (isNativeSpeechAvailable() && nativeAvailable) {
      nativeActiveRef.current = true;
      setListening(true);
      void listenNativeSpeech({
        language: typeof navigator !== "undefined" ? navigator.language || "en-US" : "en-US",
        prompt: "Say an anime title…",
      })
        .then(({ transcript, cancelled }) => {
          if (!mountedRef.current || !nativeActiveRef.current) return;
          if (!cancelled && transcript) {
            acceptRef.current(transcript);
            finalRef.current?.(transcript);
          }
        })
        .catch((err) => {
          if (!mountedRef.current) return;
          const message =
            err instanceof Error && err.message
              ? err.message
              : "Voice input unavailable — type your search instead.";
          useToasts.getState().push(message, "info");
        })
        .finally(() => {
          nativeActiveRef.current = false;
          if (mountedRef.current) setListening(false);
        });
      return;
    }

    // 2. Web Speech API in desktop / mobile browsers
    const Ctor = getWebSpeechCtor();
    if (!Ctor) return;

    let rec: Recognition;
    try {
      rec = new Ctor();
    } catch {
      useToasts.getState().push("Voice input unavailable — type your search instead.", "info");
      return;
    }

    recognitionRef.current = rec;
    rec.lang = typeof navigator !== "undefined" ? navigator.language || "en-US" : "en-US";
    rec.continuous = false;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    let latestTranscript = "";
    let sawFinal = false;

    rec.onresult = (e) => {
      const parts: string[] = [];
      let hasFinal = false;
      for (let i = 0; i < e.results.length; i++) {
        const res = e.results[i];
        const piece = res?.[0]?.transcript?.trim();
        if (piece) parts.push(piece);
        if (res?.isFinal) hasFinal = true;
      }
      const combined = parts.join(" ").trim();
      if (combined) {
        latestTranscript = combined;
        acceptRef.current(combined);
      }
      if (hasFinal && combined) {
        sawFinal = true;
      }
    };

    rec.onend = () => {
      if (recognitionRef.current === rec) {
        recognitionRef.current = null;
      }
      if (mountedRef.current) {
        setListening(false);
        if (sawFinal && latestTranscript) {
          finalRef.current?.(latestTranscript);
        }
      }
    };

    rec.onerror = (e) => {
      stop();
      const message = describeVoiceError(e?.error);
      if (message) {
        useToasts.getState().push(message, "info");
      }
    };

    try {
      rec.start();
      setListening(true);
    } catch {
      stop();
      useToasts.getState().push("Couldn't start microphone — allow mic access and try again.", "info");
    }
  }, [listening, nativeAvailable, stop]);

  const supported = (nativeBridge && nativeAvailable) || Boolean(webCtor);
  return { supported, listening, stop, toggle };
}
