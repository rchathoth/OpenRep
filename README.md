# OpenReps

A minimal chess trainer using Next.js App Router, React, Tailwind, react-chessboard, chess.js, and browser-local Stockfish 19.

## Design

[DESIGN.md](DESIGN.md) records the Club Modern visual system: muted walnut,
stone and chalk surfaces, self-hosted Hanken Grotesk, responsive controls, and
semantic feedback. The machine-readable extensions and component previews live
in `.impeccable/design.json`. Shared styling lives in `app/globals.css`, SVG brand
artwork in `components/Brand.tsx`, and board colors in `components/boardAppearance.ts`.

## Run

Use Node 22.18+ or Node 24+, then:

```sh
npm ci
npm run dev
```

Open http://localhost:3000. Choose **Build your line**, name and arrange a position, choose your side, and save it to start training. The home page lets you practice, rename, or delete saved positions and shows the number of distinct completed move sequences for each. Positions and progress are stored in this browser on this device; clearing browser storage removes them. The board and controls sit side by side on desktop and stack on smaller screens. Choose a piece and tap a square to place it; toggle **Remove pieces** to erase pieces on touch devices. Reset restores the standard position and White to move while retaining your playing side and board orientation. Castling rights default to enabled for kings and rooks on their home squares, including custom arrangements. Use the four castling checkboxes to disable rights when a king or rook has previously moved. Blocked paths and attacked squares are checked during training. Custom arrangements start without en-passant rights. Choose the promotion piece before moving a pawn to the last rank.

During training, drag a piece or tap your piece and then its destination. Castle by moving the king two squares or onto its rook. Tap the selected piece again to cancel, or another friendly piece to switch selection. Taps and drops use the same engine validation, including the selected promotion piece. Visual hints remain amber; tap selection has a walnut-brown outline.

The trainer looks up the exact best move and prepares up to five reply candidates while the player thinks. Stockfish calculates any missing analysis locally. Legal attempts awaiting validation appear on the board with **Checking…** feedback. A correct move enters the played line after validation. Incorrect attempts return to the original position with a red X. A prepared reply plays as soon as the player's piece animation finishes. From the deepest completed depth, the app samples uniformly among legal moves within 100 centipawns of the best score. Winning mate alternatives must preserve a forced mate; losing mate alternatives cannot allow a faster mate. A sole qualifying move or unavailable exact scores uses the best move. Starting as Black uses the same reply flow. Each session ends at checkmate, a draw, or after 10 committed half-moves (5 full moves) from the supplied starting position, regardless of the FEN move number or side to move.

At the 10-move limit, a dialog offers **Practice different lines** to start again from the saved position or **Review this line** to leave the completed board visible. The dialog does not appear for checkmate or a draw.

The first validated engine result for an unchanged position is reused for hints and move checks, so repeated attempts cannot disagree with an earlier hint. This version uses exact `bestmove` acceptance (`MultiPV = 1`); centipawn tolerance is deferred.

After an incorrect legal attempt, a conceptual hint appears below the status. Checks take priority over captures, including en passant; other moves receive a general thinking prompt. That hint stays the same until a move is accepted or the session ends. Illegal moves and engine failures do not generate conceptual hints. The **Hint** button separately cycles through highlighting the piece, showing the move arrow, and hiding the visual hint.

`lib/hints.ts` separates stable concept IDs, families, and approved wording from classification. The classifier retains all matching concepts and selects a primary one. The catalog supports forcing moves, tactics, positional play, pawn play, and defense; only checks and captures have detectors today. Unclassified moves use a separate fallback.

## Browser engine

Training uses the lite single-threaded WASM build from the pinned `stockfish@19.0.0` package. The roughly 1.7 MB WASM includes its neural network. The engine's JS/WASM assets download from this app during initialization. Searches, hints, player move checks, and opponent replies all remain local. Player validation and hints use MultiPV 1; opponent turns use up to MultiPV 5. Each search resets this setting, and cancellation drains the stopped search before the next position begins. The unused Lichess opening route and lookup code have been removed.

- `lib/engine/engine-client.ts` owns the worker, assigns request IDs, serializes searches, and handles abort signals, visibility pauses, timeouts, and crashes. During idle time on setup, the tab initializes the engine so a warmed setup can enter training offline. Direct practice from a saved line only starts the worker on a cache miss.
- `lib/engine/stockfish.worker.ts` is a small protocol adapter worker with one long-lived child worker running the unmodified upstream engine. `lib/engine/uci.ts` handles the UCI handshake, commands, and `bestmove` parsing entirely off the main thread. Neither worker knows about React or training rules.
- Training validates engine output against the position’s legal moves and normalizes castling. The session checks game-over rules using the game’s committed history, including repetition.
- Each trainer session owns its pending work and aborts it on exit. Stockfish and a bounded cache of validated best moves and opponent choices stay in tab memory. Hints and move checks share in-flight analysis. Opponent moves are sampled each time they are played, including when their candidates came from the cache.

Defaults in `lib/engine/settings.ts` are 1000 ms per position on desktop, 500 ms on mobile or devices reporting four or fewer logical CPUs, one thread, and 16 MB hash. The supported settings type also includes optional depth, but the UI uses time-based search. Hiding the tab pauses searches. Unfinished searches restart with the same budget when the tab becomes visible. A position with exactly one legal move skips Stockfish analysis.

The board shows **Starting engine…**, **Checking…**, **Choosing an opponent reply…**, and **Engine unavailable; reload to retry.** Initialization has a 30-second limit; searches have a five-second grace period beyond their time budget. A cancellation sends `stop` and drains that search's final `bestmove` before starting another position. If the engine does not stop within two seconds while the tab is visible, it is terminated. Invalid moves and ordinary search failures can be retried; unavailable/crashed engines require a reload. If the player's move was already accepted and the reply search failed, **Retry opponent reply** continues from that position without replaying it.

## Opening database and local analysis

The trainer and `lib/openings.json` load with the page so a saved position can start without a second code download. The book covers all reachable continuations through ten half-moves from the standard position, for either playing side. It uses the desktop Stockfish budget on all devices. Custom positions and uncovered branches fall back to the configured local search budget. A timed search can differ from a previously generated answer.

The lookup order is the tab cache, the bundled book, IndexedDB, then Stockfish. Each lookup uses the full FEN and distinguishes player validation from opponent selection. The book and IndexedDB use a versioned engine and scoring policy. Live results are also partitioned by search settings. A reply array contains the best move followed by the eligible candidates, sampled at play time. Cached moves must be legal, and the live game still decides completion and repetition.

The browser keeps up to 128 results per role in memory and 4,096 live results in `openrep.analysis` in IndexedDB. The oldest 128 entries are evicted when the limit is exceeded. A denied write, a failed read, or a read taking more than 80 ms does not block practice. Clearing site data removes the analysis, saved lines, and progress. Deleting one saved line leaves shared position analysis available for other lines.

The opening database is checked in. Normal builds use that snapshot. To regenerate it with the pinned engine, run `npm run generate:openings` followed by `npm test`. The generator uses up to five local processes and can take several minutes. It expands the player best move and every playable opponent reply. At the first reply for each side it can retry a search with incomplete scores, keeping the engine hash warm and using a single result for filtering. `npm run generate:openings -- --extend` reuses existing entries for the same policy. Bump the revision in `lib/analysis-policy.ts` when the scoring or serialization rules change. Regenerate after changing that policy or the engine.

## Production and caching

```sh
npm run build
npm run start
```

The `predev`, `prebuild`, and `prestart` scripts run `scripts/prepare-engine.mjs`, copying only the pinned lite single-threaded engine, GPL license, and source notice into `public/engine/stockfish-19.0.0/`. Generated assets are ignored by Git. Install dependencies before building and include `public/` in the deployment artifact. The preparation script requires Node's native TypeScript support, as do unit tests.

Next.js bundles the TypeScript adapter via `new Worker(new URL(..., import.meta.url))`; it creates the static upstream engine worker only in the browser. There is no server-side engine evaluation. Next.js serves `.wasm` as `application/wasm`. `next.config.ts` gives the versioned engine assets `Cache-Control: public, max-age=31536000, immutable`; preserve this header at the CDN. Keep the versioned URLs immutable, and update the asset path and notices whenever upgrading the package. Adapter chunks use Next.js's own asset hashing/caching.

The single-threaded build needs no `SharedArrayBuffer`, COOP, or COEP configuration. A deployment with a Content Security Policy must allow same-origin workers, same-origin WASM fetching, and WebAssembly compilation. This project assumes deployment at `/`; if adding a Next.js `basePath`, also prefix the static engine and license URLs in `settings.ts`.

Stockfish's license and exact corresponding source links are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [licenses/Stockfish-GPL-3.0.txt](licenses/Stockfish-GPL-3.0.txt). The training UI links to the served license and source notice. Preserve these when deploying or redistributing the engine.

## Verify

```sh
npm test
npm run lint
npx tsc --noEmit
npm run build
```

With a production server running, `npm run benchmark` plays five full moves using immediate hints. It reports JSON lines with elapsed milliseconds from Practice through final board settlement, navigation time separately, board mount time, and worker search count. Each standard trial starts with an empty browser profile. The custom trials reuse a profile across reloads to exercise IndexedDB. Set `RUNS` to control standard trials per motion setting, and `TEST_URL` or `CHROME_PATH` to override defaults.

With the dev server running, execute `npm run test:e2e`. Repeat against `npm run start` to verify production worker chunk URLs and WASM loading. `npm run demo:engine` runs a standalone real Worker demo that handshakes, searches, stops, and reuses Stockfish while checking main-thread responsiveness; this check is also included in the full browser suite. Set `TEST_URL` to use another server address and `CHROME_PATH` for a Chrome executable other than `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`.

The browser suite initializes the real WASM engine and plays two turns with network access disabled after initialization, checks asset MIME/cache headers, and tests starting as Black and mobile layout. Training makes no network requests after engine initialization. It then uses a test-only Worker replacement injected by Playwright for deterministic engine replies, 10-ply completion, incorrect moves, hints, failures/retries, rapid clicks, cancellation, tab suspension, initialization failure, checkmate, draw, and underpromotion. Production code contains no mock-engine switch. Screenshots are saved under `/private/tmp/openreps-*.png`.

Unit tests cover UCI commands and parsing, settings, request serialization, stale IDs, aborts, stop/drain, timeouts, worker failures, legality, promotion, castling, en passant, and game-over rules. The existing conceptual and visual hint unit tests remain.

## Benchmark snapshot · December 13, 2026

The table compares commit `12ccf44` with the bundled opening book and IndexedDB. Both production builds used webpack on localhost in headless Chrome 158. Each row shows the median of three standard-position runs in fresh browser contexts. The script plays immediately after asking for hints. Timing ends when the final piece positions match the committed board in the DOM. Navigation figures also include automation time before Practice.

| Five full moves | Original | Updated | Speedup |
| --- | ---: | ---: | ---: |
| From Practice, default animations | 10,741 ms | 1,192 ms | 9.0× |
| From Practice, reduced motion | 10,956 ms | 151 ms | 72.6× |
| From navigation, default animations | 10,907 ms | 1,274 ms | 8.6× |
| From navigation, reduced motion | 11,170 ms | 239 ms | 46.7× |

Standard sessions used zero live searches, down from ten. A separate trial starting with White kingside castling disabled took 10,391 ms on first use, then 1,200 ms after reload with normal animations and 168 ms with reduced motion. Replaying that same line used zero searches. New branches outside the book still require analysis.

Bundling the trainer and book increased initial modern JavaScript from about 171 KB to 216 KB gzip in local compression tests. The results exclude human thinking time and do not predict production network latency or real phone performance.
