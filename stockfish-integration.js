/*
 * 64Lab - Stockfish integration code; Copyright (C) 2026 Damian Mendoza
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

const DEFAULT_URL = '/engine/stockfish-19-lite-single.js';

// Extracts the short engine name from the UCI `id name` value, e.g. "Stockfish 19".
const SHORT_NAME = /^Stockfish\s+\d+(\.\d+)*/i;

// All durations are in milliseconds.
// Delay before the optional `onSlow` callback fires during initialization.
const SLOW_MS = 10000;
// Maximum time allowed for the engine to complete the UCI handshake.
const LOAD_TIMEOUT = 30000;
// Maximum time to wait for a `readyok` response.
const SYNC_TIMEOUT = 5000;
// Extra time allowed beyond `movetime` before a search is considered hung.
const GO_MARGIN = 5000;

function engineError(code) {
	const error = new Error(code);
	error.code = code;
	return error;
}

// Parses a UCI option declaration, e.g.
// `option name Hash type spin default 16 min 1 max 33554432`.
// Returns null if the line does not match the expected format.
function parseOption(line) {
	const name = /^option name (.+?) type /.exec(line);
	const type = /\stype (\w+)/.exec(line);
	if (!name || !type) return null;
	const def = /\sdefault (.*?)(?=\s(?:min|max|var)\s|$)/.exec(line);
	const min = /\smin (-?\d+)/.exec(line);
	const max = /\smax (-?\d+)/.exec(line);
	return {
		name: name[1],
		type: type[1],
		default: def ? def[1] : '',
		min: min ? Number(min[1]) : null,
		max: max ? Number(max[1]) : null
	};
}

// Parses a UCI `info` line, e.g.
// `info depth 12 multipv 1 score cp 34 nodes 10234 nps 512000 time 20 pv e2e4 e7e5`.
// Unrecognized tokens are ignored. `pv` consumes the rest of the line.
function parseInfo(line) {
	const tokens = line.split(/\s+/);
	const info = { pv: [] };
	for (let i = 1; i < tokens.length; i++) {
		const key = tokens[i];
		switch (key) {
			case 'depth':
			case 'seldepth':
			case 'multipv':
			case 'nodes':
			case 'nps':
			case 'time':
				info[key] = Number(tokens[++i]);
				break;
			case 'score':
				info.score = { type: tokens[++i], value: Number(tokens[++i]) };
				if (tokens[i + 1] === 'lowerbound' || tokens[i + 1] === 'upperbound') {
					info.score.bound = tokens[++i];
				}
				break;
			case 'pv':
				info.pv = tokens.slice(i + 1);
				i = tokens.length;
				break;
		}
	}
	return info;
}

/**
 * Creates a UCI engine wrapper around a Web Worker.
 *
 * The engine is single-use after a failure: once an error occurs or
 * `terminate()` is called, every subsequent call rejects with the same
 * error code. Create a new instance to recover.
 *
 * Error codes: `engine-load`, `engine-crashed`, `engine-timeout`,
 * `engine-busy`, `engine-terminated`.
 */
export function createEngine({ url = DEFAULT_URL } = {}) {
	let worker = null;
	let listeners = [];
	// Promise of the search in progress. Only one search may run at a time.
	let pendingGo = null;
	let fullName = '';
	let options = [];
	let started = false;
	// Failure code once the engine is unusable, null while healthy. Never cleared.
	let dead = null;

	function send(command) {
		if (worker && !dead) worker.postMessage(command);
	}

	// Subscribes to engine output lines until `handler` returns a value other
	// than `undefined` or `false`, which resolves the promise. A non-zero
	// `timeout` marks the engine as failed and rejects if it elapses first.
	function waitFor(handler, timeout = 0) {
		return new Promise((resolve, reject) => {
			if (dead) {
				reject(engineError(dead));
				return;
			}

			let timer = null;
			const entry = {
				fn: (line) => {
					const done = handler(line);
					if (done !== undefined && done !== false) {
						finish();
						resolve(done);
					}
				},
				reject: (error) => {
					finish();
					reject(error);
				}
			};

			function finish() {
				clearTimeout(timer);
				listeners = listeners.filter((l) => l !== entry);
			}

			if (timeout) {
				timer = setTimeout(() => {
					if (!dead) dead = 'engine-timeout';
					entry.reject(engineError('engine-timeout'));
				}, timeout);
			}

			listeners.push(entry);
		});
	}

	// Dispatches a line to a copy of the listener list, since handlers
	// remove themselves from it while resolving.
	function onLine(line) {
		for (const entry of [...listeners]) entry.fn(line);
	}

	// Marks the engine as unusable and rejects all pending waiters.
	// Only the first failure code is retained.
	function fail(code) {
		if (!dead) dead = code;
		const current = listeners;
		listeners = [];
		for (const entry of current) entry.reject(engineError(dead));
	}

	// Resolves once the engine has processed every previously sent command.
	async function sync() {
		send('isready');
		await waitFor((line) => line === 'readyok', SYNC_TIMEOUT);
	}

	/**
	 * Starts the worker and completes the UCI handshake. Does nothing if
	 * the engine is already initialized. `onSlow` is called if
	 * initialization takes longer than `SLOW_MS`.
	 */
	async function init({ onSlow } = {}) {
		if (worker) return;
		if (dead) throw engineError(dead);

		const slow = setTimeout(() => onSlow?.(), SLOW_MS);
		const giveUp = setTimeout(() => fail('engine-load'), LOAD_TIMEOUT);

		try {
			worker = new Worker(url);
			// Messages are either plain strings or objects carrying the line in
			// `data`, and a single message may contain several lines.
			worker.onmessage = (event) => {
				const data = typeof event.data === 'string' ? event.data : String(event.data?.data ?? '');
				for (const line of data.split('\n')) {
					const trimmed = line.trim();
					if (trimmed) onLine(trimmed);
				}
			};
			worker.onerror = (event) => {
				event.preventDefault?.();
				fail(started ? 'engine-crashed' : 'engine-load');
			};

			const collected = [];
			const ready = waitFor((line) => {
				if (line.startsWith('id name ')) fullName = line.slice(8);
				else if (line.startsWith('option name ')) {
					const option = parseOption(line);
					if (option) collected.push(option);
				} else if (line === 'uciok') return true;
			});
			send('uci');
			await ready;
			options = collected;
			await sync();
			started = true;
		} catch (error) {
			// Timeouts and unexpected errors during startup are reported as load failures.
			if (!dead) dead = 'engine-load';
			throw error?.code && error.code !== 'engine-timeout' ? error : engineError('engine-load');
		} finally {
			clearTimeout(slow);
			clearTimeout(giveUp);
		}
	}

	async function setOption(name, value) {
		send(`setoption name ${name} value ${value}`);
		await sync();
	}

	async function newGame() {
		send('ucinewgame');
		await sync();
	}

	/**
	 * Runs a search and resolves with the best move and the last `info`
	 * line of each principal variation, ordered by `multipv`.
	 *
	 * `moves` are in UCI notation and `movetime` is in milliseconds. If no
	 * limit is given, the search runs to depth 12. Only one search may run
	 * at a time; a concurrent call rejects with `engine-busy`.
	 *
	 * A timeout of `movetime + GO_MARGIN` applies only when `movetime` is
	 * set. Searches limited by `depth` or `nodes` run until they finish or
	 * `stop()` is called.
	 *
	 * @returns {Promise<{ best: string | null, ponder: string | null, info: object[] }>}
	 */
	function go({ fen, moves = [], depth, movetime, nodes, multipv, onInfo } = {}) {
		if (dead) return Promise.reject(engineError(dead));
		if (pendingGo) return Promise.reject(engineError('engine-busy'));

		const run = async () => {
			if (multipv) await setOption('MultiPV', multipv);

			send(`position fen ${fen}${moves.length ? ` moves ${moves.join(' ')}` : ''}`);

			const parts = ['go'];
			if (depth) parts.push('depth', depth);
			if (movetime) parts.push('movetime', movetime);
			if (nodes) parts.push('nodes', nodes);
			if (parts.length === 1) parts.push('depth', 12);

			const timeout = movetime ? movetime + GO_MARGIN : 0;
			const lines = new Map();
			const finished = waitFor((line) => {
				if (line.startsWith('info ') && line.includes(' pv ')) {
					const info = parseInfo(line);
					lines.set(info.multipv ?? 1, info);
					onInfo?.(info);
				} else if (line.startsWith('bestmove')) {
					const [, best, , ponder] = line.split(/\s+/);
					return {
						best: best && best !== '(none)' ? best : null,
						ponder: ponder ?? null,
						info: [...lines.values()].sort((a, b) => (a.multipv ?? 1) - (b.multipv ?? 1))
					};
				}
			}, timeout);
			send(parts.join(' '));
			return finished;
		};

		pendingGo = run().finally(() => {
			pendingGo = null;
		});
		return pendingGo;
	}

	// Asks the engine to end the current search. The pending `go()` then
	// resolves with the best move found so far.
	function stop() {
		if (worker && !dead && pendingGo) send('stop');
	}

	function terminate() {
		fail('engine-terminated');
		worker?.terminate();
		worker = null;
	}

	return {
		init,
		setOption,
		newGame,
		go,
		stop,
		terminate,
		get name() {
			return fullName;
		},
		get displayName() {
			return SHORT_NAME.exec(fullName)?.[0] ?? fullName;
		},
		get options() {
			return options;
		},
		get failure() {
			return dead;
		}
	};
}
