"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Chess, type Move, type Square } from "chess.js";
import type { ChessboardOptions } from "react-chessboard";
import { useBoardTap } from "@/components/useBoardTap";
import { boardAppearance } from "@/components/boardAppearance";
import PracticeBoard from "@/components/PracticeBoard";
import { Icon } from "@/components/Brand";
import SessionLine from "@/components/SessionLine";
import ErrorOverlay from "@/components/ErrorOverlay";
import SuccessOverlay from "@/components/SuccessOverlay";
import { applyUci, findLegalMove, toUci } from "@/lib/training";
import { sampleReply } from "@/lib/opponent";
import { readReplyPosition, readTrainingPosition, MAX_TRAINING_PLIES, type TrainingPosition } from "@/lib/session";
import { browserAnalysisStore } from "@/lib/analysis-store";
import openings from "@/lib/openings.json";
import { TrainingAnalysis, TrainingAnalysisCache } from "@/lib/training-analysis";
import TrainingCompleteDialog from "@/components/TrainingCompleteDialog";
import { getTabEngine, subscribeEngine, getEngineStatus, getInitialEngineStatus } from "@/lib/engine/tab-engine";
import { ENGINE_ASSET_PATH } from "@/lib/engine/settings";
import { classifyHint, hintText, parseMoveHint, type HintClassification, type HintStage } from "@/lib/hints";

type TrainerBoardProps = { startingFen: string; playerSide: "w" | "b"; boardOrientation: "white" | "black"; onBackToSetup: () => void; onPracticeAgain: () => void; onComplete: (moves: string[]) => void };
type Phase = "ready" | "checking" | "error";
type Snapshot = TrainingPosition & { moves: Move[] };

const tabCache = new TrainingAnalysisCache(openings, browserAnalysisStore());
const pieceAnimationMs = 100;
const motionQuery = "(prefers-reduced-motion: reduce)";
const prefersReducedMotion = () => matchMedia(motionQuery).matches;
const initialReducedMotion = () => false;
function subscribeMotion(notify: () => void) {
  const media = matchMedia(motionQuery);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}

export default function TrainerBoard({ startingFen, playerSide, boardOrientation, onBackToSetup, onPracticeAgain, onComplete }: TrainerBoardProps) {
  const [game] = useState(() => new Chess(startingFen));
  const [snapshot, setSnapshot] = useState<Snapshot>(() => ({ ...readTrainingPosition(game, 0), moves: [] }));
  const current = useRef(snapshot);
  const { fen, sideToMove, completionReason, plies, moves } = snapshot;
  const complete = completionReason !== null;
  const playerTurn = sideToMove === playerSide;
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("ready");
  const [showSuccess, setShowSuccess] = useState(false);
  const [showError, setShowError] = useState(false);
  const [hint, setHint] = useState<HintClassification | null>(null);
  const [hintStage, setHintStage] = useState<HintStage>(0);
  const [hintMove, setHintMove] = useState<string | null>(null);
  const [hintLoading, setHintLoading] = useState(false);
  const [promotion, setPromotion] = useState("q");
  const [message, setMessage] = useState("Find the engine's best move.");
  const [completionDialogOpen, setCompletionDialogOpen] = useState(false);
  const setupButton = useRef<HTMLButtonElement>(null);
  const analysis = useRef<TrainingAnalysis | null>(null);
  const validating = useRef(false);
  const preparedPosition = useRef<{ from: TrainingPosition; move: string; reply: TrainingPosition } | null>(null);
  const replying = useRef<TrainingPosition | null>(null);
  const hintRequest = useRef<TrainingPosition | null>(null);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [engineFen, setEngineFen] = useState<string | null>(null);
  const engineStatus = useSyncExternalStore(subscribeEngine, getEngineStatus, getInitialEngineStatus);
  const reducedMotion = useSyncExternalStore(subscribeMotion, prefersReducedMotion, initialReducedMotion);
  const animationDuration = reducedMotion ? 0 : pieceAnimationMs;
  const displayPosition = (preview ?? fen).split(" ", 1)[0];
  const draggedPosition = useRef<string | null>(null);
  const animation = useRef<{ position: string; finished: Promise<void> } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const engine = getTabEngine();
    analysis.current = new TrainingAnalysis(engine, tabCache, controller.signal, setEngineFen);
    return () => {
      controller.abort();
      analysis.current = null;
      replying.current = null;
      clearTimeout(feedbackTimer.current);
    };
  }, []);

  useEffect(() => {
    // React-chessboard starts its animation when the placement changes. A
    // validated preview has the same placement and keeps the same finish time.
    if (animation.current?.position === displayPosition) return;
    const hasAnimation = animation.current && animationDuration && draggedPosition.current !== displayPosition;
    draggedPosition.current = null;
    let finish: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    animation.current = { position: displayPosition, finished };
    if (!hasAnimation) {
      finish!();
      return;
    }
    const timer = setTimeout(finish!, animationDuration);
    return () => { clearTimeout(timer); finish!(); };
  }, [displayPosition, animationDuration]);

  const commit = useCallback((uci: string) => {
    const previous = current.current;
    const move = applyUci(game, uci);
    const prepared = preparedPosition.current;
    preparedPosition.current = null;
    const position = prepared?.from === previous && prepared.move === uci
      ? prepared.reply
      : readTrainingPosition(game, previous.plies + 1);
    const next = { ...position, moves: [...previous.moves, move] };
    current.current = next;
    setSnapshot(next);
    setSelectedSquare(null);
    setHint(null);
    setHintStage(0);
    setHintMove(null);
    hintRequest.current = null;
    setHintLoading(false);
    if (next.completionReason) {
      onComplete(next.moves.map(toUci));
      if (next.completionReason === "depth-limit") setCompletionDialogOpen(true);
    }
  }, [game, onComplete]);

  const playReply = useCallback(async (position: TrainingPosition) => {
    const session = analysis.current;
    if (!session || current.current !== position || replying.current || position.completionReason || position.sideToMove === playerSide) return;
    replying.current = position;
    try {
      const [choices] = await Promise.all([session.reply(position), animation.current?.finished]);
      if (session.signal.aborted || current.current !== position) return;
      commit(sampleReply(choices));
      setPhase("ready");
      setMessage("Your turn — find the strongest move.");
    } catch (error) {
      if (session.signal.aborted || current.current !== position) return;
      setPhase("error");
      setMessage(error instanceof Error ? error.message : "Engine search failed. Please retry.");
    } finally {
      if (replying.current === position) replying.current = null;
    }
  }, [commit, playerSide]);

  useEffect(() => {
    const session = analysis.current;
    if (!session || snapshot.completionReason) return;
    if (!playerTurn) {
      queueMicrotask(() => { if (!session.signal.aborted) void playReply(snapshot); });
      return;
    }
    void session.prepareTurn(snapshot, (expected) => {
      if (current.current !== snapshot) return;
      const reply = readReplyPosition(game, snapshot, expected);
      preparedPosition.current = { from: snapshot, move: expected, reply };
      return reply;
    }).catch(() => {
      // Foreground requests can retry failed speculative work.
    });
  }, [game, playerTurn, playReply, snapshot]);

  // Cached positions are playable even if the WASM worker is still loading or failed.
  const needsEngine = engineFen === fen && !complete;
  const starting = engineStatus === "starting" && needsEngine;
  const unavailable = engineStatus === "unavailable" && needsEngine;
  const waitingForReply = !playerTurn && phase !== "error" && !complete;
  const checking = phase === "checking";
  const busy = starting || checking || waitingForReply;
  const canMove = !checking && !unavailable && !complete && playerTurn;

  async function handleHint() {
    const session = analysis.current;
    const position = current.current;
    if (!session || !canMove || hintRequest.current || validating.current) return;
    if (hintStage > 0) {
      setHintStage(hintStage === 1 ? 2 : 0);
      return;
    }
    const ready = session.peekExpected(position);
    if (ready) {
      setHintMove(ready);
      setHintStage(1);
      return;
    }
    hintRequest.current = position;
    setHintLoading(true);
    try {
      const move = await session.expected(position);
      if (session.signal.aborted || hintRequest.current !== position) return;
      setHintMove(move);
      setHintStage(1);
    } catch (error) {
      if (!session.signal.aborted && hintRequest.current === position && !validating.current) {
        setMessage(error instanceof Error ? error.message : "Could not get a hint. Please retry.");
      }
    } finally {
      if (!session.signal.aborted && hintRequest.current === position) {
        hintRequest.current = null;
        setHintLoading(false);
      }
    }
  }

  function validateAttempt(position: TrainingPosition, attempted: Move, expected: string) {
    clearTimeout(feedbackTimer.current);
    const correct = attempted.lan === expected;
    setShowError(!correct);
    setShowSuccess(correct);
    feedbackTimer.current = setTimeout(() => { setShowError(false); setShowSuccess(false); }, 900);
    if (!correct) {
      setHint((previous) => previous ?? classifyHint(position.fen, expected));
      setPhase("ready");
      setMessage("Incorrect move. Try the strongest move.");
      return;
    }
    commit(attempted.lan);
    setPhase("ready");
  }

  function attemptMove(sourceSquare: string, targetSquare: string | null, drag = false) {
    setSelectedSquare(null);
    const session = analysis.current;
    const position = current.current;
    if (!targetSquare || !session || !canMove || validating.current || position !== snapshot) return false;
    const attempted = findLegalMove(position.legalMoves, sourceSquare + targetSquare, promotion);
    if (!attempted) { setMessage("That move is not legal in this position."); return false; }

    // For single-piece drops the board can settle directly at the pointer.
    // Castling uses the board's normal animation for both pieces.
    const directDrop = drag && !reducedMotion && !attempted.isKingsideCastle() && !attempted.isQueensideCastle();
    const expected = session.peekExpected(position);
    if (directDrop && (!expected || expected === attempted.lan)) {
      draggedPosition.current = attempted.after.split(" ", 1)[0];
    }
    if (expected) {
      validateAttempt(position, attempted, expected);
      return directDrop && expected === attempted.lan;
    }

    validating.current = true;
    setShowError(false);
    setShowSuccess(false);
    setPreview(attempted.after);
    setPhase("checking");
    setMessage("Checking…");
    void session.expected(position).then((move) => {
      if (!session.signal.aborted && current.current === position) validateAttempt(position, attempted, move);
    }).catch((error) => {
      if (!session.signal.aborted && current.current === position) {
        setPhase("error");
        setMessage(error instanceof Error ? error.message : "Engine search failed. Please retry.");
      }
    }).finally(() => {
      if (!session.signal.aborted) {
        validating.current = false;
        setPreview(null);
      }
    });
    return directDrop;
  }

  const latestAttempt = useRef(attemptMove);
  useLayoutEffect(() => { latestAttempt.current = attemptMove; });
  const onPieceDrop = useCallback(({ sourceSquare, targetSquare }: { sourceSquare: string; targetSquare: string | null }) =>
    latestAttempt.current(sourceSquare, targetSquare, true), []);
  const clearSelection = useCallback(() => setSelectedSquare(null), []);

  const boardTap = useBoardTap(({ square }) => {
    if (!canMove || validating.current || current.current !== snapshot) return;
    if (square === selectedSquare) { clearSelection(); return; }
    const piece = game.get(square as Square);
    // A legal king-to-rook gesture castles before friendly-piece selection.
    if (selectedSquare && piece?.color === playerSide &&
        findLegalMove(snapshot.legalMoves, selectedSquare + square)) {
      attemptMove(selectedSquare, square);
      return;
    }
    if (piece?.color === playerSide) { setSelectedSquare(square); return; }
    if (selectedSquare) attemptMove(selectedSquare, square);
  });

  const moveHint = useMemo(() => hintMove ? parseMoveHint(hintMove) : null, [hintMove]);
  const highlight = hintStage > 0 ? moveHint?.fromSquare : undefined;
  const arrows = useMemo(() => hintStage === 2 && moveHint ? [{
    startSquare: moveHint.fromSquare,
    endSquare: moveHint.toSquare,
    color: "rgb(245, 158, 11)",
  }] : [], [hintStage, moveHint]);

  const squareRenderer = useCallback(({ square, children }: { square: string; children?: React.ReactNode }) => {
    const isSelected = selectedSquare === square;
    const isHighlighted = highlight === square;
    return (
      <div
        data-selected={isSelected ? "true" : undefined}
        data-highlighted={isHighlighted ? "true" : undefined}
        className={isHighlighted ? "hint-highlighted-square" : undefined}
        style={{
          width: "100%",
          height: "100%",
          outline: isSelected ? "3px solid var(--accent-ink)" : undefined,
          outlineOffset: "-6px",
          ...(isHighlighted ? {
            backgroundColor: "rgba(245, 158, 11, 0.45)",
            boxShadow: "inset 0 0 0 3px #f59e0b",
            borderRadius: "4px",
          } : {}),
        }}
      >
        {children}
      </div>
    );
  }, [highlight, selectedSquare]);

  const boardOptions = useMemo<ChessboardOptions>(() => ({
    ...boardAppearance,
    id: "trainer-board",
    position: displayPosition,
    boardOrientation,
    onPieceDrop,
    onSquareClick: boardTap.onSquareClick,
    onPieceDrag: clearSelection,
    allowDragging: canMove,
    showAnimations: !reducedMotion,
    animationDurationInMs: animationDuration,
    squareRenderer,
    arrows,
  }), [displayPosition, boardOrientation, onPieceDrop, boardTap, clearSelection, canMove, reducedMotion, animationDuration, squareRenderer, arrows]);

  const statusKind = complete ? "complete" : unavailable || phase === "error" ? "error" : checking ? "checking" : starting ? "starting" : waitingForReply ? "replying" : hintLoading ? "thinking" : message.startsWith("Incorrect") || message.startsWith("That move") ? "incorrect" : "ready";
  const statusTitle = { complete: completionReason === "depth-limit" ? "Practice depth reached" : "Session complete", error: "Needs attention", starting: "Starting engine", thinking: "Finding a hint", checking: "Checking your move", replying: "Opponent’s turn", incorrect: "Try again", ready: "Your turn" }[statusKind];

  return <section className="workspace training-workspace" aria-labelledby="training-title">
    <div className="board-column">
      <div className="screen-heading">
        <h2 id="training-title">Find the strongest move</h2>
        <p>Drag a piece, or tap its start and destination.</p>
      </div>
      <div className="board-frame">
        <div className="board-meta"><span className="board-meta-label">Opening practice</span><span><span className={`side-indicator side-${sideToMove}`} aria-hidden="true" />{sideToMove === "w" ? "White" : "Black"} to move</span></div>
        <div className="board-shell" {...boardTap.handlers}
          data-fen={fen}
          data-engine-status={engineStatus}
          data-hint-stage={hintStage}
          data-hint-piece={hintStage >= 1 && moveHint ? moveHint.fromSquare : undefined}
          data-hint-move={hintStage >= 2 && hintMove ? hintMove : undefined}
        >
          <PracticeBoard options={boardOptions} />
          <ErrorOverlay visible={showError} />
          <SuccessOverlay visible={showSuccess} />
          {!complete && (busy || hintLoading) && <div className="board-status">{checking ? "Checking…" : starting ? "Starting engine…" : hintLoading ? "Finding a hint…" : "Choosing an opponent reply…"}</div>}
        </div>
      </div>
      <SessionLine moves={moves} />
    </div>
    <aside className="control-panel training-panel" aria-label="Training controls">
      <div className="panel-heading"><div><h3>Opening practice</h3><p className="panel-description">One strong move at a time.</p></div></div>
      <div className="session-summary">
        <span className="side-badge">Playing {playerSide === "w" ? "White" : "Black"}</span>
        <div className="progress-heading"><span>Session progress</span><span>{plies}<span className="progress-total"> / {MAX_TRAINING_PLIES}</span></span></div>
        <progress className="session-progress" value={plies} max={MAX_TRAINING_PLIES} aria-label="Half-moves practiced">{plies} / {MAX_TRAINING_PLIES}</progress>
      </div>
      <div className={`status-card status-${statusKind}`} aria-live="polite" aria-atomic="true">
        <h3><span className={busy || hintLoading ? "status-dot loading" : "status-dot"} />{statusTitle}</h3>
        <p>{complete ? completionReason === "depth-limit" ? "Practice depth reached — 5 moves practiced." : `Training complete — ${completionReason}.` : unavailable ? "Engine unavailable; reload to retry." : checking ? "Checking…" : starting ? "Starting engine…" : waitingForReply ? "Choosing an opponent reply…" : hintLoading ? "Finding the best move for your hint…" : message}</p>
        {phase === "error" && !unavailable && !complete && <div className="retry-row">
          <p className="setup-note">{playerTurn ? "Your move was not accepted. Try it again to retry the engine search." : "Your move was accepted. Retry to play the engine reply."}</p>
          {!playerTurn && <button type="button" className="button-secondary" onClick={() => { setPhase("ready"); void playReply(snapshot); }}>Retry opponent reply</button>}
        </div>}
      </div>
      <div className="panel-section">
        <div className="hint-controls">
          <button type="button" className="button-secondary" onClick={() => void handleHint()}
            disabled={!canMove || hintLoading}
            aria-label="Hint" data-hint-stage={hintStage}><Icon name="hint" />{hintLoading ? "Hint…" : "Hint"}</button>
          {hintStage > 0 && <span className="setup-note">{hintStage === 1 ? "Piece highlighted" : "Move shown"}</span>}
        </div>
        <div role="status" aria-label="Hint" aria-atomic="true">
          {hint && !complete && <p className="hint-card"><strong>Hint</strong> {hintText(hint)}</p>}
        </div>
      </div>
      <div className="panel-section">
        <label className="control-label promotion-control">Promote to
          <select className="select-control" aria-label="Promotion piece" value={promotion} disabled={busy || complete} onChange={(event) => setPromotion(event.target.value)}>
            <option value="q">Queen</option><option value="r">Rook</option><option value="b">Bishop</option><option value="n">Knight</option>
          </select>
        </label>
      </div>
      <button ref={setupButton} type="button" className={complete ? "button-primary" : "button-secondary"} onClick={() => { setSelectedSquare(null); onBackToSetup(); }}><Icon name="reset" />Home</button>
      <p className="engine-footer">Stockfish 19 · <a href={`${ENGINE_ASSET_PATH}/COPYING.txt`} target="_blank" rel="noreferrer">GPLv3</a> · <a href={`${ENGINE_ASSET_PATH}/SOURCE.txt`} target="_blank" rel="noreferrer">Source code &amp; notices</a></p>
    </aside>
    <TrainingCompleteDialog open={completionDialogOpen} onPracticeDifferentLines={onPracticeAgain}
      onReview={() => setCompletionDialogOpen(false)} returnFocusRef={setupButton} />
  </section>;
}
