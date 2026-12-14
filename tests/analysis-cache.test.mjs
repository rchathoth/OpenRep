import { test } from "node:test";
import assert from "node:assert/strict";
import { Chess } from "chess.js";
import { analysisPolicy } from "../lib/analysis-policy.ts";
import { defaultSettings } from "../lib/engine/settings.ts";
import { TrainingAnalysis, TrainingAnalysisCache } from "../lib/training-analysis.ts";
import { readTrainingPosition, MAX_TRAINING_PLIES } from "../lib/session.ts";
import { sampleReply } from "../lib/opponent.ts";
import book from "../lib/openings.json" with { type: "json" };

const start = readTrainingPosition(new Chess(), 0);
const unexpected = () => assert.fail("Unexpected live search");
const offline = { findBestMove: unexpected, findCandidateMoves: unexpected };
function session(engine, store, openings, controller = new AbortController()) {
  return new TrainingAnalysis(engine, new TrainingAnalysisCache(openings, store), controller.signal);
}

test("the shipped book covers the entire playable tree for White and Black", async () => {
  assert.equal(book.policy, analysisPolicy());
  const training = session(offline, undefined, book);
  const visited = new Set();
  async function check(position, player) {
    if (position.completionReason) return;
    const key = player + position.fen;
    if (visited.has(key)) return;
    visited.add(key);
    let moves;
    if (player) {
      const move = await training.expected(position);
      assert.equal(training.peekExpected(position), move);
      moves = [move];
    } else {
      const choices = await training.reply(position);
      moves = choices.alternatives.length > 1 ? choices.alternatives : [choices.best];
      if (position.plies < 2) assert.ok(moves.length > 1, "Both sides should face varied first replies");
    }
    for (const move of moves) {
      const after = position.legalMoves.find(m => m.lan === move).after;
      if (position.plies + 1 < MAX_TRAINING_PLIES) {
        await check(readTrainingPosition(new Chess(after), position.plies + 1), !player);
      }
    }
  }
  await check(start, true);
  await check(start, false);
  assert.ok(visited.size > 10);
});

test("book policy, role, legality and full position state are checked before reuse", async () => {
  const engine = { findBestMove: async () => "d2d4" };
  assert.notEqual(analysisPolicy(defaultSettings(true)), analysisPolicy());
  const wrongVersion = { ...book, policy: "obsolete" };
  assert.equal(await session(engine, undefined, wrongVersion).expected(start), "d2d4");
  const invalid = { ...book, expected: { [start.fen]: "e2e5" } };
  assert.equal(await session(engine, undefined, invalid).expected(start), "d2d4");
  const changed = readTrainingPosition(new Chess(start.fen.replace("KQkq", "Qkq")), 0);
  assert.equal(await session(engine, undefined, book).expected(changed), "d2d4");
  const normal = session(offline, undefined, book);
  const finished = { ...start, completionReason: "draw" };
  assert.equal(normal.peekExpected(finished), undefined);
  await assert.rejects(normal.reply(finished), /complete/);
});

test("a fresh tab recovers distinct player and reply values, sharing pending reads and resampling replies", async () => {
  const entries = new Map();
  let reads = 0;
  const store = {
    async read(key) { reads++; return entries.get(key); },
    async write(key, value) { entries.set(key, value); },
  };
  const first = session({
    async findBestMove() { return "g1f3"; },
    async findCandidateMoves() {
      return { move: "e2e4", lines: ["e2e4", "d2d4"].map(move => ({ move, score: { type: "cp", value: 0 } })) };
    },
  }, store);
  await first.expected(start);
  await first.reply(start);
  assert.equal(entries.size, 2);
  const fresh = session(offline, store);
  const [hint, attempt, choices] = await Promise.all([fresh.expected(start), fresh.expected(start), fresh.reply(start)]);
  assert.equal(reads, 4);
  assert.equal(hint, "g1f3");
  assert.equal(attempt, hint);
  assert.equal(fresh.peekExpected(start), hint);
  assert.equal(sampleReply(choices, () => 0), "e2e4");
  assert.equal(sampleReply(choices, () => 0.99), "d2d4");
});

test("corrupt records and denied storage fall back to validated engine results", async () => {
  for (const value of [null, "e2e5", ["e2e4", "h2h6"], ["e2e4", "d2d4", "d2d4"], {}, undefined]) {
    const training = session({
      async findBestMove() { return "g1f3"; },
      async findCandidateMoves() { return { move: "d2d4", lines: [] }; },
    }, {
      async read() { if (value === undefined) throw new Error("denied"); return value; },
      async write() { throw new Error("full"); },
    });
    assert.equal(await training.expected(start), "g1f3");
    assert.equal(sampleReply(await training.reply(start)), "d2d4");
  }
});

test("leaving during a disk read or live search cannot populate a cache", async () => {
  for (const waitingOnDisk of [true, false]) {
    const pending = Promise.withResolvers();
    const controller = new AbortController();
    let writes = 0;
    const training = session(waitingOnDisk ? offline : { findBestMove: () => pending.promise }, {
      async read() { if (waitingOnDisk) return pending.promise; },
      async write() { writes++; },
    }, undefined, controller);
    const move = training.expected(start);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    pending.resolve("e2e4");
    await assert.rejects(move, { name: "AbortError" });
    assert.equal(writes, 0);
    assert.equal(training.peekExpected(start), undefined);
  }
});
