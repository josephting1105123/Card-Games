// Synced from Battleship src/engine/rules.js by tools/sync-engine.mjs. Do not edit. sha256:c1d4e70286936fef31337b5dcd495f23c31f65164a46457af1256872eb8bb2a5
/**
 * Battleship rules engine.
 *
 * Pure and JSON-serialisable: no DOM, no Node APIs, no Math.random. The same
 * file runs on the authoritative server and in the browser. Every function
 * returns new objects instead of mutating its input, and anything that may come
 * from a network client is validated without throwing.
 *
 * Coordinates: x = column 0..9, y = row 0..9, cell index = y * 10 + x.
 */
// No imports on purpose: this file is copied on its own onto the server.
const randInt = (rng, n) => Math.floor(rng() * n);

export const SIZE = 10;

export const FLEET = Object.freeze([
  Object.freeze({ id: 'carrier', name: 'Carrier', length: 5 }),
  Object.freeze({ id: 'battleship', name: 'Battleship', length: 4 }),
  Object.freeze({ id: 'cruiser', name: 'Cruiser', length: 3 }),
  Object.freeze({ id: 'submarine', name: 'Submarine', length: 3 }),
  Object.freeze({ id: 'destroyer', name: 'Destroyer', length: 2 }),
]);

export const Shot = Object.freeze({ NONE: 0, MISS: 1, HIT: 2 });

/** 'A1'..'J10' */
export function cellName(x, y) {
  return String.fromCharCode(65 + x) + (y + 1);
}

function fleetDef(id) {
  return typeof id === 'string' ? FLEET.find((s) => s.id === id) : undefined;
}

/**
 * Cells covered by a placement {id, x, y, dir}.
 * @returns {{x:number,y:number}[]}
 */
export function shipCells(placement) {
  const def = placement && fleetDef(placement.id);
  if (!def) throw new Error('unknown ship');
  const dx = placement.dir === 'v' ? 0 : 1;
  const dy = placement.dir === 'v' ? 1 : 0;
  const cells = [];
  for (let i = 0; i < def.length; i++) {
    cells.push({ x: placement.x + dx * i, y: placement.y + dy * i });
  }
  return cells;
}

/**
 * Read an untrusted fleet exactly once into plain copies, then validate the
 * copies. Never throws: getters, proxies and odd iterators end up in the catch.
 * @returns {{ok:true,fleet:{id:string,x:number,y:number,dir:string}[]}|{ok:false,reason:string}}
 */
function normaliseFleet(placements) {
  const bad = (reason) => ({ ok: false, reason });
  try {
    if (!Array.isArray(placements)) return bad('fleet must be an array');
    const count = placements.length;
    if (count !== FLEET.length) return bad(`fleet needs ${FLEET.length} ships`);
    const fleet = [];
    for (let i = 0; i < count; i++) {
      const p = placements[i];
      if (p === null || typeof p !== 'object' || Array.isArray(p)) return bad('ship must be an object');
      fleet.push({ id: p.id, x: p.x, y: p.y, dir: p.dir });
    }
    const seen = new Set();
    const taken = new Array(SIZE * SIZE).fill(false);
    for (const p of fleet) {
      const def = fleetDef(p.id);
      if (!def) return bad('unknown ship');
      if (seen.has(def.id)) return bad(`duplicate ship: ${def.id}`);
      seen.add(def.id);
      if (!Number.isInteger(p.x) || !Number.isInteger(p.y)) return bad(`bad coordinates: ${def.id}`);
      if (p.dir !== 'h' && p.dir !== 'v') return bad(`bad direction: ${def.id}`);
      const endX = p.x + (p.dir === 'h' ? def.length - 1 : 0);
      const endY = p.y + (p.dir === 'v' ? def.length - 1 : 0);
      if (p.x < 0 || p.y < 0 || endX >= SIZE || endY >= SIZE) return bad(`ship out of bounds: ${def.id}`);
      for (const c of shipCells(p)) {
        const i = c.y * SIZE + c.x;
        if (taken[i]) return bad(`ships overlap at ${cellName(c.x, c.y)}`);
        taken[i] = true;
      }
    }
    return { ok: true, fleet };
  } catch {
    return bad('malformed fleet');
  }
}

/**
 * Check a fleet layout. Never throws, whatever it is given.
 * @returns {{ok:true}|{ok:false,reason:string}}
 */
export function validateFleet(placements) {
  const n = normaliseFleet(placements);
  return n.ok ? { ok: true } : { ok: false, reason: n.reason };
}

const MAX_FLEET_RESTARTS = 1000;

/**
 * Random legal layout, in FLEET order. Deterministic for a given rng. Throws
 * Error('could not place fleet') if a degenerate rng never yields a layout.
 * @param {() => number} rng
 */
export function randomFleet(rng) {
  for (let restart = 0; restart < MAX_FLEET_RESTARTS; restart++) {
    const taken = new Array(SIZE * SIZE).fill(false);
    const placements = [];
    let failed = false;
    for (const def of FLEET) {
      let placed = null;
      for (let attempt = 0; attempt < 200 && !placed; attempt++) {
        const dir = rng() < 0.5 ? 'h' : 'v';
        const maxX = dir === 'h' ? SIZE - def.length : SIZE - 1;
        const maxY = dir === 'v' ? SIZE - def.length : SIZE - 1;
        const p = { id: def.id, x: randInt(rng, maxX + 1), y: randInt(rng, maxY + 1), dir };
        const cells = shipCells(p);
        if (cells.every((c) => !taken[c.y * SIZE + c.x])) {
          for (const c of cells) taken[c.y * SIZE + c.x] = true;
          placed = p;
        }
      }
      if (!placed) { failed = true; break; }
      placements.push(placed);
    }
    if (!failed && validateFleet(placements).ok) return placements;
  }
  throw new Error('could not place fleet');
}

/**
 * @returns {{ships:{id:string,length:number,cells:{x:number,y:number}[],hits:number}[], shots:number[]}}
 */
export function createBoard(placements) {
  const norm = normaliseFleet(placements);
  if (!norm.ok) throw new Error(norm.reason);
  const ships = FLEET.map((def) => {
    const p = norm.fleet.find((q) => q.id === def.id);
    return { id: def.id, length: def.length, cells: shipCells(p), hits: 0 };
  });
  return { ships, shots: new Array(SIZE * SIZE).fill(Shot.NONE) };
}

export function isFleetSunk(board) {
  return board.ships.every((s) => s.hits >= s.length);
}

/**
 * Fire at (x, y). Never mutates the input board.
 * @returns {{board:object, result:'miss'|'hit'|'sunk'|'repeat'|'invalid', shipId:string|null, allSunk:boolean}}
 */
export function fire(board, x, y) {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= SIZE || y >= SIZE) {
    return { board, result: 'invalid', shipId: null, allSunk: isFleetSunk(board) };
  }
  const idx = y * SIZE + x;
  if (board.shots[idx] !== Shot.NONE) {
    return { board, result: 'repeat', shipId: null, allSunk: isFleetSunk(board) };
  }
  const shots = board.shots.slice();
  const target = board.ships.find((s) => s.cells.some((c) => c.x === x && c.y === y));
  if (!target) {
    shots[idx] = Shot.MISS;
    return { board: { ships: board.ships, shots }, result: 'miss', shipId: null, allSunk: false };
  }
  shots[idx] = Shot.HIT;
  const ships = board.ships.map((s) => (s === target ? { ...s, hits: s.hits + 1 } : s));
  const next = { ships, shots };
  const sunk = target.hits + 1 >= target.length;
  // shipId is only revealed when the ship goes down; a plain hit stays anonymous.
  return { board: next, result: sunk ? 'sunk' : 'hit', shipId: sunk ? target.id : null, allSunk: isFleetSunk(next) };
}

/**
 * What the opponent (and the bot) may see: shots, and only sunk ships' cells.
 */
export function publicView(board) {
  return {
    shots: board.shots.slice(),
    sunk: board.ships
      .filter((s) => s.hits >= s.length)
      .map((s) => ({ id: s.id, cells: s.cells.map((c) => ({ x: c.x, y: c.y })) })),
  };
}

/**
 * Two-seat match. Seat s owns boards[s] and shoots at boards[1 - s].
 */
export function createMatch({ fleets, first = 0 } = {}) {
  if (first !== 0 && first !== 1) throw new Error('first must be 0 or 1');
  if (!Array.isArray(fleets)) throw new Error('fleets must be an array');
  return {
    boards: [createBoard(fleets[0]), createBoard(fleets[1])],
    turn: first,
    winner: null,
    shots: 0,
  };
}

/**
 * Immutable. On error the same match reference comes back with error set.
 * @returns {{match:object, result:string|null, shipId:string|null, error:string|null}}
 */
export function shoot(match, seat, x, y) {
  const fail = (error) => ({ match, result: null, shipId: null, error });
  if (match.winner !== null) return fail('game over');
  if (seat !== 0 && seat !== 1) return fail('bad seat');
  if (seat !== match.turn) return fail('not your turn');
  const target = 1 - seat;
  const r = fire(match.boards[target], x, y);
  if (r.result === 'invalid') return fail('bad cell');
  if (r.result === 'repeat') return fail('already fired there');
  const boards = match.boards.slice();
  boards[target] = r.board;
  const next = {
    boards,
    turn: r.allSunk ? match.turn : target,
    winner: r.allSunk ? seat : null,
    shots: match.shots + 1,
  };
  return { match: next, result: r.result, shipId: r.shipId, error: null };
}

function copyShips(board) {
  return board.ships.map((s) => ({
    id: s.id,
    length: s.length,
    cells: s.cells.map((c) => ({ x: c.x, y: c.y })),
    hits: s.hits,
  }));
}

/**
 * What one seat may see. The enemy fleet stays hidden until there is a winner.
 */
export function seatView(match, seat) {
  if (seat !== 0 && seat !== 1) throw new Error('bad seat');
  const own = match.boards[seat];
  const enemyBoard = match.boards[1 - seat];
  const enemy = publicView(enemyBoard);
  if (match.winner !== null) enemy.ships = copyShips(enemyBoard);
  return {
    seat,
    turn: match.turn,
    winner: match.winner,
    own: { ships: copyShips(own), shots: own.shots.slice() },
    enemy,
  };
}
