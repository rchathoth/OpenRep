import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';
import { sampleReply } from '../lib/opponent.ts';
import { readReplyPosition, readTrainingPosition } from '../lib/session.ts';
import { TrainingAnalysis, TrainingAnalysisCache } from '../lib/training-analysis.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));
const unexpected = () => assert.fail('This position should not search');
const cp = move => ({ move, score: { type: 'cp', value: 0 } });

test('premove analysis shares the expected move across hint and validation and caches reply choices for resampling', async () => {
  const game = new Chess();
  const position = readTrainingPosition(game, 0);
  const best = Promise.withResolvers();
  const candidates = Promise.withResolvers();
  const searches = [];
  const engine = {
    findBestMove({ fen }) { searches.push([fen, 1]); return best.promise; },
    findCandidateMoves({ fen, multiPV }) { searches.push([fen, multiPV]); return candidates.promise; },
  };
  const cache = new TrainingAnalysisCache();
  const session = new TrainingAnalysis(engine, cache, new AbortController().signal);
  const prepared = session.prepareTurn(position, move => readReplyPosition(game, position, move));
  const hint = session.expected(position);
  const validation = session.expected(position);
  assert.deepEqual(searches, [[position.fen, 1]]);
  best.resolve('e2e4');
  await tick();
  assert.equal(await hint, 'e2e4');
  assert.equal(await validation, 'e2e4');
  assert.equal(session.peekExpected(position), 'e2e4');
  assert.equal(game.fen(), position.fen);
  assert.deepEqual(game.history(), []);
  const reply = readReplyPosition(game, position, 'e2e4');
  assert.deepEqual(searches, [[position.fen, 1], [reply.fen, 5]]);
  const activeReply = session.reply(reply);
  candidates.resolve({ move: 'e7e5', lines: [cp('e7e5'), cp('c7c5')] });
  await prepared;
  assert.equal(sampleReply(await activeReply, () => 0), 'e7e5');
  const newSession = new TrainingAnalysis({ findBestMove: unexpected, findCandidateMoves: unexpected }, cache, new AbortController().signal);
  assert.equal(await newSession.expected(position), 'e2e4');
  assert.equal(sampleReply(await newSession.reply(reply), () => 0.99), 'c7c5');
  assert.equal(searches.length, 2);
});

test('an aborted result cannot reach the cache and invalid output can be retried', async () => {
  const position = readTrainingPosition(new Chess(), 0);
  const cache = new TrainingAnalysisCache();
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  const first = new TrainingAnalysis({ findBestMove: () => pending.promise }, cache, controller.signal);
  const answer = first.expected(position);
  controller.abort();
  pending.resolve('e2e4');
  await assert.rejects(answer, { name: 'AbortError' });

  let move = 'e2e5';
  const retry = new TrainingAnalysis({ async findBestMove() { return move; } }, cache, new AbortController().signal);
  assert.equal(retry.peekExpected(position), undefined);
  await assert.rejects(retry.expected(position), /illegal/);
  move = 'd2d4';
  assert.equal(await retry.expected(position), 'd2d4');
});

test('the sole legal player move and opponent reply both bypass Stockfish', async () => {
  const game = new Chess('k7/8/2K5/8/8/8/R7/8 b - - 0 1');
  const position = readTrainingPosition(game, 0);
  const session = new TrainingAnalysis({ findBestMove: unexpected, findCandidateMoves: unexpected }, new TrainingAnalysisCache(), new AbortController().signal);
  assert.equal(session.peekExpected(position), 'a8b8');
  assert.equal(await session.expected(position), 'a8b8');
  assert.equal(sampleReply(await session.reply(position), unexpected), 'a8b8');
});

test('speculation respects repetition and the ply cap without changing committed history', async () => {
  const game = new Chess();
  for (const move of ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1']) game.move(move);
  const position = readTrainingPosition(game, 7);
  const history = game.history();
  const engine = { async findBestMove() { return 'f6g8'; }, findCandidateMoves: unexpected };
  const session = new TrainingAnalysis(engine, new TrainingAnalysisCache(), new AbortController().signal);
  const prepare = async (position, reason) => session.prepareTurn(position, move => {
    const reply = readReplyPosition(game, position, move);
    assert.equal(reply.completionReason, reason);
    return reply;
  });
  await prepare(position, 'draw');
  assert.equal(game.isThreefoldRepetition(), false);
  assert.equal(game.fen(), position.fen);
  assert.deepEqual(game.history(), history);

  const fresh = new Chess();
  const atLimit = readTrainingPosition(fresh, 9);
  const final = new TrainingAnalysis({ async findBestMove() { return 'e2e4'; }, findCandidateMoves: unexpected }, new TrainingAnalysisCache(), new AbortController().signal);
  await final.prepareTurn(atLimit, move => {
    const reply = readReplyPosition(fresh, atLimit, move);
    assert.equal(reply.completionReason, 'depth-limit');
    return reply;
  });
  assert.deepEqual(fresh.history(), []);
});
