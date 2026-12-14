import { useCallback, useEffect, useRef, useState } from "react";
import useToasts from "@/lib/toast";

interface Recognition {
  lang: string;
  interimResults: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start(): void;
  abort(): void;
}
type VoiceWindow = Window & { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };

/** Shared, feature-detected mic for both search inputs. Never leave the
 * microphone or its callbacks active after the input goes away. */
export function useVoiceInput(onText: (value: string) => void) {
  const w = window as VoiceWindow;
  const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  const recognition = useRef<Recognition | null>(null);
  const [listening, setListening] = useState(false);
  const accept = useRef(onText);
  accept.current = onText;
  const stop = useCallback(() => {
    const rec = recognition.current;
    recognition.current = null;
    if (rec) {
      rec.onresult = rec.onerror = rec.onend = null;
      try { rec.abort(); } catch { /* recognition already ended */ }
    }
    setListening(false);
  }, []);
  useEffect(() => () => {
    const rec = recognition.current;
    recognition.current = null;
    if (rec) {
      rec.onresult = rec.onerror = rec.onend = null;
      try { rec.abort(); } catch { /* unmount during shutdown */ }
    }
  }, []);
  const toggle = () => {
    if (recognition.current) { stop(); return; }
    if (!Ctor) return;
    let rec: Recognition;
    try { rec = new Ctor(); }
    catch { useToasts.getState().push("Voice input unavailable — type your search instead", "info"); return; }
    recognition.current = rec;
    rec.lang = navigator.language || "en";
    rec.interimResults = true;
    rec.onresult = (e) => accept.current(Array.from(e.results, (r) => r[0].transcript).join(" ").trim());
    rec.onend = () => { recognition.current = null; setListening(false); };
    rec.onerror = () => { stop(); useToasts.getState().push("Voice input unavailable — type your search instead", "info"); };
    try { rec.start(); setListening(true); } catch { rec.onerror(); }
  };
  return { supported: Boolean(Ctor), listening, stop, toggle };
}
