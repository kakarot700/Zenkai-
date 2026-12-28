// ─────────────────────────────────────────────────────────────
//  Lazy-Loaded Local P2P Episode Drop Panel (WebRTC DataChannel)
//
//  Exposes Wave 2B Track 4's `p2pEpisodeDrop.ts` inside
//  DownloadSheet without adding any bytes to WatchAnime or
//  initial entry bundles.
// ─────────────────────────────────────────────────────────────

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { BsBroadcast, BsCheck2, BsClipboard, BsDownload } from "react-icons/bs";
import {
  createP2PEpisodeReceiver,
  createP2PEpisodeSender,
  type P2PReceiverSession,
  type P2PSenderSession,
  type P2PTransferProgress,
} from "@/lib/p2pEpisodeDrop";

export interface P2PEpisodeDropPanelProps {
  title: string;
  ep: number;
  lang: "sub" | "dub";
  /** Optional ready blob/file URL from DownloadSheet to share immediately. */
  readyFileUrl?: string | null;
  readyFileName?: string | null;
}

const P2PEpisodeDropPanel = memo(function P2PEpisodeDropPanel({
  title,
  ep,
  lang,
  readyFileUrl,
  readyFileName,
}: P2PEpisodeDropPanelProps) {
  const [mode, setMode] = useState<"send" | "receive">("send");
  const [signalOut, setSignalOut] = useState("");
  const [signalIn, setSignalIn] = useState("");
  const [status, setStatus] = useState("Idle — copy or scan a peer signal token to transfer directly over local Wi-Fi.");
  const [progress, setProgress] = useState<P2PTransferProgress | null>(null);
  const [copied, setCopied] = useState(false);
  const [receivedUrl, setReceivedUrl] = useState<string | null>(null);
  const [receivedName, setReceivedName] = useState<string | null>(null);

  const senderRef = useRef<P2PSenderSession | null>(null);
  const receiverRef = useRef<P2PReceiverSession | null>(null);

  useEffect(() => {
    return () => {
      senderRef.current?.cancel();
      receiverRef.current?.cancel();
      if (receivedUrl) URL.revokeObjectURL(receivedUrl);
    };
  }, [receivedUrl]);

  const copyToken = useCallback(async (text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard?.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  }, []);

  const handleStartSend = useCallback(async () => {
    if (!readyFileUrl) {
      setStatus("Download the episode first, then click Share to generate a P2P drop token.");
      return;
    }
    try {
      setStatus("Preparing episode bytes & WebRTC offer…");
      const res = await fetch(readyFileUrl);
      const buffer = await res.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      senderRef.current?.cancel();
      const sender = createP2PEpisodeSender(
        {
          animeId: `${title}:${lang}`,
          title,
          episodeNumber: ep,
          filename: readyFileName || `${title}-ep${ep}.mp4`,
          mimeType: "video/mp4",
          data: bytes,
        },
        {
          onProgress: (p) => setProgress(p),
        }
      );
      senderRef.current = sender;
      const offer = await sender.createOffer();
      setSignalOut(offer.encoded);
      setStatus("Offer ready! Send this token to the nearby receiver, then paste their Answer below.");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not create P2P share offer.");
    }
  }, [readyFileUrl, readyFileName, title, ep, lang]);

  const handleAcceptAnswer = useCallback(async () => {
    if (!senderRef.current || !signalIn.trim()) return;
    try {
      setStatus("Connecting to peer and streaming chunks…");
      await senderRef.current.acceptAnswer(signalIn.trim());
      await senderRef.current.waitForCompletion();
      setStatus("Transfer complete & SHA-256 verified!");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "P2P handshake failed.");
    }
  }, [signalIn]);

  const handleAcceptOffer = useCallback(async () => {
    if (!signalIn.trim()) return;
    try {
      setStatus("Creating WebRTC answer & preparing receiver…");
      receiverRef.current?.cancel();
      const receiver = createP2PEpisodeReceiver({
        onProgress: (p) => setProgress(p),
      });
      receiverRef.current = receiver;
      const answer = await receiver.acceptOffer(signalIn.trim());
      setSignalOut(answer.encoded);
      setStatus("Answer ready! Send this token back to the sender to start transfer.");
      void receiver.waitForCompletion().then((result) => {
        if (result.blob) {
          const url = URL.createObjectURL(result.blob);
          setReceivedUrl(url);
          setReceivedName(result.metadata.filename);
        }
        setStatus(
          `Received ${result.metadata.filename} (${result.verified ? "SHA-256 verified" : "unverified"})!`
        );
      });
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Invalid P2P offer token.");
    }
  }, [signalIn]);

  return (
    <section
      data-testid="p2p-episode-drop-panel"
      className="mt-3 rounded-2xl border border-white/10 bg-white/[0.04] p-3.5 text-xs text-white"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-white">
          <BsBroadcast className="h-3.5 w-3.5 text-emerald-300" />
          <span>Nearby P2P Episode Drop</span>
        </div>
        <div className="flex gap-1">
          <button
            type="button"
            onClick={() => setMode("send")}
            className={`rounded-lg px-2.5 py-1 font-medium transition ${
              mode === "send" ? "bg-white/20 text-white" : "bg-white/5 text-white/65 hover:bg-white/10"
            }`}
          >
            Send
          </button>
          <button
            type="button"
            onClick={() => setMode("receive")}
            className={`rounded-lg px-2.5 py-1 font-medium transition ${
              mode === "receive" ? "bg-white/20 text-white" : "bg-white/5 text-white/65 hover:bg-white/10"
            }`}
          >
            Receive
          </button>
        </div>
      </div>

      <p className="mt-1.5 text-[11px] text-white/65">{status}</p>

      {mode === "send" ? (
        <div className="mt-2.5 space-y-2">
          <button
            type="button"
            onClick={() => void handleStartSend()}
            className="w-full rounded-xl border border-emerald-400/30 bg-emerald-500/15 px-3 py-2 font-semibold text-emerald-100 hover:bg-emerald-500/25"
          >
            Generate P2P Offer for Ep {ep}
          </button>
          {signalOut && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-white/55">
                <span>Your Offer Token</span>
                <button
                  type="button"
                  onClick={() => void copyToken(signalOut)}
                  className="inline-flex items-center gap-1 text-white/80 hover:text-white"
                >
                  {copied ? <BsCheck2 /> : <BsClipboard />}
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
              <textarea
                readOnly
                rows={2}
                value={signalOut}
                className="w-full rounded-lg border border-white/10 bg-black/40 p-2 font-mono text-[10px] text-white/80"
              />
            </div>
          )}
          <div className="space-y-1">
            <label className="block text-[10px] uppercase tracking-wider text-white/55">
              Paste Receiver Answer Token
            </label>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={signalIn}
                onChange={(e) => setSignalIn(e.target.value)}
                placeholder="Paste answer token…"
                className="flex-1 rounded-lg border border-white/10 bg-black/40 px-2.5 py-1.5 font-mono text-[11px] text-white placeholder:text-white/35"
              />
              <button
                type="button"
                onClick={() => void handleAcceptAnswer()}
                className="rounded-lg bg-white/15 px-3 py-1.5 font-semibold text-white hover:bg-white/25"
              >
                Connect
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="mt-2.5 space-y-2">
          <div className="space-y-1">
            <label className="block text-[10px] uppercase tracking-wider text-white/55">
              Paste Sender Offer Token
            </label>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={signalIn}
                onChange={(e) => setSignalIn(e.target.value)}
                placeholder="Paste offer token…"
                className="flex-1 rounded-lg border border-white/10 bg-black/40 px-2.5 py-1.5 font-mono text-[11px] text-white placeholder:text-white/35"
              />
              <button
                type="button"
                onClick={() => void handleAcceptOffer()}
                className="rounded-lg bg-white/15 px-3 py-1.5 font-semibold text-white hover:bg-white/25"
              >
                Accept
              </button>
            </div>
          </div>
          {signalOut && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-white/55">
                <span>Your Answer Token (send back)</span>
                <button
                  type="button"
                  onClick={() => void copyToken(signalOut)}
                  className="inline-flex items-center gap-1 text-white/80 hover:text-white"
                >
                  {copied ? <BsCheck2 /> : <BsClipboard />}
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
              <textarea
                readOnly
                rows={2}
                value={signalOut}
                className="w-full rounded-lg border border-white/10 bg-black/40 p-2 font-mono text-[10px] text-white/80"
              />
            </div>
          )}
          {receivedUrl && receivedName && (
            <a
              href={receivedUrl}
              download={receivedName}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-emerald-500/20 px-3 py-2 font-semibold text-emerald-100 hover:bg-emerald-500/30"
            >
              <BsDownload />
              Save {receivedName}
            </a>
          )}
        </div>
      )}

      {progress && progress.totalBytes > 0 && (
        <div className="mt-2.5">
          <div className="mb-1 flex justify-between text-[10px] text-white/65">
            <span>{progress.state}</span>
            <span>{Math.round(progress.percent)}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full w-full origin-left bg-emerald-400 transition-transform"
              style={{ transform: `scaleX(${Math.max(0, Math.min(1, progress.percent / 100))})` }}
            />
          </div>
        </div>
      )}
    </section>
  );
});

export default P2PEpisodeDropPanel;
