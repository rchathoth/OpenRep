/* eslint-disable @typescript-eslint/no-require-imports -- Standalone browser runner. */
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { Chess } = require('chess.js');
const { demonstrateEngine, verifyDemo } = require('./engine-demo.cjs');
const base = process.env.TEST_URL || 'http://localhost:3000';

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const errors = [];
  async function makePage(mock = false) {
    const context = await browser.newContext({ viewport: { width: 1000, height: 1100 }, hasTouch: true });
    if (mock) await context.addInitScript(() => {
      // Exercise live searches across navigations, including storage-denied browsers.
      Object.defineProperty(window, "indexedDB", { get() { throw new DOMException("Blocked", "SecurityError"); } });
      window.engineMock = { mode: 'ok', calls: [], results: [], stops: [], initialized: 0, terminated: 0, delay: 250, initDelay: 150, script: [], replies: [], hold: false };
      window.Worker = class {
        postMessage(message) {
          const state = window.engineMock;
          if (message.type === 'init') {
            state.initialized++;
            setTimeout(() => this.emit(state.mode === 'init-error' ?
              { type: 'error', message: 'Engine unavailable; reload to retry.' } : { type: 'ready' }), state.initDelay);
          } else if (message.type === 'stop') {
            state.stops.push(message.id);
            delete state.release;
            clearTimeout(this.timer);
            this.timer = setTimeout(() => this.emit({ type: 'result', id: message.id, move: 'e2e4' }), 50);
          } else if (message.type === 'search') {
            state.calls.push(message);
            const black = message.fen.split(' ')[1] === 'b';
            const respond = () => {
              delete state.release;
              state.results.push(message);
              const mode = state.mode;
              if (mode === 'validation-error' || mode === 'reply-error' && black) this.emit({ type: 'error', id: message.id, message: 'Engine search timed out. Please retry.' });
              else this.emit({ type: 'result', id: message.id, move: message.multiPV > 1 && state.replies.length ? state.replies.shift() : mode === 'scripted' ? state.script.shift() : mode === 'malformed' ? 'bad' : mode === 'illegal' ? 'e2e5' : mode === 'mate' ? 'g6g7' : mode === 'capture' ? 'a1a2' : mode === 'promotion' ? 'a7a8n' : black ? 'e7e5' : message.fen.includes('4P3') ? 'g1f3' : 'e2e4' });
            };
            if (state.hold) state.release = respond;
            else this.timer = setTimeout(respond, state.delay);
          }
        }
        emit(data) { if (!this.dead) this.onmessage?.({ data }); }
        terminate() { this.dead = true; clearTimeout(this.timer); window.engineMock.terminated++; }
      };
    });
    const page = await context.newPage();
    page.on('pageerror', error => { errors.push(error.message); console.error('Browser error:', error.message); });
    return { context, page };
  }
  function helpers(page) {
    const fen = () => page.locator('.board-shell').getAttribute('data-fen');
    const ready = () => page.waitForFunction(() => ['ready', 'thinking'].includes(document.querySelector('[data-engine-status]')?.getAttribute('data-engine-status')) && !document.querySelector('.board-status'));
    async function drop(from, to) {
      await page.locator('.board-shell').scrollIntoViewIfNeeded();
      const a = await page.locator(`[data-square="${from}"]`).boundingBox();
      const b = await page.locator(`[data-square="${to}"]`).boundingBox();
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2); await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 12 }); await page.mouse.up();
      // dnd-kit suppresses clicks for 50 ms after a drag. Let that listener
      // detach before clicking toolbar buttons (the engine is still thinking).
      await page.waitForTimeout(75);
    }
    async function start(side = 'w', mode = 'ok', wait = true, replyMoves = [], playerMoves = [], hold = false) {
      await page.goto(base);
      await page.evaluate(({ mode, replyMoves, playerMoves, hold }) => {
        if (window.engineMock) Object.assign(window.engineMock, { mode, replies: replyMoves, script: playerMoves, hold });
      }, { mode, replyMoves, playerMoves, hold });
      await page.getByRole('button', { name: 'Build your line' }).click();
      await page.getByLabel('Position name').fill('Test position');
      // Keep scripted engine cases outside the bundled standard opening tree.
      if (await page.evaluate(() => !!window.engineMock)) await page.getByLabel('White kingside', { exact: true }).uncheck();
      if (side === 'b') await page.getByLabel('I play').selectOption('b');
      await page.getByRole('button', { name: 'Save and start training' }).click();
      if (wait) await ready();
    }
    async function custom(pieces, mode, { side = 'w', playerMoves = [], replyMoves = [], disabledRights = [] } = {}) {
      await page.goto(base);
      await page.getByRole('button', { name: 'Build your line' }).click();
      await page.getByLabel('Position name').fill('Test position');
      await page.evaluate(mode => { window.engineMock.mode = mode; }, mode);
      const occupied = await page.locator('[data-square]:has([data-piece])').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-square')));
      for (const square of occupied) await page.locator(`[data-square="${square}"]`).click({ button: 'right' });
      for (const [piece, square] of pieces) {
        await page.getByRole('button', { name: `Place ${piece[0] === 'w' ? 'White' : 'Black'} ${{ K: 'King', Q: 'Queen', R: 'Rook', B: 'Bishop', N: 'Knight', P: 'Pawn' }[piece[1]]}`, exact: true }).click();
        await page.locator(`[data-square="${square}"]`).click();
      }
      await page.getByLabel('I play').selectOption(side);
      await page.getByLabel('Side to move').selectOption(side);
      for (const label of disabledRights) await page.getByLabel(label, { exact: true }).uncheck();
      await page.evaluate(({ playerMoves, replyMoves }) => {
        window.engineMock.script = playerMoves;
        window.engineMock.replies = replyMoves;
      }, { playerMoves, replyMoves });
      await page.getByRole('button', { name: 'Save and start training' }).click(); await ready();
    }
    return { fen, ready, drop, start, custom };
  }
  try {
    // Real WASM and real nested workers, with all training network access disabled.
    const live = await makePage();
    verifyDemo(await demonstrateEngine(live.page));
    console.log('PASS real worker stop, reuse, and main-thread responsiveness');
    const h = helpers(live.page);
    await live.context.addInitScript(() => {
      const BrowserWorker = window.Worker;
      window.Worker = class extends BrowserWorker {
        constructor(...args) {
          super(...args);
          window.engineStarted = true;
          this.addEventListener('message', ({ data }) => { if (data?.type === 'ready') window.stockfishReady = true; });
        }
      };
    });
    await live.context.addInitScript(() => { Math.random = () => 0.05; });
    await live.page.goto(base);
    await live.page.getByRole('button', { name: 'Build your line' }).click();
    await live.page.getByLabel('Position name').fill('Offline position');
    await live.page.getByLabel('White kingside', { exact: true }).uncheck();
    await live.page.waitForFunction(() => window.stockfishReady);
    const wasm = await live.page.request.get(`${base}/engine/stockfish-19.0.0/stockfish-19-lite-single.wasm`);
    assert.equal(wasm.status(), 200); assert.match(wasm.headers()['content-type'], /application\/wasm/);
    assert.match(wasm.headers()['cache-control'], /immutable/);
    assert.equal((await live.page.request.post(`${base}/api/eval`, { data: {} })).status(), 404);
    const actions = [];
    live.page.on('request', request => { if (request.resourceType() !== 'websocket') actions.push(request.url()); });
    await live.context.setOffline(true);
    await live.page.getByRole('button', { name: 'Save and start training' }).click();
    await h.ready();
    const offlineMoves = [];
    for (let turn = 0; turn < 2; turn++) {
      const before = await h.fen();
      await live.page.getByRole('button', { name: 'Hint', exact: true }).click();
      await live.page.waitForFunction(() => document.querySelector('[data-hint-stage="1"]'));
      await live.page.getByRole('button', { name: 'Hint', exact: true }).click();
      const move = await live.page.locator('.board-shell').getAttribute('data-hint-move');
      offlineMoves.push(move);
      assert.match(move, /^[a-h][1-8][a-h][1-8][qrbn]?$/);
      const copy = new Chess(before); copy.move({ from: move.slice(0, 2), to: move.slice(2, 4), promotion: move[4] });
      await h.drop(move.slice(0, 2), move.slice(2, 4));
      await live.page.waitForFunction(plies => document.querySelector('.session-progress')?.value === plies, (turn + 1) * 2); await h.ready();
      assert.equal(new Chess(await h.fen()).turn(), 'w');
    }
    assert.deepEqual(actions, [], 'Training must remain entirely local');
    await live.page.waitForTimeout(350);
    await live.page.screenshot({ path: '/private/tmp/openreps-desktop.png', fullPage: true });
    await live.context.setOffline(false);
    // Reopen the custom position in a fresh document. The first two turns
    // must have survived in IndexedDB, including the eligible reply set.
    await live.page.reload();
    await live.page.getByRole('button', { name: 'Practice', exact: true }).waitFor();
    await live.context.setOffline(true);
    actions.length = 0;
    await live.page.getByRole('button', { name: 'Practice', exact: true }).click();
    for (const [turn, move] of offlineMoves.entries()) {
      const hintButton = live.page.getByRole('button', { name: 'Hint', exact: true });
      await hintButton.click();
      await live.page.waitForFunction(() => document.querySelector('[data-hint-stage="1"]'));
      await hintButton.click();
      assert.equal(await live.page.locator('.board-shell').getAttribute('data-hint-move'), move);
      if (turn === 0) {
        await h.drop(move.slice(0, 2), move.slice(2, 4));
        await live.page.waitForFunction(() => document.querySelector('.session-progress')?.value === 2);
      }
    }
    assert.equal(await live.page.evaluate(() => !!window.engineStarted), false);
    assert.deepEqual(actions, []);
    console.log('PASS offline IndexedDB replay after reload without initializing Stockfish');
    await live.context.setOffline(false);
    await h.start('b'); assert.equal(new Chess(await h.fen()).turn(), 'b');
    await live.page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await live.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await live.page.waitForTimeout(350);
    await live.page.screenshot({ path: '/private/tmp/openreps-mobile.png', fullPage: true });
    // Reopen the standard line as Black with an empty in-memory cache and no network.
    await live.page.reload();
    const blackLine = live.page.getByRole('button', { name: 'Practice', exact: true }).last();
    await blackLine.waitFor();
    await live.context.setOffline(true);
    actions.length = 0;
    await blackLine.click();
    await live.page.waitForFunction(() => document.querySelector('.session-progress')?.value === 1);
    await live.page.getByRole('button', { name: 'Hint', exact: true }).click();
    await live.page.waitForFunction(() => document.querySelector('[data-hint-stage="1"]'));
    assert.equal(await live.page.evaluate(() => !!window.engineStarted), false);
    assert.deepEqual(actions, []);
    console.log('PASS offline book opening and Black hint without starting Stockfish');
    await live.context.close();
    console.log('PASS real WASM initialization, MIME/cache headers, removed eval endpoint, offline start from warmed setup, two offline turns, hints, Black start and mobile');

    const { context, page } = await makePage(true);
    const { fen, ready, drop, start, custom } = helpers(page);
    const mode = value => page.evaluate(value => { window.engineMock.mode = value; }, value);
    const calls = () => page.evaluate(() => window.engineMock.calls);
    const hint = page.getByRole('status', { name: 'Hint' });
    const tap = square => page.locator(`[data-square="${square}"]`).tap();
    const tapMove = async (from, to) => { await tap(from); await tap(to); };
    const selected = () => page.locator('[data-selected="true"]').count();
    const shot = name => page.screenshot({ path: `/private/tmp/openreps-${name}.png`, fullPage: true });
    await start('b', 'ok', true, ['e2e4']);
    await page.waitForFunction(() => document.querySelector('.board-shell')?.getAttribute('data-fen')?.includes('4P3'));
    assert.equal((await calls())[0].fen.split(' ')[1], 'w', 'Starting as Black should search opponent candidates first');
    assert.equal((await calls())[0].multiPV, 5);
    await start('w', 'ok', true, ['c7c5']);
    await page.waitForFunction(() => window.engineMock.results.length === 2);
    assert.equal(await fen(), new Chess().fen().replace('KQkq', 'Qkq'));
    assert.deepEqual((await calls()).map(call => call.multiPV), [1, 5]);
    await page.evaluate(() => {
      const progress = document.querySelector('.session-progress');
      window.moveTransitions = [];
      const observer = new MutationObserver(() => {
        window.moveTransitions.push({ plies: progress.value, at: performance.now() });
        if (progress.value === 2) observer.disconnect();
      });
      observer.observe(progress, { attributeFilter: ['value'] });
    });
    await tapMove('e2', 'e4'); await ready();
    const transitions = await page.evaluate(() => window.moveTransitions);
    assert.deepEqual(transitions.map(({ plies }) => plies), [1, 2]);
    assert.ok(transitions[1].at - transitions[0].at >= 90, 'A prepared reply must wait for the player tap animation');
    assert.match(await fen(), /2p5/);
    assert.equal((await calls()).filter(call => call.multiPV > 1).length, 1);
    assert.deepEqual(await page.locator('.move-pairs li').allTextContents(), ['1.e4c5']);
    assert.equal(await page.locator('.latest-move').textContent(), 'c5');
    console.log('PASS precomputed opponent search and exact player validation');
    const castlePieces = [['wK','e1'],['wR','a1'],['wR','h1'],['bK','e8'],['bR','a8'],['bR','h8']];
    for (const [side, from, to, rook, rookTo, replyMove, useTap] of [
      ['w','e1','g1','h1','f1','e8c8',false],
      ['w','e1','c1','a1','d1','e8g8',true],
      ['b','e8','g8','h8','f8','e1c1',true],
      ['b','e8','c8','a8','d8','e1g1',false],
    ]) {
      await custom(castlePieces, 'scripted', { side, playerMoves: [from + rook], replyMoves: [replyMove] });
      assert.equal((await fen()).split(' ')[2], 'KQkq');
      if (useTap) await tapMove(from, rook); else await drop(from, to);
      await ready();
      const result = new Chess(await fen());
      assert.equal(result.get(to)?.type, 'k');
      assert.equal(result.get(rookTo)?.type, 'r');
      assert.equal(result.get(from), undefined);
      assert.equal(result.get(rook), undefined);
      assert.equal(result.fen().split(' ')[2], '-');
      assert.equal(await page.locator('.move-pairs li').count(), side === 'w' ? 1 : 2);
      assert.match((await page.locator('.move-pairs li').allTextContents()).join(' '), /O-O/);
    }
    await custom(castlePieces, 'scripted', { disabledRights: ['White kingside'] });
    const noCastle = await fen();
    assert.equal(noCastle.split(' ')[2], 'Qkq');
    await drop('e1', 'g1');
    await page.getByText('That move is not legal in this position.', { exact: true }).waitFor();
    assert.equal(await fen(), noCastle);
    assert.ok((await calls()).every(call => call.multiPV === 1));
    console.log('PASS custom castling rights, all four castles, rook taps, engine normalization and disabled rights');
    const depthLine = ['g1f3','b8a6','f3g1','d7d6','g1f3','d6d5','h2h4','f7f6','b1c3','a6b8'];
    async function reachDepth(side) {
      const playerMoves = depthLine.filter((_, index) => index % 2 === (side === 'w' ? 0 : 1));
      const replyMoves = depthLine.filter((_, index) => index % 2 === (side === 'w' ? 1 : 0));
      await start(side, 'scripted', true, replyMoves, playerMoves);
      for (let turn = 0; turn < 5; turn++) {
        const uci = playerMoves[turn];
        await drop(uci.slice(0, 2), uci.slice(2, 4));
        await ready();
      }
      await page.getByRole('dialog', { name: 'Good depth reached' }).waitFor();
      assert.equal(await page.getByRole('progressbar', { name: 'Half-moves practiced' }).getAttribute('value'), '10');
      assert.equal((await calls()).length, 10);
      assert.equal(await page.locator('.move-pairs li').count(), 5);
      assert.equal(await page.locator('.latest-move').textContent(), 'Nb8');
      return { requestCount: (await calls()).filter(call => call.multiPV > 1).length, fen: await fen() };
    }
    const depthWhite = await reachDepth('w');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('openrep.saved-lines.v1')).at(-1).completedLines.length), 1);
    const completionDialog = page.getByRole('dialog', { name: 'Good depth reached' });
    await completionDialog.getByRole('button', { name: 'Practice different lines' }).focus();
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Practice different lines');
    await page.keyboard.press('Escape'); await completionDialog.waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('button', { name: 'Home', exact: true }).evaluate(button => document.activeElement === button), true);
    assert.equal(await page.getByRole('button', { name: 'Hint', exact: true }).isDisabled(), true);
    assert.equal(await fen(), depthWhite.fen);
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await page.getByRole('button', { name: 'Build your line' }).waitFor();
    const depthBlack = await reachDepth('b');
    assert.equal(depthBlack.requestCount, 5, 'The fifth player move still receives the fifth reply within the 10-ply cap');
    await page.getByRole('dialog', { name: 'Good depth reached' }).getByRole('button', { name: 'Practice different lines' }).click();
    await ready();
    console.log('PASS 10-ply cap, completion dialog, keyboard dismissal, locked review, and return to setup');
    async function layout(width) {
      await page.setViewportSize({ width, height: 1000 });
      await page.waitForTimeout(350);
      await page.locator('.board-shell').waitFor({ state: 'visible' });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Overflow at ${width}`);
      const board = await page.locator('.board-shell').boundingBox();
      assert.ok(Math.abs(board.width - board.height) < 2, `Square board at ${width}`);
      for (const control of await page.locator('.app-main button:visible, .app-main select:visible').all()) {
        const box = await control.boundingBox();
        assert.ok(box.height >= 44, `Touch target height at ${width}`);
        assert.ok(box.width >= 44, `Touch target width at ${width}`);
      }
    }

    await page.goto(base);
    await page.getByRole('button', { name: 'Build your line' }).click();
    await page.getByLabel('Position name').fill('Mobile position');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Remove pieces', exact: true }).tap();
    await page.waitForFunction(() => document.querySelector('.remove-toggle').getAttribute('aria-pressed') === 'true');
    await tap('e1'); await tap('e3');

    assert.equal(await page.locator('[data-square="e1"] [data-piece]').count(), 0);
    await page.getByRole('button', { name: 'Save and start training' }).tap();
    await page.getByRole('alert').getByText('Training positions need exactly one white king and one black king.').waitFor();
    await page.getByRole('button', { name: 'Place White King', exact: true }).tap();
    assert.equal(await page.getByRole('button', { name: 'Remove pieces', exact: true }).getAttribute('aria-pressed'), 'false');
    await tap('e1');
    await page.locator('[data-square="e1"] [data-piece="wK"]').waitFor();
    await page.getByLabel('I play').selectOption('b');
    await page.getByLabel('Side to move').selectOption('b');
    await page.getByRole('button', { name: 'Remove pieces', exact: true }).tap();
    await page.getByRole('button', { name: 'Reset position', exact: true }).tap();
    assert.equal(await page.getByLabel('I play').inputValue(), 'b');
    assert.equal(await page.getByLabel('Side to move').inputValue(), 'w');
    assert.equal(await page.getByRole('button', { name: 'Remove pieces', exact: true }).getAttribute('aria-pressed'), 'false');
    await page.locator('.error-message').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('[data-square] [data-piece]').count(), 32);
    const blackBottom = await page.locator('[data-square="e8"]').boundingBox();
    const whiteTop = await page.locator('[data-square="e1"]').boundingBox();
    assert.ok(blackBottom.y > whiteTop.y, 'Reset retains Black orientation');
    for (const width of [1440, 1000, 768, 390, 320]) {
      await layout(width); await shot(`setup-${width}`);
    }
    await page.keyboard.press('Tab');
    await page.getByRole('button', { name: 'Save and start training' }).focus();
    assert.equal(await page.getByRole('button', { name: 'Save and start training' }).evaluate(button => getComputedStyle(button).outlineStyle), 'solid');
    console.log('PASS touch editing, validation, reset, orientation and setup layouts');

    await start('w', 'reply-error'); const tapInitial = await fen();
    await tap('e2'); assert.equal(await selected(), 1);
    await tap('e2'); assert.equal(await selected(), 0);
    await tap('e2'); await tap('d2');
    assert.equal(await page.locator('[data-square="d2"] [data-selected="true"]').count(), 1);
    await tap('d5');
    await page.getByText('That move is not legal in this position.', { exact: true }).waitFor();
    assert.equal(await selected(), 0); assert.ok((await calls()).every(call => call.fen === tapInitial || call.multiPV > 1));
    await tapMove('d2', 'd4'); await ready();
    assert.equal(await fen(), tapInitial); assert.equal(await selected(), 0);
    assert.match(await hint.textContent(), /Consider your opponent/);
    await shot('incorrect-hint');
    await page.getByRole('button', { name: 'Hint', exact: true }).tap();
    await tap('e2');
    assert.equal(await page.locator('[data-square="e2"] [data-selected="true"][data-highlighted="true"]').count(), 1);
    await tap('e2');
    await tapMove('e2', 'e4');
    await page.getByRole('button', { name: 'Retry opponent reply' }).waitFor();
    await shot('retry');
    await mode('ok'); await page.getByRole('button', { name: 'Retry opponent reply' }).tap(); await ready();
    const tapResult = await fen();
    await start(); await drop('e2', 'e4'); await ready();
    assert.equal(await fen(), tapResult, 'Tap and drag have equivalent validated outcomes');
    for (const width of [1440, 1000, 768, 390, 320]) {
      await layout(width); await shot(`ready-${width}`);
    }
    const release = async (keepHolding = false) => {
      await page.waitForFunction(() => typeof window.engineMock.release === 'function');
      await page.evaluate(keepHolding => {
        window.engineMock.hold = keepHolding;
        window.engineMock.release();
      }, keepHolding);
    };
    await start('w', 'ok', true, [], [], true);
    await page.getByRole('button', { name: 'Hint', exact: true }).evaluate(button => { button.click(); button.click(); });
    await drop('d2', 'd4');
    await page.locator('.board-status').getByText('Checking…', { exact: true }).waitFor();
    await page.locator('[data-square="d4"] [data-piece="wP"]').waitFor();
    assert.equal(await fen(), tapInitial, 'Preview does not commit the move');
    assert.equal(await page.locator('.session-progress').getAttribute('value'), '0');
    assert.equal((await calls()).length, 1, 'Background analysis, hint and validation share one search');
    await tapMove('e2', 'e4');
    await release();
    await page.getByLabel('Incorrect move').waitFor();
    await page.locator('[data-square="d2"] [data-piece="wP"]').waitFor();
    await ready();
    assert.equal(await fen(), tapInitial);
    assert.equal((await calls()).filter(call => call.multiPV === 1).length, 1);
    console.log('PASS shared hint and move-check search, unchecked drag preview, and rollback');

    await start('b'); await tapMove('e7', 'e5'); await ready();
    assert.equal(new Chess(await fen()).turn(), 'b');
    assert.equal(new Chess(await fen()).get('e5').color, 'b');
    await start('w', 'validation-error'); await tapMove('e2', 'e4');
    await page.getByText('Your move was not accepted.', { exact: false }).waitFor();
    assert.equal(await fen(), tapInitial);
    await mode('ok'); await tapMove('e2', 'e4'); await ready();
    await custom([['wK','h1'],['wP','a7'],['bK','h8']], 'promotion');
    await page.getByLabel('Promotion piece').selectOption('n'); await tapMove('a7', 'a8');
    await page.getByText('Training complete — draw.', { exact: true }).waitFor();
    assert.equal(new Chess(await fen()).get('a8').type, 'n');
    await page.waitForTimeout(350); await shot('complete');
    await tap('h1'); assert.equal(await selected(), 0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await page.locator('.status-dot').evaluate(dot => getComputedStyle(dot).animationName), 'none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    console.log('PASS tap input, hints, underpromotion, Black, input locks, retries and training layouts');

    await start('w', 'validation-error', true, [], [], true);
    const initial = await fen();
    await drop('e2', 'e5');
    await page.getByText('That move is not legal in this position.', { exact: true }).waitFor();
    assert.equal((await calls()).length, 1);
    assert.equal(await hint.textContent(), '');
    for (const failure of ['validation-error', 'malformed', 'illegal']) {
      await mode(failure);
      await drop('e2', 'e4');
      await release(true);
      await page.getByText('Your move was not accepted.', { exact: false }).waitFor();
      assert.equal(await fen(), initial);
      assert.equal(await hint.textContent(), '');
      await page.locator('[data-square="e2"] [data-piece="wP"]').waitFor();
    }
    await mode('ok'); await drop('d2', 'd4'); await release();
    await page.getByLabel('Incorrect move').waitFor(); await ready();
    assert.equal(await fen(), initial);
    const stableHint = await hint.textContent(); assert.match(stableHint, /Consider your opponent/);
    const exactCount = (await calls()).filter(call => call.multiPV === 1).length;
    await drop('g1', 'f3'); await ready();
    assert.equal(await hint.textContent(), stableHint);
    assert.equal((await calls()).filter(call => call.multiPV === 1).length, exactCount);
    await page.getByRole('button', { name: 'Hint', exact: true }).click();
    assert.equal(await page.locator('.board-shell').getAttribute('data-hint-piece'), 'e2');
    await page.getByRole('button', { name: 'Hint', exact: true }).click();
    assert.equal(await page.locator('.board-shell').getAttribute('data-hint-move'), 'e2e4');
    await page.getByRole('button', { name: 'Hint', exact: true }).click();
    assert.equal(await page.locator('.board-shell').getAttribute('data-hint-stage'), '0');
    console.log('PASS illegal and malformed output, player retry, exact cached bestmove and stable hints');

    await start('w', 'ok', true, [], [], true);
    await drop('e2', 'e4'); assert.equal(await fen(), initial, 'Never commit before engine validation');
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await page.getByRole('button', { name: 'Build your line' }).waitFor();
    await page.waitForFunction(() => window.engineMock.stops.length === 1);
    assert.equal(await page.evaluate(() => window.engineMock.terminated), 0);
    assert.equal(await page.locator('[data-engine-status]').count(), 0);
    await page.evaluate(() => { window.engineMock.hold = false; });
    await page.getByRole('button', { name: 'Practice', exact: true }).last().click(); await ready();
    assert.equal(await fen(), initial);
    assert.equal(await page.evaluate(() => window.engineMock.initialized), 1);
    await page.waitForFunction(() => window.engineMock.results.length === 2);
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await page.getByRole('button', { name: 'Practice', exact: true }).last().click(); await ready();
    assert.equal((await calls()).length, 3, 'Re-entering the same position reuses both completed analyses');
    console.log('PASS session cancellation, tab engine retention and tab-local cache reuse');

    const visibility = state => page.evaluate(state => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
    await start('w', 'ok', true, [], [], true);
    await tapMove('e2', 'e4');
    await visibility('hidden');
    await page.waitForFunction(() => window.engineMock.stops.length === 1);
    assert.equal(await fen(), initial);
    assert.equal((await calls()).length, 1);
    await visibility('visible');
    await release();
    await ready(); assert.equal(new Chess(await fen()).turn(), 'w');
    assert.equal(await page.locator('.session-progress').getAttribute('value'), '2');
    assert.equal((await calls())[1].fen, initial);
    assert.notEqual((await calls())[1].id, (await calls())[0].id);
    console.log('PASS tab suspension resumes a pending move automatically after draining');

    await page.goto(base);
    await page.evaluate(() => { window.engineMock.initDelay = 750; });
    await page.getByRole('button', { name: 'Build your line' }).click();
    await page.getByLabel('Position name').fill('Black position');
    await page.getByLabel('White kingside', { exact: true }).uncheck();
    await page.waitForFunction(() => window.engineMock.initialized === 1);
    await page.getByLabel('I play').selectOption('b');
    await visibility('hidden');
    await page.getByRole('button', { name: 'Save and start training' }).click();
    await page.waitForFunction(() => document.querySelector('[data-engine-status="ready"]'));
    assert.equal((await calls()).length, 0);
    await visibility('visible');
    await ready();
    assert.equal(new Chess(await fen()).turn(), 'b');
    assert.equal(await page.evaluate(() => window.engineMock.initialized), 1);
    console.log('PASS idle warming on setup and hidden initialization defers the opening search');

    await start('w', 'init-error', false);
    await page.getByText('Engine unavailable; reload to retry.', { exact: true }).waitFor();
    assert.ok(await page.getByRole('button', { name: 'Hint', exact: true }).isDisabled());
    await drop('e2', 'e4'); assert.equal(await fen(), initial); assert.equal((await calls()).length, 0);
    console.log('PASS initialization failure never accepts unchecked moves');

    await page.setViewportSize({ width: 390, height: 844 });
    await custom([['wK','f6'],['wQ','g6'],['bK','h8']], 'mate');
    await drop('g6', 'g1'); await ready(); assert.equal(await hint.textContent(), 'Hint Look for checks.');
    await page.screenshot({ path: '/private/tmp/openreps-hint-mobile.png', fullPage: true });
    await drop('g6', 'g7'); await page.getByText('Training complete — checkmate.', { exact: true }).waitFor();
    assert.equal((await calls()).length, 1); assert.equal(await hint.textContent(), '');
    await custom([['wK','h1'],['wR','a1'],['bP','a2'],['bK','h8']], 'capture');
    await drop('a1', 'b1'); await ready(); assert.equal(await hint.textContent(), 'Hint Look for captures.');
    await custom([['wK','f6'],['bK','h8']], 'ok');
    await page.getByText('Training complete — draw.', { exact: true }).waitFor(); assert.equal((await calls()).length, 0);
    await custom([['wK','h1'],['wP','a7'],['bK','h8']], 'promotion');
    await page.getByLabel('Promotion piece').selectOption('n'); await drop('a7', 'a8');
    await page.getByText('Training complete — draw.', { exact: true }).waitFor();
    assert.equal((await calls()).length, 1); assert.equal(new Chess(await fen()).get('a8').type, 'n');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    console.log('PASS mobile hints, checkmate, capture, draw and underpromotion');
    await start();
    await page.locator('.board-shell').scrollIntoViewIfNeeded();
    const touchFrom = await page.locator('[data-square="e2"]').boundingBox();
    const touchTo = await page.locator('[data-square="e4"]').boundingBox();
    const cdp = await context.newCDPSession(page);
    const point = fraction => ({ x: touchFrom.x + touchFrom.width / 2 + (touchTo.x - touchFrom.x) * fraction, y: touchFrom.y + touchFrom.height / 2 + (touchTo.y - touchFrom.y) * fraction });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(0)] });
    for (let step = 1; step <= 10; step++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(step / 10)] });
      await page.waitForTimeout(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await ready();
    assert.equal(await fen(), tapResult, 'Touch drag has the same outcome as mouse drag and taps');
    assert.equal(await selected(), 0);
    await cdp.detach();
    console.log('PASS touch dragging remains compatible with tap input');
    await context.close(); assert.deepEqual(errors, []);
    console.log('PASS no browser errors');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
