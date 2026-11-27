# 64lab-stockfish-integration

The code that connects 64Lab to the Stockfish chess engine: it loads a Stockfish.js worker in the browser, sends UCI commands, parses the engine's output and handles failures (timeouts and crashes).

- **File:** `stockfish-integration.js` (the only part of 64Lab published here).
- **Engine used:** Stockfish 19, through [Stockfish.js](https://github.com/nmrugg/stockfish.js) 19.0.1, lite single-threaded build ([release v19.0.1](https://github.com/nmrugg/stockfish.js/releases/tag/v19.0.1)).
- **Not included:** the Stockfish and Stockfish.js code. It is distributed by its authors under the GPL-3.0.

## Usage

The following example demonstrates how to load the integration and run an analysis.

```js
import { createEngine } from './stockfish-integration.js';

const engine = createEngine({ url: '/engine/stockfish-19-lite-single.js' });
await engine.init();

const result = await engine.go({
    fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    depth: 16
});

console.log(engine.displayName); // short engine name
console.log(result.best); // best move in UCI notation

engine.terminate();
```

Errors carry a `code`: `engine-load`, `engine-crashed`, `engine-timeout`, `engine-terminated`, `engine-busy`.

## License

GNU General Public License v3.0 or later. See [LICENSE](LICENSE).

Copyright (C) 2026 Damian Mendoza.
