// Run against a production server. No mocks or synthetic engine responses.
// Measure from Practice to the settled tenth ply, excluding page load and human thinking.
import { chromium } from "playwright";
import { Chess } from "chess.js";

const base = process.env.TEST_URL || "http://127.0.0.1:3000";
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
});
const runs = Number(process.env.RUNS || 3);
const start = new Chess().fen();
// A different castling right makes this a distinct position even on the first move.
const custom = start.replace("KQkq", "Qkq");

async function measure(fen, trial, modes) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 1000 } });
  try {
    const page = await context.newPage();
    await page.addInitScript(fen => {
      if (!localStorage.getItem("openrep.saved-lines.v1")) {
        const line = { id: "test", name: "test", playerSide: "w", fen, boardOrientation: "white", completedLines: [] };
        localStorage.setItem("openrep.saved-lines.v1", JSON.stringify([line]));
      }
      window.searches = 0;
      window.Worker = class extends Worker {
        postMessage(message, ...args) {
          if (message.type === "search") window.searches++;
          super.postMessage(message, ...args);
        }
      };
    }, fen);
    for (const [name, reduced] of modes) {
      await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
      await page.goto(base);
      await page.waitForSelector(".saved-actions");
      // Force a different eligible first or third reply across trials.
      const branch = [-1, 0, 2][trial % 3];
      const result = await page.evaluate(runSession, branch);
      console.log(JSON.stringify({ name, reduced, trial, ...result }));
    }
  } finally {
    await context.close();
  }
}

async function runSession(branch) {
  const q = selector => document.querySelector(selector);
  const wait = async predicate => {
    const start = performance.now();
    while (!predicate()) {
      if (performance.now() - start > 8000) throw new Error(document.body.innerText);
      await new Promise(resolve => setTimeout(resolve, 4));
    }
  };
  const shell = () => q("[data-fen]");
  const hint = () => q('button[aria-label="Hint"]').click();
  const tap = square => q(`[data-square="${square}"]`).click();
  // The progress counter advances before the board's animation has finished.
  function settled() {
    let index = 0;
    for (const piece of shell().dataset.fen.split(" ")[0]) {
      if (piece === "/") continue;
      if (+piece) { index += +piece; continue; }
      const square = String.fromCharCode(97 + index % 8) + (8 - Math.floor(index / 8));
      const color = piece.toLowerCase() === piece ? "b" : "w";
      if (q(`[data-square="${square}"] [data-piece]`)?.dataset.piece !== color + piece.toUpperCase()) return false;
      index++;
    }
    return true;
  }
  const begin = performance.now();
  q(".saved-actions .button-primary").click();
  await wait(shell);
  const board = Math.round(performance.now() - begin);
  const ticks = [];
  const random = Math.random;
  for (let turn = 0; turn < 5; turn++) {
    const t = performance.now();
    hint();
    await wait(() => shell().dataset.hintStage === "1");
    hint();
    await wait(() => shell().dataset.hintMove);
    const move = shell().dataset.hintMove;
    try {
      Math.random = () => turn === branch ? 0.99 : 0.05;
      tap(move.slice(0, 2));
      await wait(() => q("[data-selected]"));
      tap(move.slice(2, 4));
      await wait(() => q(".session-progress").value === 2 * turn + 2 && settled());
    } finally {
      Math.random = random;
    }
    ticks.push(Math.round(performance.now() - t));
  }
  return { ms: Math.round(performance.now() - begin), navigationToStart: Math.round(begin), board, searches: window.searches, ticks,
    line: JSON.parse(localStorage.getItem("openrep.saved-lines.v1"))[0].completedLines.at(-1) };
}

try {
  console.error("Chrome", browser.version());
  for (let i = 0; i < runs; i++) {
    await measure(start, i, [["standard", false]]);
    await measure(start, i, [["standard", true]]);
  }
  if (!process.env.STANDARD_ONLY) {
    await measure(custom, 0, [["custom-first", false], ["custom-reload", false], ["custom-reload", true]]);
  }
} finally {
  await browser.close();
}
