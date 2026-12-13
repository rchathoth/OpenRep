import type { Chess, Move } from "chess.js";
import { applyUci } from "./training.ts";

export const MAX_TRAINING_FULL_MOVES = 5;
export const MAX_TRAINING_PLIES = MAX_TRAINING_FULL_MOVES * 2;
export type CompletionReason = null | "checkmate" | "draw" | "depth-limit";

export function getCompletionReason(
  game: Chess,
  plies = game.history().length,
  legalMoveCount = game.moves({ verbose: true }).length,
): CompletionReason {
  // Reuse the legal moves already generated for this position when checking mate and stalemate.
  if (!legalMoveCount) return game.isCheck() ? "checkmate" : "draw";
  if (game.isDrawByFiftyMoves() || game.isInsufficientMaterial() || game.isThreefoldRepetition()) return "draw";
  return plies >= MAX_TRAINING_PLIES ? "depth-limit" : null;
}

export type TrainingPosition = {
  fen: string;
  sideToMove: "w" | "b";
  plies: number;
  legalMoves: readonly Move[];
  completionReason: CompletionReason;
};

export function readTrainingPosition(game: Chess, plies: number): TrainingPosition {
  const legalMoves = game.moves({ verbose: true });
  return {
    fen: game.fen(),
    sideToMove: game.turn(),
    plies,
    legalMoves,
    completionReason: getCompletionReason(game, plies, legalMoves.length),
  };
}

export function readReplyPosition(game: Chess, position: TrainingPosition, expected: string) {
  // Reuse the game's repetition history. Restore it before starting any async work.
  applyUci(game, expected);
  try { return readTrainingPosition(game, position.plies + 1); }
  finally { game.undo(); }
}
