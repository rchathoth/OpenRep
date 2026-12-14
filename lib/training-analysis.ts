import { analysisPolicy } from "./analysis-policy.ts";
import type { AnalysisStore, StoredAnalysis } from "./analysis-store.ts";
import type { CandidateEngine, MoveEngine } from "./engine/types.ts";
import { getReplyChoices } from "./opponent.ts";
import type { TrainingPosition } from "./session.ts";
import { findLegalMove, validateExpectedMove } from "./training.ts";

type ReplyChoices = Awaited<ReturnType<typeof getReplyChoices>>;
type OpeningBook = {
  policy: string;
  expected: Record<string, string>;
  replies: Record<string, string[]>;
};
const CACHE_LIMIT = 128;

function decodeExpected(position: TrainingPosition, value: unknown) {
  return findLegalMove(position.legalMoves, value)?.lan;
}

// The first move is the engine fallback. The rest are the eligible alternatives,
// including rank one. Always resample at commit time, even on a cache hit.
function decodeReply(position: TrainingPosition, value: unknown): ReplyChoices | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 6) return;
  const [best, ...alternatives] = value;
  if (new Set(alternatives).size !== alternatives.length) return;
  for (const move of value) {
    if (typeof move !== "string" || findLegalMove(position.legalMoves, move)?.lan !== move) return;
  }
  return { best, alternatives };
}

export class TrainingAnalysisCache {
  readonly expected = new Map<string, string>();
  readonly replies = new Map<string, ReplyChoices>();
  readonly book?: OpeningBook;
  readonly store?: AnalysisStore;

  constructor(book?: OpeningBook, store?: AnalysisStore) {
    if (book?.policy === analysisPolicy()) this.book = book;
    this.store = store;
  }
}

export class TrainingAnalysis {
  private pendingExpected = new Map<string, Promise<string>>();
  private pendingReplies = new Map<string, Promise<ReplyChoices>>();

  private engine: MoveEngine & CandidateEngine;
  private cache: TrainingAnalysisCache;
  readonly signal: AbortSignal;
  private onSearch?: (fen: string) => void;

  constructor(engine: MoveEngine & CandidateEngine, cache: TrainingAnalysisCache, signal: AbortSignal, onSearch?: (fen: string) => void) {
    this.engine = engine;
    this.cache = cache;
    this.signal = signal;
    this.onSearch = onSearch;
  }

  peekExpected(position: TrainingPosition) {
    if (position.completionReason) return undefined;
    if (position.legalMoves.length === 1) return position.legalMoves[0].lan;
    return this.cache.expected.get(position.fen) ?? decodeExpected(position, this.cache.book?.expected[position.fen]);
  }

  async expected(position: TrainingPosition): Promise<string> {
    this.signal.throwIfAborted();
    if (position.completionReason) throw new Error("This training session is complete.");
    const ready = this.peekExpected(position);
    if (ready) return ready;
    const { fen, legalMoves } = position;
    return this.remember(position, "player", this.cache.expected, this.pendingExpected, decodeExpected, async () => {
      const move = await this.engine.findBestMove({ fen, signal: this.signal });
      this.signal.throwIfAborted();
      return validateExpectedMove(legalMoves, move);
    });
  }

  async reply(position: TrainingPosition): Promise<ReplyChoices> {
    this.signal.throwIfAborted();
    if (position.completionReason) throw new Error("This training session is complete.");
    const { fen, legalMoves } = position;
    if (legalMoves.length === 1) return { best: legalMoves[0].lan, alternatives: [] };
    const ready = this.cache.replies.get(fen) ?? decodeReply(position, this.cache.book?.replies[fen]);
    if (ready) return ready;
    return this.remember(position, "reply", this.cache.replies, this.pendingReplies, decodeReply, () =>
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

  private remember<T extends string | ReplyChoices>(
    position: TrainingPosition,
    kind: "player" | "reply",
    cache: Map<string, T>,
    pending: Map<string, Promise<T>>,
    decode: (position: TrainingPosition, value: unknown) => T | undefined,
    search: () => Promise<T>,
  ) {
    const { fen } = position;
    const existing = pending.get(fen);
    if (existing) return existing;
    const store = this.cache.store;
    const key = kind + "|" + fen;
    const resolve = async () => {
      // Share the entire read-through operation between preparation, hints and moves.
      if (store) {
        const value = await store.read(key).catch(() => undefined);
        this.signal.throwIfAborted();
        const hit = decode(position, value);
        if (hit) return hit;
      }
      this.onSearch?.(fen);
      const result = await search();
      this.signal.throwIfAborted();
      if (store) {
        const value: StoredAnalysis = typeof result === "string" ? result : [result.best, ...result.alternatives];
        void store.write(key, value).catch(() => {});
      }
      return result;
    };
    const work = resolve().then((result) => {
      this.signal.throwIfAborted();
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
      cache.set(fen, result);
      return result;
    }).finally(() => pending.delete(fen));
    pending.set(fen, work);
    return work;
  }
}
