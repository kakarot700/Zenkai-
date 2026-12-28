import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPreviouslyOnRecap,
  buildWhoIsThatCastSheet,
  type SpoilerSafeSeriesData,
} from "../../src/lib/spoilerSafeRecap";

const seriesFixture: SpoilerSafeSeriesData = {
  seriesId: "eclipse-chronicles",
  seriesTitle: "Eclipse Chronicles",
  episodes: [
    {
      episode: 1,
      title: "The Iron Gate",
      summary: "Ren joins the Vanguard Guild and meets Captain Kael.",
      arcName: "Capital Arc",
      canonType: "canon",
      keyEvents: [
        { episode: 1, text: "Ren passes the guild trial.", importance: "major" },
        { episode: 1, text: "Kael recruits Ren into Squad Zero.", importance: "major" },
      ],
    },
    {
      episode: 2,
      title: "Shadows in the Market",
      summary: "Squad Zero investigates missing supply wagons.",
      arcName: "Capital Arc",
      canonType: "canon",
      keyEvents: [
        { episode: 2, text: "Mina decodes the smuggler cipher.", importance: "major" },
        // Deliberately misplaced future event inside ep 2 metadata to verify strict filtering
        { episode: 9, text: "LEAK_KAEL_BETRAYAL_FUTURE", importance: "major" },
      ],
    },
    {
      episode: 3,
      title: "Festival Day Off",
      summary: "A lighthearted filler episode at the autumn festival.",
      arcName: "Capital Arc",
      canonType: "filler",
      keyEvents: [{ episode: 3, text: "Ren wins a dumpling contest.", importance: "minor" }],
    },
    {
      episode: 4,
      title: "Ambush at the Bridge",
      summary: "Kael is wounded defending the northern bridge.",
      arcName: "Capital Arc",
      canonType: "canon",
      keyEvents: [
        { episode: 4, text: "Kael suffers a severe shoulder wound.", importance: "major" },
      ],
    },
    {
      episode: 9,
      title: "The Traitor's Crown",
      summary: "Kael betrays the Vanguard Guild and joins the Obsidian Order.",
      arcName: "Rebellion Arc",
      canonType: "canon",
      keyEvents: [
        { episode: 9, text: "Kael defects to the Obsidian Order.", importance: "major" },
        { episode: 9, text: "Mina falls in battle at the citadel.", importance: "major" },
      ],
    },
    {
      episode: 12,
      title: "Lord Vex Awakens",
      summary: "The hidden mastermind Lord Vex reveals himself.",
      arcName: "Rebellion Arc",
      canonType: "canon",
      keyEvents: [
        { episode: 12, text: "Lord Vex unveils the Eclipse Engine.", importance: "major" },
      ],
    },
  ],
  characters: [
    {
      id: "ren",
      name: "Ren",
      firstSeenEpisode: 1,
      appearedInEpisodes: [1, 2, 3, 4, 9, 12],
      baseDescription: "Rookie swordsman of the Vanguard Guild.",
      milestones: [
        { episode: 1, status: "alive", faction: "Vanguard Guild", role: "Recruit" },
        { episode: 9, role: "Squad Leader", note: "Assumes command after the citadel crisis." },
      ],
      relationships: [
        { targetCharacterId: "kael", label: "Mentor", revealedEpisode: 1 },
        { targetCharacterId: "vex", label: "Sworn Nemesis", revealedEpisode: 12 },
      ],
    },
    {
      id: "kael",
      name: "Captain Kael",
      firstSeenEpisode: 1,
      appearedInEpisodes: [1, 2, 4, 9],
      baseDescription: "Veteran commander of Squad Zero.",
      milestones: [
        { episode: 1, status: "alive", faction: "Vanguard Guild", role: "Captain" },
        { episode: 4, status: "injured", note: "Wounded defending the northern bridge." },
        {
          episode: 9,
          status: "alive",
          faction: "Obsidian Order",
          role: "Commander",
          alias: "The Traitorous Blade",
          note: "Betrayed the Vanguard Guild.",
        },
      ],
      relationships: [
        { targetCharacterId: "ren", label: "Protege", revealedEpisode: 1 },
        // Relationship revealed early pointing to a character who doesn't debut until ep 12
        { targetCharacterId: "vex", label: "Secret Envoy", revealedEpisode: 4 },
      ],
    },
    {
      id: "mina",
      name: "Mina",
      firstSeenEpisode: 2,
      appearedInEpisodes: [2, 4, 9],
      baseDescription: "Tactical analyst and cipher specialist.",
      milestones: [
        { episode: 2, status: "alive", faction: "Vanguard Guild", role: "Analyst" },
        { episode: 9, status: "deceased", note: "Fell in battle at the citadel." },
      ],
    },
    {
      id: "vex",
      name: "Lord Vex",
      firstSeenEpisode: 12,
      appearedInEpisodes: [12],
      baseDescription: "Mastermind behind the Eclipse Engine.",
      milestones: [
        { episode: 12, status: "alive", faction: "Obsidian Order", role: "Overlord" },
      ],
    },
  ],
};

test("buildPreviouslyOnRecap strictly enforces episode < currentEpisode and prioritizes canon beats", () => {
  // Episode 1 has no prior episodes
  const ep1 = buildPreviouslyOnRecap(seriesFixture, 1);
  assert.equal(ep1.entries.length, 0);
  assert.equal(ep1.maxEpisodeReferenced, 0);

  // Episode 5 recap with lookback 3 and preferCanon=true skips filler Ep 3
  const ep5 = buildPreviouslyOnRecap(seriesFixture, 5, {
    lookbackEpisodes: 3,
    preferCanon: true,
  });
  assert.deepEqual(
    ep5.entries.map((e) => e.episode),
    [1, 2, 4]
  );
  assert.equal(ep5.maxEpisodeReferenced, 4);

  // Verify zero future leakage: misplaced ep 9 event, ep 9 title, and ep 12 title must not appear
  const serialized = JSON.stringify(ep5);
  assert.ok(!serialized.includes("LEAK_KAEL_BETRAYAL_FUTURE"));
  assert.ok(!serialized.includes("The Traitor's Crown"));
  assert.ok(!serialized.includes("Obsidian Order"));
  assert.ok(!serialized.includes("Lord Vex"));
});

test("buildWhoIsThatCastSheet enforces strict episode <= currentEpisode across debuts, status, factions, aliases, and relationships", () => {
  // At Ep 1: only Ren and Kael exist; Mina (Ep 2) and Lord Vex (Ep 12) must not appear
  const castEp1 = buildWhoIsThatCastSheet(seriesFixture, 1);
  assert.deepEqual(
    castEp1.characters.map((c) => c.id).sort(),
    ["kael", "ren"]
  );
  assert.equal(castEp1.maxEpisodeReferenced, 1);

  // At Ep 4: Kael is injured, still in Vanguard Guild, NOT Obsidian Order, no "Traitorous Blade" alias,
  // Mina is alive, and Lord Vex is completely absent (even from Kael's relationships!).
  const castEp4 = buildWhoIsThatCastSheet(seriesFixture, 4);
  const kaelEp4 = castEp4.characters.find((c) => c.id === "kael");
  const minaEp4 = castEp4.characters.find((c) => c.id === "mina");
  assert.ok(kaelEp4);
  assert.ok(minaEp4);

  assert.equal(kaelEp4.status, "injured");
  assert.equal(kaelEp4.faction, "Vanguard Guild");
  assert.deepEqual(kaelEp4.aliases, []);
  assert.equal(
    kaelEp4.relationships.some((r) => r.targetCharacterId === "vex"),
    false,
    "must not leak undebuted target character via relationship"
  );
  assert.equal(minaEp4.status, "alive");

  const serializedEp4 = JSON.stringify(castEp4);
  assert.ok(!serializedEp4.includes("Obsidian Order"));
  assert.ok(!serializedEp4.includes("Traitorous Blade"));
  assert.ok(!serializedEp4.includes("deceased"));
  assert.ok(!serializedEp4.includes("Lord Vex"));

  // At Ep 9: Kael's betrayal and Mina's death ARE now revealed, while Lord Vex (Ep 12) is still hidden
  const castEp9 = buildWhoIsThatCastSheet(seriesFixture, 9);
  const kaelEp9 = castEp9.characters.find((c) => c.id === "kael");
  const minaEp9 = castEp9.characters.find((c) => c.id === "mina");
  assert.equal(kaelEp9?.faction, "Obsidian Order");
  assert.deepEqual(kaelEp9?.aliases, ["The Traitorous Blade"]);
  assert.equal(minaEp9?.status, "deceased");
  assert.equal(
    castEp9.characters.some((c) => c.id === "vex"),
    false
  );

  // At Ep 12: Lord Vex debuts and Ren's relationship to Vex is now visible
  const castEp12 = buildWhoIsThatCastSheet(seriesFixture, 12);
  const vexEp12 = castEp12.characters.find((c) => c.id === "vex");
  const renEp12 = castEp12.characters.find((c) => c.id === "ren");
  assert.ok(vexEp12);
  assert.equal(vexEp12.inCurrentEpisode, true);
  assert.equal(
    renEp12?.relationships.some((r) => r.targetCharacterId === "vex"),
    true
  );

  // Relevance sorting at Ep 12: characters in current episode (Ren, Vex) rank ahead of non-present characters
  const firstTwoIds = castEp12.characters.slice(0, 2).map((c) => c.id).sort();
  assert.deepEqual(firstTwoIds, ["ren", "vex"]);
});

test("strict spoiler invariant holds for every episode cap 0..12", () => {
  for (let currentEp = 0; currentEp <= 12; currentEp += 1) {
    const recap = buildPreviouslyOnRecap(seriesFixture, currentEp);
    assert.ok(
      recap.maxEpisodeReferenced <= currentEp,
      `recap maxEpisodeReferenced (${recap.maxEpisodeReferenced}) <= ${currentEp}`
    );
    for (const entry of recap.entries) {
      assert.ok(entry.episode < currentEp, `recap entry ep ${entry.episode} < ${currentEp}`);
      for (const ev of entry.keyEvents) {
        assert.ok(ev.episode <= currentEp, `recap event ep ${ev.episode} <= ${currentEp}`);
      }
    }

    const cast = buildWhoIsThatCastSheet(seriesFixture, currentEp);
    assert.ok(
      cast.maxEpisodeReferenced <= currentEp,
      `cast maxEpisodeReferenced (${cast.maxEpisodeReferenced}) <= ${currentEp}`
    );
    for (const ch of cast.characters) {
      assert.ok(ch.firstSeenEpisode <= currentEp);
      assert.ok(ch.lastSeenEpisode <= currentEp);
      for (const rel of ch.relationships) {
        assert.ok(rel.revealedEpisode <= currentEp);
      }
    }
  }
});
