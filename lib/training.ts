import { Chess, type Move } from "chess.js";
import type { MoveEngine } from "./engine/types.ts";

export function toUci(move: Pick<Move, "from" | "to" | "promotion">) {
  return `${move.from}${move.to}${move.promotion ?? ""}`;
}

const UCI_PATTERN = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const CASTLING_UCI: Record<string, string> = { e1h1: "e1g1", e1a1: "e1c1", e8h8: "e8g8", e8a8: "e8c8" };

export function findLegalMove(moves: readonly Move[], uci: unknown, promotion?: string) {
  if (typeof uci !== "string" || !UCI_PATTERN.test(uci)) return undefined;
  return moves.find((move) => {
    const normalized = move.piece === "k" ? CASTLING_UCI[uci] ?? uci : uci;
    const candidate = promotion && move.promotion ? normalized + promotion : normalized;
    return move.lan === candidate;
  });
}

/** Normalize a UCI move and verify it on a copy of the captured position. */
export function normalizeLegalUci(fen: string, uci: unknown): string | null {
  try { return findLegalMove(new Chess(fen).moves({ verbose: true }), uci)?.lan ?? null; }
  catch { return null; }
}

export function applyUci(game: Chess, uci: string) {
  if (!UCI_PATTERN.test(uci)) throw new Error("Stockfish returned an invalid move. Please retry.");
  return game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
}

export async function getExpectedMove(game: Chess, signal: AbortSignal, engine: MoveEngine) {
  signal.throwIfAborted();
  if (game.isGameOver()) throw new Error("This position is game over; there is no engine move to play.");
  const fen = game.fen();
  const legalMoves = game.moves({ verbose: true });
  if (legalMoves.length === 1) return legalMoves[0].lan;
  const uci = await engine.findBestMove({ fen, signal });
  signal.throwIfAborted();
  if (game.fen() !== fen) throw new Error("The position changed during the engine search.");
  return validateExpectedMove(legalMoves, uci);
}

export function validateExpectedMove(legalMoves: readonly Move[], uci: unknown) {
  const move = findLegalMove(legalMoves, uci);
  if (!move) throw new Error("Stockfish returned an invalid or illegal move. Please retry.");
  return move.lan;
}
