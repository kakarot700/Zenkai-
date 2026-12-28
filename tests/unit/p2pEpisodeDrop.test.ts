import test from "node:test";
import assert from "node:assert/strict";
import {
  IncrementalSha256,
  bytesToHex,
  createP2PEpisodeReceiver,
  createP2PEpisodeSender,
  decodeChunkFrame,
  decodeSignalPayload,
  encodeChunkFrame,
  encodeSignalPayload,
  sha256Pure,
  type RTCDataChannelLike,
  type RTCPeerConnectionLike,
  type RTCSessionDescriptionLike,
} from "../../src/lib/p2pEpisodeDrop";

// ── Deterministic In-Memory WebRTC Pair for Unit Testing ──────

class MockDataChannel implements RTCDataChannelLike {
  readonly label: string;
  readyState: "connecting" | "open" | "closing" | "closed" = "connecting";
  binaryType = "arraybuffer";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: ((ev?: unknown) => void) | null = null;
  onclose: ((ev?: unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: string | ArrayBuffer | ArrayBufferView }) => void) | null = null;
  onbufferedamountlow: ((ev?: unknown) => void) | null = null;

  peer: MockDataChannel | null = null;
  simulateBackpressure: boolean;
  backpressureHits = 0;
  corruptChunkIndex = -1;
  private sentBinaryCount = 0;
  private pendingQueue: Array<{ payload: string | ArrayBuffer | ArrayBufferView; size: number }> = [];
  private draining = false;

  constructor(label: string, simulateBackpressure = false) {
    this.label = label;
    this.simulateBackpressure = simulateBackpressure;
  }

  private scheduleDrain(): void {
    if (this.draining) return;
    this.draining = true;
    const step = () => {
      const next = this.pendingQueue.shift();
      if (!next) {
        this.draining = false;
        return;
      }
      const target = this.peer;
      if (target && target.readyState === "open" && target.onmessage) {
        target.onmessage({ data: next.payload });
      }
      this.bufferedAmount = Math.max(0, this.bufferedAmount - next.size);
      if (this.bufferedAmount <= this.bufferedAmountLowThreshold && this.onbufferedamountlow) {
        this.onbufferedamountlow();
      }
      if (this.pendingQueue.length > 0) {
        setTimeout(step, 1);
      } else {
        this.draining = false;
      }
    };
    setTimeout(step, 1);
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== "open") {
      throw new Error("MockDataChannel is not open");
    }
    const target = this.peer;
    if (!target || target.readyState !== "open") return;

    let payloadToDeliver: string | ArrayBuffer | ArrayBufferView = data;
    let size = 0;
    if (typeof data === "string") {
      size = data.length;
    } else if (data instanceof Uint8Array) {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      if (this.sentBinaryCount === this.corruptChunkIndex && copy.byteLength > 42) {
        copy[copy.byteLength - 1] ^= 0xff;
      }
      this.sentBinaryCount += 1;
      size = copy.byteLength;
      payloadToDeliver = copy.buffer;
    } else if (data instanceof ArrayBuffer) {
      size = data.byteLength;
      payloadToDeliver = data.slice(0);
    }

    if (this.simulateBackpressure) {
      this.bufferedAmount += size;
      if (typeof data !== "string") {
        this.backpressureHits += 1;
      }
      this.pendingQueue.push({ payload: payloadToDeliver, size });
      this.scheduleDrain();
      return;
    }

    queueMicrotask(() => {
      if (target.readyState === "open" && target.onmessage) {
        target.onmessage({ data: payloadToDeliver });
      }
    });
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    if (this.onclose) this.onclose();
    if (this.peer && this.peer.readyState !== "closed") {
      this.peer.readyState = "closed";
      if (this.peer.onclose) this.peer.onclose();
    }
  }
}

function createMockWebRtcNetwork(options: {
  simulateBackpressure?: boolean;
  corruptChunkIndex?: number;
} = {}) {
  let senderChannel: MockDataChannel | null = null;
  let receiverPc: MockPeerConnection | null = null;

  class MockPeerConnection implements RTCPeerConnectionLike {
    iceGatheringState: "new" | "gathering" | "complete" = "new";
    localDescription: RTCSessionDescriptionLike | null = null;
    onicegatheringstatechange: ((ev?: unknown) => void) | null = null;
    onicecandidate: ((ev: { candidate: unknown | null }) => void) | null = null;
    ondatachannel: ((ev: { channel: RTCDataChannelLike }) => void) | null = null;
    readonly role: "sender" | "receiver";

    constructor(role: "sender" | "receiver") {
      this.role = role;
    }

    createDataChannel(label: string): RTCDataChannelLike {
      const dc = new MockDataChannel(label, Boolean(options.simulateBackpressure));
      if (options.corruptChunkIndex !== undefined) {
        dc.corruptChunkIndex = options.corruptChunkIndex;
      }
      senderChannel = dc;
      return dc;
    }

    async createOffer(): Promise<RTCSessionDescriptionLike> {
      return { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 192.168.1.10\r\na=candidate:local-host\r\n" };
    }

    async createAnswer(): Promise<RTCSessionDescriptionLike> {
      return { type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 192.168.1.11\r\na=candidate:local-host\r\n" };
    }

    async setLocalDescription(desc: RTCSessionDescriptionLike): Promise<void> {
      this.localDescription = desc;
      this.iceGatheringState = "gathering";
      queueMicrotask(() => {
        this.iceGatheringState = "complete";
        if (this.onicegatheringstatechange) this.onicegatheringstatechange();
        if (this.onicecandidate) this.onicecandidate({ candidate: null });
      });
    }

    async setRemoteDescription(desc: RTCSessionDescriptionLike): Promise<void> {
      if (this.role === "sender" && desc.type === "answer" && senderChannel && receiverPc) {
        const rxChannel = new MockDataChannel(senderChannel.label, false);
        senderChannel.peer = rxChannel;
        rxChannel.peer = senderChannel;

        queueMicrotask(() => {
          if (receiverPc && receiverPc.ondatachannel) {
            receiverPc.ondatachannel({ channel: rxChannel });
          }
          senderChannel!.readyState = "open";
          rxChannel.readyState = "open";
          if (rxChannel.onopen) rxChannel.onopen();
          if (senderChannel!.onopen) senderChannel!.onopen();
        });
      }
    }

    close(): void {
      // no-op
    }
  }

  return {
    createSenderPc: () => new MockPeerConnection("sender"),
    createReceiverPc: () => {
      const pc = new MockPeerConnection("receiver");
      receiverPc = pc;
      return pc;
    },
    getSenderChannel: () => senderChannel,
  };
}

// ── Tests ─────────────────────────────────────────────────────

test("pure-JS SHA-256 matches FIPS 180-4 test vectors (single-shot and incremental)", () => {
  const enc = new TextEncoder();
  assert.equal(
    bytesToHex(sha256Pure(new Uint8Array(0))),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  );
  assert.equal(
    bytesToHex(sha256Pure(enc.encode("abc"))),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  );

  const longText = "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
  const inc = new IncrementalSha256();
  const bytes = enc.encode(longText);
  inc.update(bytes.subarray(0, 17));
  inc.update(bytes.subarray(17, 40));
  inc.update(bytes.subarray(40));
  assert.equal(
    bytesToHex(inc.digest()),
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
  );
});

test("encodeSignalPayload / decodeSignalPayload round-trips QR-friendly payloads and rejects invalid ones", () => {
  const encoded = encodeSignalPayload({
    v: 1,
    type: "offer",
    sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
    meta: {
      animeId: "frieren",
      episodeNumber: 12,
      title: "Frieren: Beyond Journey's End",
      filename: "Frieren - Ep 12.mp4",
      totalBytes: 123456,
    },
  });
  assert.ok(encoded.startsWith("ZKP2P1."));

  const decoded = decodeSignalPayload(encoded);
  assert.equal(decoded.v, 1);
  assert.equal(decoded.type, "offer");
  assert.equal(decoded.meta?.animeId, "frieren");
  assert.equal(decoded.meta?.episodeNumber, 12);

  assert.throws(() => decodeSignalPayload(""), /Empty P2P signal payload/);
  assert.throws(() => decodeSignalPayload("ZKP2P1.not-valid-json"), /Invalid P2P signal payload/);
});

test("encodeChunkFrame / decodeChunkFrame preserves chunk index, SHA-256 hash, and payload", () => {
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const hash = sha256Pure(payload);
  const frame = encodeChunkFrame(42, payload, hash);
  const decoded = decodeChunkFrame(frame);

  assert.equal(decoded.chunkIndex, 42);
  assert.ok(decoded.chunkSha256);
  assert.equal(bytesToHex(decoded.chunkSha256!), bytesToHex(hash));
  assert.deepEqual(Array.from(decoded.payload), Array.from(payload));
});

test("end-to-end zero-server P2P episode drop transfers with backpressure, SHA-256 verification, and Blob assembly", async () => {
  // 20 KB synthetic episode bytes across 20 x 1 KB chunks with tight backpressure watermarks
  const episodeBytes = new Uint8Array(20 * 1024);
  for (let i = 0; i < episodeBytes.length; i += 1) {
    episodeBytes[i] = (i * 31 + 7) & 0xff;
  }
  const expectedSha = bytesToHex(sha256Pure(episodeBytes));

  const net = createMockWebRtcNetwork({ simulateBackpressure: true });
  const senderProgress: number[] = [];
  const receiverProgress: number[] = [];
  const streamedChunks: number[] = [];

  const sender = createP2PEpisodeSender(
    {
      animeId: "154587",
      episodeNumber: 7,
      title: "Frieren",
      filename: "Frieren - Ep 7.mp4",
      mimeType: "video/mp4",
      data: episodeBytes,
    },
    {
      chunkSize: 1024,
      highWaterMark: 2048,
      lowWaterMark: 1024,
      perChunkHash: true,
      createPeerConnection: net.createSenderPc,
      sha256: async (d) => sha256Pure(d),
      onProgress: (p) => senderProgress.push(p.percent),
    }
  );

  const receiver = createP2PEpisodeReceiver({
    assembleBlob: true,
    createPeerConnection: net.createReceiverPc,
    sha256: async (d) => sha256Pure(d),
    onChunk: (_chunk, idx) => streamedChunks.push(idx),
    onProgress: (p) => receiverProgress.push(p.percent),
  });

  // 1. Sender generates QR-friendly offer with gathered ICE candidates
  const offer = await sender.createOffer();
  assert.equal(offer.metadata.totalChunks, 20);
  assert.equal(offer.metadata.fileSha256, expectedSha);

  // 2. Receiver imports offer and produces QR-friendly answer
  const answer = await receiver.acceptOffer(offer.encoded);
  assert.ok(answer.encoded.startsWith("ZKP2P1."));

  // 3. Sender imports answer -> data channel opens -> handshake -> chunked transfer -> verified
  await sender.acceptAnswer(answer.encoded);

  const [sendRes, recvRes] = await Promise.all([
    sender.waitForCompletion(),
    receiver.waitForCompletion(),
  ]);

  assert.equal(sendRes.verified, true);
  assert.equal(recvRes.verified, true);
  assert.equal(recvRes.sha256, expectedSha);
  assert.equal(recvRes.metadata.filename, "Frieren - Ep 7.mp4");
  assert.equal(streamedChunks.length, 20);
  assert.ok(recvRes.blob instanceof Blob);

  const assembled = new Uint8Array(await recvRes.blob!.arrayBuffer());
  assert.equal(assembled.byteLength, episodeBytes.byteLength);
  assert.equal(bytesToHex(sha256Pure(assembled)), expectedSha);
  assert.ok(senderProgress[senderProgress.length - 1] === 100);
  assert.ok(receiverProgress[receiverProgress.length - 1] === 100);
  assert.ok((net.getSenderChannel()?.backpressureHits || 0) >= 20);

  sender.close();
  receiver.close();
});

test("receiver detects corrupted chunk via per-chunk SHA-256 and fails transfer cleanly", async () => {
  const episodeBytes = new Uint8Array(4096);
  for (let i = 0; i < episodeBytes.length; i += 1) {
    episodeBytes[i] = i & 0xff;
  }

  const net = createMockWebRtcNetwork({ corruptChunkIndex: 2 });

  const sender = createP2PEpisodeSender(
    {
      animeId: "1",
      episodeNumber: 1,
      title: "Corrupt Test",
      filename: "test.mp4",
      data: episodeBytes,
    },
    {
      chunkSize: 1024,
      perChunkHash: true,
      createPeerConnection: net.createSenderPc,
      sha256: async (d) => sha256Pure(d),
    }
  );

  const receiver = createP2PEpisodeReceiver({
    createPeerConnection: net.createReceiverPc,
    sha256: async (d) => sha256Pure(d),
  });

  const offer = await sender.createOffer();
  const answer = await receiver.acceptOffer(offer.encoded);
  await sender.acceptAnswer(answer.encoded);

  await assert.rejects(
    receiver.waitForCompletion(),
    /Per-chunk SHA-256 verification failed at chunk 2/
  );
  await assert.rejects(
    sender.waitForCompletion(),
    /Per-chunk SHA-256 verification failed at chunk 2/
  );

  sender.close();
  receiver.close();
});

test("receiver can reject transfer during metadata handshake and cancel cleanly", async () => {
  const episodeBytes = new Uint8Array(2048);
  const net = createMockWebRtcNetwork();

  const sender = createP2PEpisodeSender(
    {
      animeId: "99",
      episodeNumber: 3,
      title: "Rejected Show",
      filename: "rejected.mp4",
      data: episodeBytes,
    },
    {
      chunkSize: 1024,
      createPeerConnection: net.createSenderPc,
      sha256: async (d) => sha256Pure(d),
    }
  );

  const receiver = createP2PEpisodeReceiver({
    createPeerConnection: net.createReceiverPc,
    sha256: async (d) => sha256Pure(d),
    onMetadata: () => false,
  });

  const offer = await sender.createOffer();
  const answer = await receiver.acceptOffer(offer.encoded);
  await sender.acceptAnswer(answer.encoded);

  await assert.rejects(receiver.waitForCompletion(), /Rejected by receiver/);
  await assert.rejects(sender.waitForCompletion(), /Rejected by receiver/);
  assert.equal(receiver.state, "cancelled");
  assert.equal(sender.state, "cancelled");

  sender.close();
  receiver.close();
});
