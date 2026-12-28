import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { VttCue } from "../../src/lib/subtitles";
import {
  alignDualSubtitles,
  buildAnkiConnectAddNotePayload,
  buildAnkiConnectPayload,
  buildAnkiDroidIntentUrl,
  buildAnkiDroidPayload,
  checkAnkiConnectVersion,
  computeSmartSpeedState,
  createDictionaryCache,
  createSmartSpeedController,
  exportCardsToApkgJson,
  exportCardsToCsv,
  exportCardToAnkiConnect,
  fetchAnkiConnectDecks,
  fetchAnkiConnectModels,
  findActiveAlignedCuesAt,
  findAlignedCueAt,
  lookupJapaneseTerm,
  tokenizeJapanese,
  type MinedCard,
} from "../../src/lib/immersionStudio";
import ImmersionStudioDrawer from "../../src/components/ImmersionStudioDrawer";

// ── 1. Dual-Subtitle Alignment & O(log n) Lookup ─────────────

test("alignDualSubtitles handles exact overlap, partial overlap, multi-overlap, nearest fallback, and missing cues", () => {
  const primary: VttCue[] = [
    { start: 1.0, end: 3.0, text: "大丈夫？" }, // exact overlap
    { start: 5.0, end: 8.0, text: "仲間を守る！" }, // multiple overlapping secondary cues
    { start: 12.0, end: 14.0, text: "約束だよ" }, // nearest-cue fallback (0.8s gap)
    { start: 30.0, end: 32.0, text: "静かな夜だ" }, // no nearby secondary cue
  ];

  const secondary: VttCue[] = [
    { start: 1.0, end: 3.0, text: "Are you okay?" },
    { start: 4.5, end: 5.5, text: "Short overlap" }, // 0.5s overlap with cue 2
    { start: 5.4, end: 8.2, text: "I will protect my friends!" }, // 2.6s overlap with cue 2
    { start: 14.8, end: 16.5, text: "It's a promise." }, // 0.8s after cue 3
  ];

  const aligned = alignDualSubtitles(primary, secondary, {
    overlapToleranceSec: 0.2,
    nearestFallbackMaxGapSec: 1.5,
  });

  assert.equal(aligned.length, 4);

  // Cue 0: exact overlap
  assert.equal(aligned[0].matchType, "overlap");
  assert.equal(aligned[0].secondary?.text, "Are you okay?");
  assert.equal(aligned[0].overlapSeconds, 2);

  // Cue 1: multiple overlapping cues -> prefers max overlap
  assert.equal(aligned[1].matchType, "overlap");
  assert.equal(aligned[1].secondary?.text, "I will protect my friends!");
  assert.equal(aligned[1].secondaryMatches.length, 2);
  assert.equal(aligned[1].secondaryMatches[0].text, "I will protect my friends!");
  assert.equal(aligned[1].secondaryMatches[1].text, "Short overlap");

  // Cue 2: nearest-cue fallback
  assert.equal(aligned[2].matchType, "nearest");
  assert.equal(aligned[2].secondary?.text, "It's a promise.");
  assert.equal(aligned[2].overlapSeconds, 0);

  // Cue 3: missing secondary cue
  assert.equal(aligned[3].matchType, "none");
  assert.equal(aligned[3].secondary, null);
  assert.equal(aligned[3].secondaryMatches.length, 0);
});

test("findAlignedCueAt and findActiveAlignedCuesAt perform O(log n) lookup accurately", () => {
  const primary: VttCue[] = [];
  const secondary: VttCue[] = [];
  for (let i = 0; i < 200; i += 1) {
    const start = i * 5;
    primary.push({ start, end: start + 2.5, text: `日本語 ${i}` });
    secondary.push({ start: start + 0.1, end: start + 2.6, text: `English ${i}` });
  }
  // Add an overlapping cue at index 100
  primary.push({ start: 500.5, end: 502.0, text: "重なる字幕" });

  const aligned = alignDualSubtitles(primary, secondary);

  assert.equal(findAlignedCueAt(aligned, -1), null);
  assert.equal(findAlignedCueAt(aligned, 3.5), null); // gap between cue 0 (0..2.5) and cue 1 (5..7.5)

  const hit = findAlignedCueAt(aligned, 501.0);
  assert.ok(hit);
  assert.equal(hit.primary.text, "日本語 100");
  assert.equal(hit.secondary?.text, "English 100");

  const multi = findActiveAlignedCuesAt(aligned, 501.0);
  assert.equal(multi.length, 2);
  assert.equal(multi[1].primary.text, "重なる字幕");
});

// ── 2. Japanese Tokenizer & Offline + Jisho Dictionary Lookup ──

test("tokenizeJapanese segments kanji compounds, particles, katakana, latin, and punctuation cleanly", () => {
  const tokens = tokenizeJapanese("仲間を守る！ヒーロー2026。");
  const surfaces = tokens.map((t) => t.surface);

  assert.deepEqual(surfaces, ["仲間", "を", "守る", "！", "ヒーロー", "2026", "。"]);

  assert.equal(tokens[0].kind, "kanji");
  assert.equal(tokens[0].mineable, true);
  assert.equal(tokens[0].reading, "なかま");

  assert.equal(tokens[1].kind, "particle");
  assert.equal(tokens[1].mineable, false);

  assert.equal(tokens[2].kind, "kanji");
  assert.equal(tokens[2].mineable, true);
  assert.equal(tokens[2].reading, "まもる");

  assert.equal(tokens[3].kind, "punctuation");
  assert.equal(tokens[3].mineable, false);

  assert.equal(tokens[4].kind, "katakana");
  assert.equal(tokens[4].mineable, true);

  assert.equal(tokens[5].kind, "latin");
  assert.equal(tokens[5].mineable, true);

  assert.deepEqual(tokenizeJapanese(""), []);
});

test("lookupJapaneseTerm resolves offline mini-dictionary entries including readings and deinflections", async () => {
  const cache = createDictionaryCache(32, 60_000);

  const exact = await lookupJapaneseTerm("約束", { cache });
  assert.ok(exact);
  assert.equal(exact.source, "offline");
  assert.equal(exact.reading, "やくそく");
  assert.ok(exact.meanings.includes("promise"));

  const byReading = await lookupJapaneseTerm("だいじょうぶ", { cache });
  assert.ok(byReading);
  assert.equal(byReading.word, "大丈夫");
  assert.equal(byReading.source, "offline");

  const deinflected = await lookupJapaneseTerm("守った", { cache });
  assert.ok(deinflected);
  assert.equal(deinflected.word, "守る");
  assert.equal(deinflected.source, "offline");
});

test("lookupJapaneseTerm uses Jisho API fallback with bounded LRU/TTL caching and handles failures safely", async () => {
  const cache = createDictionaryCache(2, 1000);
  let fetchCalls = 0;

  const mockFetch: typeof fetch = async (input) => {
    fetchCalls += 1;
    const url = String(input);
    if (url.includes(encodeURIComponent("桜"))) {
      return new Response(
        JSON.stringify({
          data: [
            {
              is_common: true,
              jlpt: ["jlpt-n4"],
              japanese: [{ word: "桜", reading: "さくら" }],
              senses: [
                {
                  english_definitions: ["cherry tree", "cherry blossom"],
                  parts_of_speech: ["Noun"],
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes(encodeURIComponent("雷"))) {
      return new Response(
        JSON.stringify({
          data: [
            {
              is_common: true,
              japanese: [{ word: "雷", reading: "かみなり" }],
              senses: [{ english_definitions: ["lightning", "thunder"], parts_of_speech: ["Noun"] }],
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("error", { status: 503 });
  };

  // Offline-only mode returns null without calling network
  const noNetwork = await lookupJapaneseTerm("桜", {
    cache,
    useJishoFallback: false,
    fetchImpl: mockFetch,
    now: 1000,
  });
  assert.equal(noNetwork, null);
  assert.equal(fetchCalls, 0);

  // Jisho fallback fetches and caches
  const first = await lookupJapaneseTerm("桜", {
    cache,
    useJishoFallback: true,
    fetchImpl: mockFetch,
    now: 1000,
  });
  assert.ok(first);
  assert.equal(first.source, "jisho");
  assert.equal(first.reading, "さくら");
  assert.equal(first.jlpt, "JLPT-N4");
  assert.equal(fetchCalls, 1);

  // Second call within TTL hits cache (no extra fetch)
  const cached = await lookupJapaneseTerm("桜", {
    cache,
    useJishoFallback: true,
    fetchImpl: mockFetch,
    now: 1500,
  });
  assert.equal(cached?.reading, "さくら");
  assert.equal(fetchCalls, 1);

  // After TTL expires, fetches again
  const refreshed = await lookupJapaneseTerm("桜", {
    cache,
    useJishoFallback: true,
    fetchImpl: mockFetch,
    now: 2500,
  });
  assert.equal(refreshed?.reading, "さくら");
  assert.equal(fetchCalls, 2);

  // Bounded LRU capacity (max 2): inserting 雷 and 世界 evicts oldest
  await lookupJapaneseTerm("雷", { cache, useJishoFallback: true, fetchImpl: mockFetch, now: 2600 });
  await lookupJapaneseTerm("世界", { cache, useJishoFallback: true, fetchImpl: mockFetch, now: 2700 });
  assert.equal(cache.size, 2);

  // HTTP 503 fails gracefully with null
  const errored = await lookupJapaneseTerm("未知語", {
    cache,
    useJishoFallback: true,
    fetchImpl: mockFetch,
    now: 2800,
  });
  assert.equal(errored, null);
});

// ── 3. 1-Click Anki Export (AnkiConnect, AnkiDroid, APKG JSON, CSV) ──

const sampleCard: MinedCard = {
  id: "card-1",
  expression: "覚悟",
  reading: "かくご",
  meaning: 'resolve; "readiness", determination',
  partOfSpeech: "noun",
  sentence: "俺はもう覚悟を決めたんだ！\n絶対に負けない。",
  secondaryTranslation: "I've already made up my mind! I won't lose.",
  animeTitle: "Attack on Titan",
  episodeNumber: 7,
  timestampSeconds: 742,
  screenshotDataUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/",
  tags: ["shonen", "ep 7"],
  createdAt: 1700000000000,
};

test("AnkiConnect JSON-RPC payloads & senders format addNote with screenshot and metadata correctly", async () => {
  const versionPayload = buildAnkiConnectPayload("version");
  assert.deepEqual(versionPayload, { action: "version", version: 6, params: {} });

  const addPayload = buildAnkiConnectAddNotePayload(sampleCard, {
    deckName: "Japanese::Anime",
    modelName: "AnimeSentence",
  });

  assert.equal(addPayload.action, "addNote");
  assert.equal(addPayload.version, 6);
  assert.equal(addPayload.params.note.deckName, "Japanese::Anime");
  assert.equal(addPayload.params.note.modelName, "AnimeSentence");
  assert.equal(addPayload.params.note.fields.Expression, "覚悟");
  assert.equal(addPayload.params.note.fields.Reading, "かくご");
  assert.equal(addPayload.params.note.fields.Source, "Attack on Titan — Ep 7");
  assert.equal(addPayload.params.note.fields.Timestamp, "12:22");
  assert.ok(addPayload.params.note.tags.includes("zenkai"));
  assert.ok(addPayload.params.note.tags.includes("ep_7"));

  // Screenshot data URL stripped to pure base64 + deterministic filename
  assert.ok(addPayload.params.note.picture);
  assert.equal(addPayload.params.note.picture.length, 1);
  assert.equal(addPayload.params.note.picture[0].data, "/9j/4AAQSkZJRgABAQAAAQABAAD/");
  assert.equal(addPayload.params.note.picture[0].filename, "zenkai_card-1_ep7_742s.jpg");
  assert.deepEqual(addPayload.params.note.picture[0].fields, ["Picture"]);

  // Test senders with mock fetch
  const seenActions: string[] = [];
  const mockFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
    seenActions.push(body.action);
    if (body.action === "version") {
      return new Response(JSON.stringify({ result: 6, error: null }), { status: 200 });
    }
    if (body.action === "deckNames") {
      return new Response(JSON.stringify({ result: ["Default", "Japanese::Anime"], error: null }), {
        status: 200,
      });
    }
    if (body.action === "modelNames") {
      return new Response(JSON.stringify({ result: ["Basic", "AnimeSentence"], error: null }), {
        status: 200,
      });
    }
    if (body.action === "addNote") {
      return new Response(JSON.stringify({ result: 1496198395707, error: null }), { status: 200 });
    }
    return new Response(JSON.stringify({ result: null, error: "unknown" }), { status: 200 });
  };

  assert.equal((await checkAnkiConnectVersion({ fetchImpl: mockFetch })).result, 6);
  assert.deepEqual((await fetchAnkiConnectDecks({ fetchImpl: mockFetch })).result, [
    "Default",
    "Japanese::Anime",
  ]);
  assert.deepEqual((await fetchAnkiConnectModels({ fetchImpl: mockFetch })).result, [
    "Basic",
    "AnimeSentence",
  ]);
  assert.equal((await exportCardToAnkiConnect(sampleCard, { fetchImpl: mockFetch })).result, 1496198395707);
  assert.deepEqual(seenActions, ["version", "deckNames", "modelNames", "addNote"]);
});

test("AnkiDroid payload, APKG-ready JSON, and RFC-4180 CSV handle escaping and media cleanly", () => {
  const droid = buildAnkiDroidPayload(sampleCard, { deckName: "My Deck" });
  assert.equal(droid.scheme, "anki");
  assert.equal(droid.deck, "My Deck");
  assert.ok(droid.intentUrl.startsWith("anki://x-callback-url/addnote?"));
  assert.ok(droid.intentUrl.includes(`fldExpression=${encodeURIComponent("覚悟")}`));
  assert.equal(buildAnkiDroidIntentUrl(sampleCard, { deckName: "My Deck" }), droid.intentUrl);

  // APKG JSON
  const apkgRaw = exportCardsToApkgJson([sampleCard], {
    deckName: "Offline Deck",
    exportedAt: "2026-01-01T00:00:00.000Z",
  });
  const apkg = JSON.parse(apkgRaw) as {
    schemaVersion: number;
    deckName: string;
    notes: Array<{ fields: Record<string, string> }>;
    media: Array<{ filename: string; mimeType: string; base64: string }>;
  };
  assert.equal(apkg.schemaVersion, 1);
  assert.equal(apkg.deckName, "Offline Deck");
  assert.equal(apkg.notes.length, 1);
  assert.equal(apkg.notes[0].fields.Picture, '<img src="zenkai_card-1_ep7_742s.jpg">');
  assert.equal(apkg.media.length, 1);
  assert.equal(apkg.media[0].mimeType, "image/jpeg");
  assert.equal(apkg.media[0].base64, "/9j/4AAQSkZJRgABAQAAAQABAAD/");

  // RFC-4180 CSV
  const csv = exportCardsToCsv([sampleCard]);
  assert.ok(csv.endsWith("\r\n"), "RFC-4180 uses CRLF line endings");
  assert.ok(csv.startsWith("Expression,Reading,Meaning,Sentence,Translation,Source,Timestamp,Picture,Tags\r\n"));
  // Double quotes inside Meaning are escaped as ""
  assert.ok(csv.includes('"resolve; ""readiness"", determination"'));
  // Embedded newline inside Sentence is safely quoted
  assert.ok(csv.includes('"俺はもう覚悟を決めたんだ！\n絶対に負けない。"'));
  // Picture img tag is properly quoted
  assert.ok(csv.includes('"<img src=""zenkai_card-1_ep7_742s.jpg"">"'));
});

// ── 4. Subtitle-Aware Smart Speed Controller ─────────────────

test("computeSmartSpeedState distinguishes silent gaps > 2.5s vs <= 2.5s, respects padding, and clamps speeds", () => {
  const cues: VttCue[] = [
    { start: 0.0, end: 2.0, text: "Line 1" },
    // Short gap: 2.0 -> 4.5 (exact 2.5s -> should NOT fast-forward)
    { start: 4.5, end: 6.0, text: "Line 2" },
    // Long gap: 6.0 -> 12.0 (6.0s > 2.5s -> SHOULD fast-forward outside padding)
    { start: 12.0, end: 14.0, text: "Line 3" },
  ];

  // During active dialogue
  const inDialogue = computeSmartSpeedState(cues, 1.0);
  assert.equal(inDialogue.mode, "dialogue");
  assert.equal(inDialogue.targetSpeed, 1.0);
  assert.equal(inDialogue.inDialogue, true);

  // Inside short gap (exact 2.5s <= minSilenceGapSec 2.5s)
  const shortGap = computeSmartSpeedState(cues, 3.25);
  assert.equal(shortGap.mode, "short-gap");
  assert.equal(shortGap.targetSpeed, 1.0);
  assert.equal(shortGap.gapDurationSec, 2.5);

  // Inside lead-out padding after Line 2 (6.0 + 0.2 = 6.2)
  const leadOut = computeSmartSpeedState(cues, 6.15);
  assert.equal(leadOut.mode, "dialogue");
  assert.equal(leadOut.targetSpeed, 1.0);

  // Middle of long silent gap (6.0 -> 12.0)
  const longGap = computeSmartSpeedState(cues, 8.5, { fastSpeed: 1.4 });
  assert.equal(longGap.mode, "fast-forward");
  assert.equal(longGap.targetSpeed, 1.4);
  assert.equal(longGap.gapDurationSec, 6.0);
  assert.equal(longGap.nextDialogueAt, 12.0);

  // Inside lead-in padding before Line 3 (12.0 - 0.25 = 11.75)
  const leadIn = computeSmartSpeedState(cues, 11.8, { fastSpeed: 1.4 });
  assert.equal(leadIn.mode, "dialogue");
  assert.equal(leadIn.targetSpeed, 1.0);

  // Speed clamping
  const clamped = computeSmartSpeedState(cues, 8.5, {
    baseSpeed: 1.0,
    fastSpeed: 5.0,
    maxSpeed: 1.5,
  });
  assert.equal(clamped.targetSpeed, 1.5);

  // Disabled mode
  const disabled = computeSmartSpeedState(cues, 8.5, { enabled: false, baseSpeed: 1.1 });
  assert.equal(disabled.mode, "disabled");
  assert.equal(disabled.targetSpeed, 1.1);

  // Stateful controller
  const controller = createSmartSpeedController({ fastSpeed: 1.35 });
  assert.equal(controller.evaluate(cues, 8.5).targetSpeed, 1.35);
  controller.updateConfig({ fastSpeed: 1.5 });
  assert.equal(controller.evaluate(cues, 8.5).targetSpeed, 1.5);
  assert.equal(controller.getLastState()?.targetSpeed, 1.5);
  controller.reset();
  assert.equal(controller.getLastState(), null);
});

// ── 5. ImmersionStudioDrawer Lazy Component Render Check ─────

test("ImmersionStudioDrawer renders live dual subtitles with tappable tokens cleanly", () => {
  const markup = renderToStaticMarkup(
    createElement(ImmersionStudioDrawer, {
      open: true,
      onClose: () => undefined,
      animeTitle: "Frieren",
      episodeNumber: 4,
      currentTimeSeconds: 1.5,
      primaryCues: [{ start: 1.0, end: 3.5, text: "仲間を守る！" }],
      secondaryCues: [{ start: 1.0, end: 3.5, text: "I will protect my friends!" }],
      initialMinedCards: [sampleCard],
    })
  );

  assert.ok(markup.includes("Immersion Studio"));
  assert.ok(markup.includes("Frieren · Ep 4"));
  assert.ok(markup.includes("仲間"));
  assert.ok(markup.includes("守る"));
  assert.ok(markup.includes("I will protect my friends!"));
  assert.ok(markup.includes("Deck (1)"));
  assert.ok(markup.includes("aria-pressed"));
});
