import type { CandidateEngine, MoveEngine } from "./engine/types.ts";
import { getReplyChoices } from "./opponent.ts";
import type { TrainingPosition } from "./session.ts";
import { validateExpectedMove } from "./training.ts";

type ReplyChoices = Awaited<ReturnType<typeof getReplyChoices>>;
const CACHE_LIMIT = 128;

export class TrainingAnalysisCache {
  readonly expected = new Map<string, string>();
  readonly replies = new Map<string, ReplyChoices>();
}

export class TrainingAnalysis {
  private pendingExpected = new Map<string, Promise<string>>();
  private pendingReplies = new Map<string, Promise<ReplyChoices>>();

  private engine: MoveEngine & CandidateEngine;
  private cache: TrainingAnalysisCache;
  readonly signal: AbortSignal;

  constructor(engine: MoveEngine & CandidateEngine, cache: TrainingAnalysisCache, signal: AbortSignal) {
    this.engine = engine;
    this.cache = cache;
    this.signal = signal;
  }

  peekExpected(position: TrainingPosition) {
    if (position.completionReason) return undefined;
    if (position.legalMoves.length === 1) return position.legalMoves[0].lan;
    return this.cache.expected.get(position.fen);
  }

  async expected(position: TrainingPosition): Promise<string> {
    this.signal.throwIfAborted();
    if (position.completionReason) throw new Error("This training session is complete.");
    const ready = this.peekExpected(position);
    if (ready) return ready;
    const { fen, legalMoves } = position;
    return this.remember(fen, this.cache.expected, this.pendingExpected, async () => {
      const move = await this.engine.findBestMove({ fen, signal: this.signal });
      this.signal.throwIfAborted();
      return validateExpectedMove(legalMoves, move);
    });
  }

  async reply(position: TrainingPosition): Promise<ReplyChoices> {
    this.signal.throwIfAborted();
    if (position.completionReason) throw new Error("This training session is complete.");
    const { fen, legalMoves } = position;
    const ready = this.cache.replies.get(fen);
    if (ready) return ready;
    return this.remember(fen, this.cache.replies, this.pendingReplies, () =>
      getReplyChoices(fen, legalMoves, this.signal, this.engine));
  }

  async prepareTurn(
    position: TrainingPosition,
    getReplyPosition: (expected: string) => TrainingPosition | undefined,
  ) {
    const expected = await this.expected(position);
    this.signal.throwIfAborted();
    const reply = getReplyPosition(expected);
    if (reply && !reply.completionReason) await this.reply(reply);
  }

  private remember<T>(
    fen: string,
    cache: Map<string, T>,
    pending: Map<string, Promise<T>>,
    search: () => Promise<T>,
  ) {
    const existing = pending.get(fen);
    if (existing) return existing;
    const work = search().then((result) => {
      this.signal.throwIfAborted();
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
      cache.set(fen, result);
      return result;
    }).finally(() => pending.delete(fen));
    pending.set(fen, work);
    return work;
  }
}
