import { Chess, type Move } from "chess.js";
import type { CandidateEngine, EngineAnalysis, EngineScore } from "./engine/types.ts";
import { findLegalMove } from "./training.ts";
import { getCompletionReason } from "./session.ts";

export type OpponentMoveSource = "stockfish";
export type OpponentDependencies = { random?: () => number };

function assertCurrent(game: Chess, fen: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (game.fen() !== fen) throw new Error("The position changed while choosing an opponent reply.");
}

function usableScore(score?: EngineScore): score is EngineScore {
  return !!score && (score.type === "cp" || score.type === "mate") && Number.isSafeInteger(score.value) &&
    (score.type !== "mate" || score.value !== 0);
}

function qualifies(score: EngineScore, best: EngineScore) {
  if (best.type === "cp") return score.type === "cp" && score.value >= best.value - 100;
  if (best.value > 0) return score.type === "mate" && score.value > 0;
  // In a lost position, do not choose a line that allows a faster forced mate.
  return score.type === "mate" && score.value <= best.value;
}

type ReplyChoices = { best: string; alternatives: string[] };

export function prepareReplyChoices(legalMoves: readonly Move[], analysis: EngineAnalysis): ReplyChoices {
  const best = findLegalMove(legalMoves, analysis.move)?.lan;
  if (!best) throw new Error("Stockfish returned an invalid or illegal move. Please retry.");
  const lines = analysis.lines.map(line => ({ ...line, move: findLegalMove(legalMoves, line.move)?.lan }));
  // Rank 1 belongs to the completed depth; bestmove may come from a newer,
  // incomplete iteration and is retained only as the safe fallback.
  const bestScore = lines[0]?.move ? lines[0].score : undefined;
  // Without exact scores for the legal lines, comparisons are not reliable.
  if (!usableScore(bestScore) || lines.some(line => line.move && !usableScore(line.score))) return { best, alternatives: [] };
  const alternatives = [...new Set(lines.filter(line => line.move && usableScore(line.score) && qualifies(line.score, bestScore)).map(line => line.move!))];
  return { best, alternatives };
}

export function sampleReply({ best, alternatives }: ReplyChoices, random: () => number = Math.random): string {
  if (alternatives.length <= 1) return best;
  const value = random();
  return Number.isFinite(value) && value >= 0 && value < 1 ? alternatives[Math.floor(value * alternatives.length)] : best;
}

export function selectOpponentMove(fen: string, analysis: EngineAnalysis, random?: () => number): string {
  return sampleReply(prepareReplyChoices(new Chess(fen).moves({ verbose: true }), analysis), random);
}

export async function getOpponentMove(
  game: Chess,
  signal: AbortSignal,
  engine: CandidateEngine,
  dependencies: OpponentDependencies = {},
): Promise<{ move: string; source: OpponentMoveSource }> {
  signal.throwIfAborted();
  const fen = game.fen();
  const legalMoves = game.moves({ verbose: true });
  if (getCompletionReason(game, undefined, legalMoves.length)) throw new Error("This training session is complete.");
  const choices = await getReplyChoices(fen, legalMoves, signal, engine);
  assertCurrent(game, fen, signal);
  const move = sampleReply(choices, dependencies.random);
  assertCurrent(game, fen, signal);
  return { move, source: "stockfish" };
}


export async function getReplyChoices(fen: string, legalMoves: readonly Move[], signal: AbortSignal, engine: CandidateEngine): Promise<ReplyChoices> {
  signal.throwIfAborted();
  if (legalMoves.length === 1) return { best: legalMoves[0].lan, alternatives: [] };
  const analysis = await engine.findCandidateMoves({ fen, signal, multiPV: Math.min(5, legalMoves.length) });
  signal.throwIfAborted();
  return prepareReplyChoices(legalMoves, analysis);
}
