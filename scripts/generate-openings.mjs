// Offline only. Each worker owns one independent copy of the browser engine.
import { fork } from "node:child_process";
import { once } from "node:events";
import { availableParallelism } from "node:os";
import { readFile, writeFile } from "node:fs/promises";
import { Chess } from "chess.js";
import stockfish from "stockfish";
import { UciSession } from "../lib/engine/uci.ts";
import { defaultSettings } from "../lib/engine/settings.ts";
import { analysisPolicy } from "../lib/analysis-policy.ts";
import { prepareReplyChoices } from "../lib/opponent.ts";
import { MAX_TRAINING_PLIES, readTrainingPosition } from "../lib/session.ts";
import { validateExpectedMove } from "../lib/training.ts";

const settings = defaultSettings();
const output = new URL("../lib/openings.json", import.meta.url);

async function startEngine() {
  const engine = await stockfish("lite-single");
  const session = new UciSession(command => engine.sendCommand(command), event => {
    if (event.type === "error") throw new Error(event.message);
    if (event.type === "ready") {
      process.on("message", request => {
        if (!request.retry) engine.sendCommand("ucinewgame");
        session.command(request);
      });
    } else {
      process.send(event);
    }
  });
  engine.listener = line => session.line(line);
  session.command({ type: "init", settings });
}

let id = 0;
async function analyze(worker, position, player) {
  const { fen, legalMoves, plies } = position;
  const multiPV = player ? 1 : Math.min(5, legalMoves.length);
  let result = { move: legalMoves[0].lan, lines: [] };
  if (legalMoves.length > 1) {
    // Retry incomplete root scores with a warm hash before freezing a single
    // fallback move for every visit. Never mix scores from different searches.
    const attempts = !player && plies < 2 ? 5 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      worker.send({ type: "search", retry: attempt > 0, id: ++id, fen, multiPV, movetime: settings.movetime });
      [result] = await once(worker, "message", { signal: AbortSignal.timeout(30_000) });
      if (player || (result.lines?.length === multiPV && result.lines.every(line => line.score))) break;
    }
  }
  if (player) return validateExpectedMove(legalMoves, result.move);
  const { best, alternatives } = prepareReplyChoices(legalMoves, result);
  if (plies < 2 && alternatives.length < 2) throw new Error("Missing opening variety. Retry generation.");
  return [best, ...alternatives];
}

async function generate() {
  const pkg = JSON.parse(await readFile(new URL("../node_modules/stockfish/package.json", import.meta.url), "utf8"));
  if (pkg.version !== "19.0.0") throw new Error("Check the pinned Stockfish version before regenerating.");
  const previous = process.argv.includes("--extend") ? JSON.parse(await readFile(output, "utf8")) : null;
  if (previous && previous.policy !== analysisPolicy(settings)) throw new Error("Regenerate for the new policy.");
  const workers = Array.from({ length: Math.max(1, Math.min(5, availableParallelism() - 1)) },
    () => fork(new URL(import.meta.url), { execArgv: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON"] }));
  const expected = new Map(Object.entries(previous?.expected ?? {}));
  const replies = new Map(Object.entries(previous?.replies ?? {}));
  try {
    const start = new Chess().fen();
    let layer = [{ fen: start, player: true }, { fen: start, player: false }];
    for (let ply = 0; ply < MAX_TRAINING_PLIES; ply++) {
      const next = new Map();
      console.log(`Ply ${ply + 1}: ${layer.length} positions`);
      await Promise.all(workers.map(async worker => {
        while (layer.length) {
          const { fen, player } = layer.pop();
          const position = readTrainingPosition(new Chess(fen), ply);
          if (position.completionReason) continue;
          const cache = player ? expected : replies;
          if (!cache.has(fen) || (!player && ply < 2 && cache.get(fen).length < 3)) {
            cache.set(fen, await analyze(worker, position, player));
          }
          // Only expand moves the trainer can actually play, including bestmove fallback.
          const reply = replies.get(fen);
          const moves = player ? [expected.get(fen)] : reply.length > 2 ? reply.slice(1) : [reply[0]];
          for (const uci of moves) {
            const after = position.legalMoves.find(move => move.lan === uci).after;
            next.set(`${player}:${after}`, { fen: after, player: !player });
          }
        }
      }));
      layer = Array.from(next.values());
    }
    const sorted = map => Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)));
    const data = { policy: analysisPolicy(settings), expected: sorted(expected), replies: sorted(replies) };
    await writeFile(output, JSON.stringify(data, null, 2) + "\n");
    console.log(`Saved ${expected.size} best moves and ${replies.size} reply sets.`);
  } finally {
    for (const worker of workers) worker.kill();
  }
}

if (!process.send) await generate();
else await startEngine();
