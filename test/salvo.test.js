import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createAppServer } from '../server/server.js';
import { SalvoHub } from '../server/battleship/hub.js';
import { shipCells } from '../server/battleship/rules.js';
import { ALPHABET } from '../src/net/roomcode.js';

// --- fixtures ---------------------------------------------------------------

/** Five ships on rows `top`..`top + 4`, each starting at column 0. */
function fleetAt(top) {
  return [
    { id: 'carrier', x: 0, y: top, dir: 'h' },
    { id: 'battleship', x: 0, y: top + 1, dir: 'h' },
    { id: 'cruiser', x: 0, y: top + 2, dir: 'h' },
    { id: 'submarine', x: 0, y: top + 3, dir: 'h' },
    { id: 'destroyer', x: 0, y: top + 4, dir: 'h' },
  ];
}
const FLEET_A = fleetAt(0); // seat 0
const FLEET_B = fleetAt(5); // seat 1

const cellsOf = (fleet) => fleet.flatMap((p) => shipCells(p));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(5);
  }
}

// --- unit harness: a hub and fake connections -------------------------------

function fakeConn(id, { ip = '203.0.113.9', ipTrusted = true } = {}) {
  const conn = new EventEmitter();
  conn.id = id;
  conn.data = { ip, ipTrusted };
  conn.sent = [];
  conn.closed = null;
  conn.gone = false;
  conn.sendJson = (message) => conn.sent.push(JSON.parse(JSON.stringify(message)));
  conn.close = (code, reason) => {
    conn.closed ??= { code, reason };
    conn.drop();
  };
  conn.drop = () => {
    if (conn.gone) return;
    conn.gone = true;
    conn.emit('close');
  };
  conn.say = (message) => conn.emit('message', typeof message === 'string' ? message : JSON.stringify(message));
  conn.state = () => conn.sent.findLast((m) => m.t === 'state');
  conn.error = () => conn.sent.findLast((m) => m.t === 'error');
  return conn;
}

function mkHub(t, options = {}) {
  const hub = new SalvoHub({ log: () => {}, pickFirst: () => 0, ...options });
  t.after(() => hub.close());
  return hub;
}

function client(hub, id = 'c') {
  const conn = fakeConn(id);
  hub.attach(conn);
  return conn;
}

/** Two connected players in a room, both in `placing`. Seat 0 created. */
function pair(hub) {
  const a = client(hub, 'a');
  const b = client(hub, 'b');
  a.say({ t: 'create' });
  const code = a.state().code;
  b.say({ t: 'join', code });
  return { a, b, code };
}

/** Two players with both fleets placed, so the phase is `battle`. */
function inBattle(hub) {
  const players = pair(hub);
  players.a.say({ t: 'place', fleet: FLEET_A });
  players.b.say({ t: 'place', fleet: FLEET_B });
  return players;
}

/** Seat 0 sinks seat 1's fleet while seat 1 fires into empty water. Returns the last shot's result. */
function playToTheEnd(a, b) {
  const targets = cellsOf(FLEET_B);
  const water = [];
  for (let y = 9; y >= 8; y--) for (let x = 0; x < 10; x++) water.push({ x, y });
  for (let i = 0; i < targets.length; i++) {
    a.say({ t: 'fire', x: targets[i].x, y: targets[i].y });
    if (i < targets.length - 1) b.say({ t: 'fire', x: water[i].x, y: water[i].y });
  }
}

// --- the synced engine ------------------------------------------------------

test('the synced rules.js body matches the hash in its first line', () => {
  const text = readFileSync(new URL('../server/battleship/rules.js', import.meta.url));
  const newline = text.indexOf(0x0a);
  const header = text.subarray(0, newline).toString('utf8');
  const stamp = /^\/\/ Synced from Battleship src\/engine\/rules\.js by tools\/sync-engine\.mjs\. Do not edit\. sha256:([0-9a-f]{64})$/.exec(header);
  assert.ok(stamp, `unexpected header line: ${header}`);
  assert.equal(createHash('sha256').update(text.subarray(newline + 1)).digest('hex'), stamp[1]);
  assert.ok(!text.includes(0x0d), 'the copy must keep LF line endings');
});

// --- room creation and joining ----------------------------------------------

test('create makes a five-character room and waits for an opponent in seat 0', (t) => {
  const hub = mkHub(t);
  const a = client(hub);
  assert.deepEqual(a.sent[0], { t: 'welcome', v: 1 });
  a.say({ t: 'create' });
  const s = a.state();
  assert.equal(s.code.length, 5);
  assert.ok([...s.code].every((ch) => ALPHABET.includes(ch)));
  assert.equal(s.phase, 'waiting');
  assert.equal(s.seat, 0);
  assert.deepEqual(s.opponent, { present: false, connected: false });
  assert.equal(s.token.length, 24);
  assert.match(s.token, /^[0-9a-f]{24}$/);
  assert.deepEqual(s.placed, [false, false]);
  assert.equal(s.fleet, null);
  assert.equal(s.view, null);
  assert.equal(s.shot, null);
  assert.equal(s.holdUntil, null);
  assert.equal(hub.rooms.size, 1);
});

test('join puts the second player in seat 1, moves both to placing, and gives each their own token', (t) => {
  const hub = mkHub(t);
  const { a, b, code } = pair(hub);
  assert.equal(a.state().phase, 'placing');
  assert.equal(b.state().phase, 'placing');
  assert.equal(b.state().code, code);
  assert.equal(b.state().seat, 1);
  assert.deepEqual(a.state().opponent, { present: true, connected: true });
  assert.deepEqual(b.state().opponent, { present: true, connected: true });
  assert.notEqual(a.state().token, b.state().token);
});

test('join accepts a lower-case code with spaces and dashes', (t) => {
  const hub = mkHub(t);
  const a = client(hub, 'a');
  a.say({ t: 'create' });
  const code = a.state().code;
  const b = client(hub, 'b');
  b.say({ t: 'join', code: ` ${code.slice(0, 2).toLowerCase()}-${code.slice(2).toLowerCase()} ` });
  assert.equal(b.state().phase, 'placing');
});

test('join on an unknown code answers no_room and the fifth miss on one connection closes it with 1008', (t) => {
  const hub = mkHub(t);
  const c = client(hub);
  for (let i = 0; i < 4; i++) {
    c.say({ t: 'join', code: 'ZZZZZ' });
    assert.equal(c.error().code, 'no_room');
  }
  assert.equal(c.closed, null);
  c.say({ t: 'join', code: 'ZZZZZ' });
  assert.equal(c.error().code, 'rate_limited');
  assert.equal(c.closed.code, 1008);
});

test('bad resume tokens and codes count as lookup misses too', (t) => {
  const hub = mkHub(t);
  const a = client(hub, 'a');
  a.say({ t: 'create' });
  const code = a.state().code;
  const c = client(hub, 'c');
  c.say({ t: 'join', code: 'ZZZZZ' });
  c.say({ t: 'resume', code, token: 'nope' });
  assert.equal(c.error().code, 'resume_failed');
  c.say({ t: 'resume', code: 'ZZZZZ', token: 'x' });
  c.say({ t: 'resume', code });
  assert.equal(c.closed, null);
  c.say({ t: 'resume', code, token: 12 });
  assert.equal(c.error().code, 'rate_limited');
  assert.equal(c.closed.code, 1008);
});

test('a full room, even one with a dropped seat held, answers room_full', (t) => {
  const hub = mkHub(t);
  const { b, code } = pair(hub);
  const c = client(hub, 'c');
  c.say({ t: 'join', code });
  assert.equal(c.error().code, 'room_full');
  b.drop();
  const d = client(hub, 'd');
  d.say({ t: 'join', code });
  assert.equal(d.error().code, 'room_full');
  assert.equal(c.data.lookupMisses, undefined, 'a full room is not a missed lookup');
});

test('a room that already started or finished takes no newcomer', (t) => {
  const hub = mkHub(t);
  const { a, b, code } = inBattle(hub);
  b.say({ t: 'leave' });
  assert.equal(a.state().phase, 'over');
  const c = client(hub, 'c');
  c.say({ t: 'join', code });
  assert.equal(c.error().code, 'room_full');
});

test('joining your own room resends the state and changes nothing', (t) => {
  const hub = mkHub(t);
  const { a, b, code } = pair(hub);
  const before = a.state();
  const heard = a.sent.length;
  const bHeard = b.sent.length;
  a.say({ t: 'join', code });
  assert.equal(a.sent.length, heard + 1);
  assert.deepEqual(a.state(), before);
  assert.equal(b.sent.length, bHeard, 'the other seat is not disturbed');
  assert.equal(hub.rooms.size, 1);
});

test('create while in a room leaves the old one first', (t) => {
  const hub = mkHub(t);
  const a = client(hub, 'a');
  a.say({ t: 'create' });
  const first = a.state().code;
  a.say({ t: 'create' });
  const second = a.state().code;
  assert.notEqual(first, second);
  assert.equal(hub.rooms.has(first), false, 'a waiting room dies with its only player');
  assert.equal(hub.rooms.size, 1);
});

test('join while in a room leaves the old one first', (t) => {
  const hub = mkHub(t);
  const { a, b, code } = pair(hub);
  const c = client(hub, 'c');
  c.say({ t: 'create' });
  const other = c.state().code;
  b.say({ t: 'join', code: other });
  assert.equal(b.state().code, other);
  assert.equal(b.state().seat, 1);
  assert.equal(a.state().phase, 'waiting', 'the room b left is back to waiting');
  assert.deepEqual(a.state().opponent, { present: false, connected: false });
  assert.equal(hub.rooms.get(code).seats[1], null);
});

test('create at maxRooms evicts rooms nobody is connected to, otherwise answers server_full', (t) => {
  const hub = mkHub(t, { maxRooms: 2, maxRoomsPerIp: 50 });
  const a = client(hub, 'a');
  const b = client(hub, 'b');
  a.say({ t: 'create' });
  b.say({ t: 'create' });
  assert.equal(hub.rooms.size, 2);
  const c = client(hub, 'c');
  c.say({ t: 'create' });
  assert.equal(c.error().code, 'server_full');
  assert.equal(hub.rooms.size, 2);
  a.drop();
  c.say({ t: 'create' });
  assert.equal(c.state().phase, 'waiting');
  assert.equal(hub.rooms.size, 2, 'a\'s abandoned room made way');
});

test('a refused create does not cost the player the seat they have', (t) => {
  const hub = mkHub(t, { maxRooms: 1 });
  const a = client(hub, 'a');
  a.say({ t: 'create' });
  const code = a.state().code;
  a.say({ t: 'create' });
  assert.equal(a.error().code, 'server_full');
  assert.equal(hub.rooms.has(code), true);
  a.say({ t: 'join', code });
  assert.equal(a.state().code, code);
});

test('the fourth live room from one trusted address is rate_limited; an untrusted address is exempt', (t) => {
  const hub = mkHub(t);
  const players = [];
  for (let i = 0; i < 3; i++) {
    const p = client(hub, `p${i}`);
    p.say({ t: 'create' });
    assert.equal(p.state().phase, 'waiting');
    players.push(p);
  }
  const fourth = client(hub, 'p3');
  fourth.say({ t: 'create' });
  assert.equal(fourth.error().code, 'rate_limited');
  assert.equal(hub.rooms.size, 3);

  const proxied = new SalvoHub({ log: () => {}, maxRoomsPerIp: 1 });
  t.after(() => proxied.close());
  for (let i = 0; i < 4; i++) {
    const conn = fakeConn(`x${i}`, { ipTrusted: false });
    proxied.attach(conn);
    conn.say({ t: 'create' });
    assert.equal(conn.state().phase, 'waiting');
  }
  assert.equal(proxied.rooms.size, 4);
});

test('a player moving rooms does not count the room they leave against the per-address cap', (t) => {
  const hub = mkHub(t, { maxRoomsPerIp: 1 });
  const a = client(hub, 'a');
  a.say({ t: 'create' });
  a.say({ t: 'create' });
  assert.equal(a.state().phase, 'waiting');
  assert.equal(hub.rooms.size, 1);
});

/** A connected client at a chosen address. */
function clientAt(hub, id, ip) {
  const conn = fakeConn(id, { ip });
  hub.attach(conn);
  return conn;
}

test('rooms left behind by closed tabs do not count against the per-address cap', (t) => {
  const hub = mkHub(t);
  for (let i = 0; i < 3; i++) {
    const p = client(hub, `p${i}`);
    p.say({ t: 'create' });
    assert.equal(p.state().phase, 'waiting');
    p.drop();
  }
  const fourth = client(hub, 'p3');
  fourth.say({ t: 'create' });
  assert.equal(fourth.state().phase, 'waiting', 'the address is not locked out by its own leftovers');
  assert.equal(hub.rooms.size, 1, 'the abandoned rooms were reclaimed');
});

test('three rooms with a connected creator still stop a fourth create from that address', (t) => {
  const hub = mkHub(t);
  for (let i = 0; i < 3; i++) client(hub, `p${i}`).say({ t: 'create' });
  const fourth = client(hub, 'p3');
  fourth.say({ t: 'create' });
  assert.equal(fourth.error().code, 'rate_limited');
  assert.equal(hub.rooms.size, 3, 'live rooms are never reclaimed');
});

test('a battle in its hold still counts against the per-address cap and is not reclaimed by create', (t) => {
  const hub = mkHub(t, { maxRoomsPerIp: 1 });
  const { a, b, code } = inBattle(hub);
  a.drop();
  b.drop();
  const c = client(hub, 'c');
  c.say({ t: 'create' });
  assert.equal(c.error().code, 'rate_limited');
  assert.equal(hub.rooms.has(code), true);
  assert.equal(hub.rooms.get(code).phase, 'battle');
});

test('a placing room nobody is connected to is reclaimed by create, one with a connected seat is not', (t) => {
  const hub = mkHub(t, { maxRoomsPerIp: 1 });
  const { a, b, code } = pair(hub);
  // Same address on both seats; b stays connected, so the room is live.
  a.drop();
  const c = client(hub, 'c');
  c.say({ t: 'create' });
  assert.equal(c.error().code, 'rate_limited');
  assert.equal(hub.rooms.has(code), true);
  b.drop();
  c.say({ t: 'create' });
  assert.equal(c.state().phase, 'waiting');
  assert.equal(hub.rooms.has(code), false, 'the placing room nobody holds is gone');
});

test('a room the creator has left still counts against the creator\'s address while anyone holds a seat', (t) => {
  const hub = mkHub(t, { maxRoomsPerIp: 1 });
  const a = clientAt(hub, 'a', '198.51.100.1');
  const b = clientAt(hub, 'b', '198.51.100.2');
  a.say({ t: 'create' });
  const code = a.state().code;
  b.say({ t: 'join', code });
  a.say({ t: 'leave' });
  assert.equal(hub.rooms.has(code), true, 'b stays in the room');
  a.say({ t: 'create' });
  assert.equal(a.error().code, 'rate_limited');
  assert.equal(hub.rooms.size, 1);
});

test('creating again and again with a friend who joins and a creator who leaves is stopped by the per-address cap', (t) => {
  const hub = mkHub(t);
  const a = clientAt(hub, 'a', '11.0.0.1');
  let made = 0;
  for (let i = 0; i < 5; i++) {
    const friend = clientAt(hub, `f${i}`, '11.0.0.2');
    a.sent.length = 0;
    a.say({ t: 'create' });
    if (!a.state()) {
      assert.equal(a.error().code, 'rate_limited');
      continue;
    }
    made += 1;
    friend.say({ t: 'join', code: a.state().code });
    a.say({ t: 'leave' });
  }
  assert.equal(made, 3, 'maxRoomsPerIp rooms, then refused');
  assert.equal(hub.rooms.size, 3);
});

test('creating again without leaving, with a friend holding the other seat, still counts the old room against the cap', (t) => {
  const hub = mkHub(t);
  const a = clientAt(hub, 'a', '11.0.0.1');
  for (let i = 0; i < 3; i++) {
    const friend = clientAt(hub, `g${i}`, '11.0.0.2');
    a.say({ t: 'create' });
    friend.say({ t: 'join', code: a.state().code });
  }
  const code3 = a.state().code;
  a.sent.length = 0;
  a.say({ t: 'create' });
  assert.equal(a.error().code, 'rate_limited');
  assert.equal(hub.rooms.size, 3);
  assert.equal(hub.rooms.get(code3).seats[0]?.connected, true, 'the creator still holds room 3');
});

test('reclaiming one address\'s dropped seat leaves a room that another address still holds', (t) => {
  const hub = mkHub(t);
  const a = clientAt(hub, 'a', '10.0.0.1');
  const b = clientAt(hub, 'b', '10.0.0.2');
  a.say({ t: 'create' });
  const code = a.state().code;
  b.say({ t: 'join', code });
  const token = b.state().token;
  a.say({ t: 'leave' });
  b.drop();
  const a2 = clientAt(hub, 'a2', '10.0.0.1');
  a2.say({ t: 'create' });
  assert.equal(a2.state().phase, 'waiting');
  assert.equal(hub.rooms.has(code), true, 'b\'s room was not deleted under it');
  const b2 = clientAt(hub, 'b2', '10.0.0.2');
  b2.say({ t: 'resume', code, token });
  assert.equal(b2.state().code, code);
});

test('a create the per-address cap refuses evicts nothing, even when the hub is full', (t) => {
  const hub = mkHub(t, { maxRooms: 6, maxRoomsPerIp: 1 });
  const battles = [];
  for (let i = 0; i < 5; i++) {
    const x = clientAt(hub, `x${i}`, `20.0.0.${i}`);
    const y = clientAt(hub, `y${i}`, `21.0.0.${i}`);
    x.say({ t: 'create' });
    const code = x.state().code;
    y.say({ t: 'join', code });
    x.say({ t: 'place', fleet: FLEET_A });
    y.say({ t: 'place', fleet: FLEET_B });
    x.drop();
    y.drop();
    battles.push(code);
  }
  const first = clientAt(hub, 'first', '6.6.6.6');
  first.say({ t: 'create' });
  assert.equal(first.state().phase, 'waiting');
  assert.equal(hub.rooms.size, 6);
  const second = clientAt(hub, 'second', '6.6.6.6');
  second.say({ t: 'create' });
  assert.equal(second.error().code, 'rate_limited');
  assert.ok(battles.every((code) => hub.rooms.has(code)), 'no held battle was evicted for a refused create');
  assert.equal(hub.rooms.size, 6);
});

test('at maxRooms, create evicts only as many idle rooms as it needs, non-battle and oldest first', (t) => {
  const hub = mkHub(t, { maxRooms: 5, maxRoomsPerIp: 50 });
  // Distinct addresses everywhere so the per-address reclaim cannot interfere.
  const battles = [];
  for (let i = 0; i < 3; i++) {
    const x = clientAt(hub, `x${i}`, `198.51.100.${i}`);
    const y = clientAt(hub, `y${i}`, `198.51.101.${i}`);
    x.say({ t: 'create' });
    y.say({ t: 'join', code: x.state().code });
    x.say({ t: 'place', fleet: FLEET_A });
    y.say({ t: 'place', fleet: FLEET_B });
    x.drop();
    y.drop();
    const room = hub.rooms.get(x.state().code);
    assert.equal(room.phase, 'battle');
    // Older than the lobbies below, to show the phase outranks the age.
    room.seats[0].droppedAt = 1 + i;
    room.seats[1].droppedAt = 1 + i;
    battles.push(room.code);
  }
  const lobbies = [];
  for (const [i, droppedAt] of [[0, 600], [1, 500]]) {
    const w = clientAt(hub, `w${i}`, `198.51.102.${i}`);
    w.say({ t: 'create' });
    const room = hub.rooms.get(w.state().code);
    w.drop();
    room.seats[0].droppedAt = droppedAt;
    lobbies.push(room.code);
  }
  assert.equal(hub.rooms.size, 5);

  const n1 = clientAt(hub, 'n1', '198.51.103.1');
  n1.say({ t: 'create' });
  assert.equal(n1.state().phase, 'waiting');
  assert.equal(hub.rooms.size, 5, 'exactly one room made way');
  assert.equal(hub.rooms.has(lobbies[1]), false, 'the oldest idle lobby went');
  assert.equal(hub.rooms.has(lobbies[0]), true);
  assert.ok(battles.every((code) => hub.rooms.has(code)), 'held battles survive while a lobby is idle');

  const n2 = clientAt(hub, 'n2', '198.51.103.2');
  n2.say({ t: 'create' });
  assert.equal(hub.rooms.has(lobbies[0]), false);
  assert.ok(battles.every((code) => hub.rooms.has(code)));

  const n3 = clientAt(hub, 'n3', '198.51.103.3');
  n3.say({ t: 'create' });
  assert.equal(n3.state().phase, 'waiting');
  assert.equal(hub.rooms.size, 5);
  assert.equal(hub.rooms.has(battles[0]), false, 'with no idle lobby left, the longest-held battle goes');
  assert.ok(hub.rooms.has(battles[1]) && hub.rooms.has(battles[2]));
});

// --- placing ----------------------------------------------------------------

test('place rejects an invalid fleet with the validator\'s reason', (t) => {
  const hub = mkHub(t);
  const { a } = pair(hub);
  const overlap = FLEET_A.map((p) => ({ ...p }));
  overlap[1].y = 0;
  a.say({ t: 'place', fleet: overlap });
  assert.equal(a.error().code, 'bad_fleet');
  assert.match(a.error().message, /overlap/);
  const short = FLEET_A.slice(0, 4);
  a.say({ t: 'place', fleet: short });
  assert.equal(a.error().code, 'bad_fleet');
  assert.match(a.error().message, /5 ships/);
  assert.deepEqual(a.state().placed, [false, false]);
});

test('malformed fleets are bad_fleet and never throw', (t) => {
  const hub = mkHub(t);
  const { a } = pair(hub);
  const extra = FLEET_A.map((p) => ({ ...p }));
  extra[2].secret = 1;
  const stringy = FLEET_A.map((p) => ({ ...p }));
  stringy[0].x = '0';
  const proto = JSON.parse('[{"id":"carrier","x":0,"y":0,"dir":"h","__proto__":{"a":1}},1,2,3,4]');
  const malformed = [
    undefined, null, 'fleet', 7, {}, [], [null, null, null, null, null], [[], [], [], [], []],
    extra, stringy, proto, FLEET_A.map((p) => ({ ...p, dir: 'x' })), FLEET_A.map((p) => ({ ...p, id: 'ufo' })),
  ];
  for (const fleet of malformed) {
    a.say({ t: 'place', fleet });
    assert.equal(a.error().code, 'bad_fleet', JSON.stringify(fleet));
  }
  a.say('{"t":"place"}');
  assert.equal(a.error().code, 'bad_fleet');
  assert.deepEqual(a.state().placed, [false, false]);
});

test('place outside placing answers wrong_phase', (t) => {
  const hub = mkHub(t);
  const a = client(hub);
  a.say({ t: 'create' });
  a.say({ t: 'place', fleet: FLEET_A });
  assert.equal(a.error().code, 'wrong_phase');
  const { a: p, b } = inBattle(mkHub(t));
  p.say({ t: 'place', fleet: FLEET_A });
  assert.equal(p.error().code, 'wrong_phase');
  assert.equal(b.error(), undefined);
});

test('a seat may re-place until both have placed, then the battle starts with the picked first player', (t) => {
  for (const first of [0, 1]) {
    const hub = mkHub(t, { pickFirst: () => first });
    const { a, b } = pair(hub);
    a.say({ t: 'place', fleet: FLEET_A });
    assert.deepEqual(a.state().placed, [true, false]);
    assert.deepEqual(b.state().placed, [true, false], 'placed uses absolute seats');
    assert.deepEqual(a.state().fleet, FLEET_A);
    assert.equal(b.state().fleet, null);
    const moved = fleetAt(2);
    a.say({ t: 'place', fleet: moved });
    assert.deepEqual(a.state().fleet, moved);
    assert.equal(a.state().phase, 'placing');
    a.say({ t: 'place', fleet: FLEET_A });
    b.say({ t: 'place', fleet: FLEET_B });
    assert.equal(a.state().phase, 'battle');
    assert.equal(b.state().phase, 'battle');
    assert.equal(a.state().view.turn, first);
    assert.equal(b.state().view.turn, first);
    assert.deepEqual(b.state().fleet, FLEET_B);
    assert.deepEqual(a.state().placed, [true, true]);
  }
});

// --- firing -----------------------------------------------------------------

test('fire out of turn answers not_your_turn', (t) => {
  const hub = mkHub(t);
  const { a, b } = inBattle(hub);
  b.say({ t: 'fire', x: 0, y: 0 });
  assert.equal(b.error().code, 'not_your_turn');
  assert.equal(a.state().log.length, 0);
});

test('fire with a repeat, out-of-grid or non-integer cell answers bad_shot and keeps the turn', (t) => {
  const hub = mkHub(t);
  const { a, b } = inBattle(hub);
  a.say({ t: 'fire', x: 9, y: 9 });
  b.say({ t: 'fire', x: 9, y: 9 });
  a.say({ t: 'fire', x: 9, y: 9 });
  assert.equal(a.error().code, 'bad_shot', 'a repeat on the cell it already tried');
  const bad = [[-1, 0], [0, 10], [10, 0], [1.5, 2], ['1', '2'], [null, null], [undefined, 3], [[], {}]];
  const before = a.state().log.length;
  for (const [x, y] of bad) {
    a.say({ t: 'fire', x, y });
    assert.equal(a.error().code, 'bad_shot', JSON.stringify([x, y]));
  }
  assert.equal(a.state().log.length, before);
  a.say({ t: 'fire', x: 8, y: 9 });
  assert.equal(a.state().log.length, before + 1, 'the same player is still to move');
});

test('fire outside battle answers wrong_phase', (t) => {
  const hub = mkHub(t);
  const { a } = pair(hub);
  a.say({ t: 'fire', x: 0, y: 0 });
  assert.equal(a.error().code, 'wrong_phase');
});

test('a hit passes the turn like a miss, and the shot frame reaches both seats', (t) => {
  const hub = mkHub(t);
  const { a, b } = inBattle(hub);
  a.say({ t: 'fire', x: 0, y: 5 });
  const shot = { by: 0, x: 0, y: 5, result: 'hit' };
  assert.deepEqual(a.state().shot, shot);
  assert.deepEqual(b.state().shot, shot);
  assert.equal(a.state().view.turn, 1);
  a.say({ t: 'fire', x: 1, y: 5 });
  assert.equal(a.error().code, 'not_your_turn');
  b.say({ t: 'fire', x: 9, y: 9 });
  assert.deepEqual(b.state().shot, { by: 1, x: 9, y: 9, result: 'miss' });
  assert.equal(b.state().view.turn, 0);
  assert.deepEqual(a.state().stats, [{ shots: 1, hits: 1 }, { shots: 1, hits: 0 }]);
  assert.deepEqual(a.state().log, [
    { seat: 0, x: 0, y: 5, result: 'hit' },
    { seat: 1, x: 9, y: 9, result: 'miss' },
  ]);
});

test('a sunk ship reports its id, and a resend carries no shot', (t) => {
  const hub = mkHub(t);
  const { a, b, code } = inBattle(hub);
  for (let x = 0; x < 5; x++) {
    a.say({ t: 'fire', x, y: 5 });
    if (x < 4) b.say({ t: 'fire', x: 9 - x, y: 9 });
  }
  const last = a.state();
  assert.equal(last.shot.result, 'sunk');
  assert.equal(last.shot.shipId, 'carrier');
  assert.equal(last.log.at(-1).shipId, 'carrier');
  assert.equal(last.log.filter((e) => 'shipId' in e).length, 1);
  a.say({ t: 'join', code });
  assert.equal(a.state().shot, null);
});

test('the winning shot ends the game and reveals the loser\'s fleet in the loser\'s view', (t) => {
  const hub = mkHub(t);
  const { a, b } = inBattle(hub);
  playToTheEnd(a, b);
  for (const p of [a, b]) {
    const s = p.state();
    assert.equal(s.phase, 'over');
    assert.equal(s.winner, 0);
    assert.equal(s.endReason, 'sunk');
    assert.equal(s.shot.by, 0);
  }
  assert.equal(b.state().view.enemy.ships.length, 5, 'the loser now sees the winner\'s whole fleet');
  assert.equal(a.state().view.enemy.ships.length, 5);
  assert.deepEqual(a.state().stats, [{ shots: 17, hits: 17 }, { shots: 16, hits: 0 }]);
  a.say({ t: 'fire', x: 0, y: 0 });
  assert.equal(a.error().code, 'wrong_phase');
});

test('no state frame shows the opponent\'s ships before the game is over', (t) => {
  const hub = mkHub(t);
  const { a, b } = inBattle(hub);
  playToTheEnd(a, b);
  let sawSunk = false;
  for (const [p, own] of [[a, FLEET_A], [b, FLEET_B]]) {
    for (const s of p.sent.filter((m) => m.t === 'state')) {
      if (s.fleet !== null) assert.deepEqual(s.fleet, own, 'a seat only ever sees its own placements');
      if (!s.view) continue;
      if (s.phase === 'over') {
        assert.equal(s.view.enemy.ships.length, 5);
        continue;
      }
      assert.deepEqual(Object.keys(s.view.enemy).sort(), ['shots', 'sunk']);
      const shown = s.view.enemy.sunk.map((e) => e.id).sort();
      const logged = s.log.filter((e) => e.seat === s.seat && e.result === 'sunk').map((e) => e.shipId).sort();
      assert.deepEqual(shown, logged, 'only ships that were sunk appear');
      if (shown.length) sawSunk = true;
    }
  }
  assert.ok(sawSunk, 'the game sank ships before the end');
});

// --- drops, holds and resume ------------------------------------------------

test('a drop in battle tells the opponent with holdUntil, and resume restores both', (t) => {
  const hub = mkHub(t, { holdMs: 5_000 });
  const { a, b, code } = inBattle(hub);
  const token = b.state().token;
  const before = Date.now();
  b.drop();
  const s = a.state();
  assert.equal(s.phase, 'battle');
  assert.deepEqual(s.opponent, { present: true, connected: false });
  assert.ok(s.holdUntil >= before + 5_000 && s.holdUntil <= Date.now() + 5_000);

  const b2 = client(hub, 'b2');
  b2.say({ t: 'resume', code, token });
  assert.equal(b2.state().seat, 1);
  assert.equal(b2.state().token, token);
  assert.deepEqual(b2.state().fleet, FLEET_B, 'a resumed client can redraw its fleet');
  assert.equal(b2.state().view.seat, 1);
  assert.deepEqual(a.state().opponent, { present: true, connected: true });
  assert.equal(a.state().holdUntil, null);
  assert.equal(a.state().shot, null);
  a.say({ t: 'fire', x: 0, y: 9 });
  b2.say({ t: 'fire', x: 0, y: 9 });
  assert.equal(b2.state().log.length, 2, 'the resumed seat plays on');
});

test('resume replaces a socket that is still open: the old one is closed with 4000 and gets nothing more', (t) => {
  const hub = mkHub(t);
  const { a, b, code } = inBattle(hub);
  const token = b.state().token;
  const b2 = client(hub, 'b2');
  b2.say({ t: 'resume', code, token });
  assert.equal(b.closed.code, 4000);
  assert.equal(b.closed.reason, 'replaced');
  assert.deepEqual(a.state().opponent, { present: true, connected: true }, 'the replaced socket\'s close is not a drop');
  const heard = b.sent.length;
  a.say({ t: 'fire', x: 0, y: 9 });
  assert.equal(b.sent.length, heard);
  assert.equal(b2.state().log.length, 1);
});

test('when the hold in battle runs out, the opponent wins by timeout', async (t) => {
  const hub = mkHub(t, { holdMs: 40, idleMs: 5_000, sweepMs: 5 });
  const { a, b } = inBattle(hub);
  b.drop();
  await until(() => a.state().phase === 'over');
  const s = a.state();
  assert.equal(s.winner, 0);
  assert.equal(s.endReason, 'timeout');
  assert.equal(s.holdUntil, null);
  assert.deepEqual(s.opponent, { present: true, connected: false });
  assert.equal(s.view.enemy.ships.length, 5);
});

test('a seat that dropped while placing gets a fresh hold when the battle starts', (t) => {
  const hub = mkHub(t, { holdMs: 5_000, idleMs: 60_000 });
  const { a, b, code } = pair(hub);
  b.say({ t: 'place', fleet: FLEET_B });
  b.drop();
  // Dropped long ago by the clock: without a restart, the battle's first sweep forfeits it.
  hub.rooms.get(code).seats[1].droppedAt = Date.now() - 60_000;
  const before = Date.now();
  a.say({ t: 'place', fleet: FLEET_A });
  const s = a.state();
  assert.equal(s.phase, 'battle');
  assert.ok(s.holdUntil >= before + 5_000 && s.holdUntil <= Date.now() + 5_000, `holdUntil ${s.holdUntil} is not a fresh hold`);
  hub.sweep(Date.now());
  assert.equal(hub.rooms.get(code).phase, 'battle');
  assert.equal(a.state().phase, 'battle');
});

test('resume inside the hold stops the timeout', async (t) => {
  const hub = mkHub(t, { holdMs: 150, idleMs: 5_000, sweepMs: 5 });
  const { a, b, code } = inBattle(hub);
  const token = b.state().token;
  b.drop();
  const b2 = client(hub, 'b2');
  b2.say({ t: 'resume', code, token });
  await sleep(300);
  assert.equal(a.state().phase, 'battle');
  assert.equal(b2.state().phase, 'battle');
});

test('a dropped seat outside battle is held for idleMs, then freed: a waiting room is deleted', async (t) => {
  const hub = mkHub(t, { idleMs: 40, sweepMs: 5 });
  const a = client(hub);
  a.say({ t: 'create' });
  const code = a.state().code;
  a.drop();
  assert.equal(hub.rooms.has(code), true, 'held at first');
  await until(() => !hub.rooms.has(code));
});

test('a dropped seat in placing returns the room to waiting with the fleets cleared and the same code', async (t) => {
  const hub = mkHub(t, { idleMs: 40, sweepMs: 5 });
  const { a, b, code } = pair(hub);
  a.say({ t: 'place', fleet: FLEET_A });
  b.drop();
  assert.equal(a.state().phase, 'placing');
  assert.deepEqual(a.state().opponent, { present: true, connected: false });
  await until(() => a.state().phase === 'waiting');
  const s = a.state();
  assert.equal(s.code, code);
  assert.deepEqual(s.placed, [false, false]);
  assert.equal(s.fleet, null);
  assert.deepEqual(s.opponent, { present: false, connected: false });
  assert.equal(hub.rooms.has(code), true);
});

test('a dropped seat in over is freed after idleMs and loses its rematch request', async (t) => {
  const hub = mkHub(t, { idleMs: 40, sweepMs: 5 });
  const { a, b } = inBattle(hub);
  playToTheEnd(a, b);
  b.say({ t: 'rematch' });
  assert.deepEqual(a.state().rematch, [false, true]);
  b.drop();
  assert.deepEqual(a.state().rematch, [false, true], 'held, so the request stands');
  await until(() => a.state().opponent.present === false);
  assert.deepEqual(a.state().rematch, [false, false]);
  assert.equal(a.state().phase, 'over');
});

test('a room whose members are all gone is deleted by the sweep', async (t) => {
  const hub = mkHub(t, { idleMs: 60, sweepMs: 5, holdMs: 20 });
  const { a, b, code } = inBattle(hub);
  a.drop();
  b.drop();
  await until(() => !hub.rooms.has(code));
});

// --- leaving ----------------------------------------------------------------

test('leave in battle gives the opponent the win with endReason left and empties the seat', (t) => {
  const hub = mkHub(t);
  const { a, b } = inBattle(hub);
  b.say({ t: 'leave' });
  const s = a.state();
  assert.equal(s.phase, 'over');
  assert.equal(s.winner, 0);
  assert.equal(s.endReason, 'left');
  assert.deepEqual(s.opponent, { present: false, connected: false });
  a.say({ t: 'rematch' });
  assert.equal(a.error().code, 'wrong_phase');
  assert.equal(a.state().phase, 'over');
  b.say({ t: 'fire', x: 0, y: 0 });
  assert.equal(b.error().code, 'wrong_phase', 'the leaver is out of the room');
});

test('leave in waiting deletes the room', (t) => {
  const hub = mkHub(t);
  const solo = client(hub, 'solo');
  solo.say({ t: 'create' });
  solo.say({ t: 'leave' });
  assert.equal(hub.rooms.size, 0);
});

test('leave in placing sends the room back to waiting with the fleets cleared', (t) => {
  const hub = mkHub(t);
  const { a, b, code } = pair(hub);
  a.say({ t: 'place', fleet: FLEET_A });
  b.say({ t: 'leave' });
  const s = a.state();
  assert.equal(s.phase, 'waiting');
  assert.deepEqual(s.placed, [false, false]);
  assert.equal(s.fleet, null);
  assert.deepEqual(s.opponent, { present: false, connected: false });
  assert.equal(s.code, code);
});

test('a room joined again after a placing-phase leave reaches placing with the same code', (t) => {
  const hub = mkHub(t);
  const { a, b, code } = pair(hub);
  a.say({ t: 'leave' });
  assert.equal(b.state().phase, 'waiting');
  const c = client(hub, 'c');
  c.say({ t: 'join', code });
  assert.equal(c.state().phase, 'placing');
  assert.equal(b.state().phase, 'placing');
  assert.notEqual(c.state().seat, b.state().seat);
});

test('leave in over empties the seat, and the last one out deletes the room', (t) => {
  const hub = mkHub(t);
  const { a, b, code } = inBattle(hub);
  playToTheEnd(a, b);
  b.say({ t: 'leave' });
  assert.deepEqual(a.state().opponent, { present: false, connected: false });
  assert.equal(hub.rooms.has(code), true);
  a.say({ t: 'leave' });
  assert.equal(hub.rooms.has(code), false);
});

test('a message from a connection that is not in a room answers wrong_phase', (t) => {
  const hub = mkHub(t);
  const c = client(hub);
  for (const message of [{ t: 'place', fleet: FLEET_A }, { t: 'fire', x: 0, y: 0 }, { t: 'rematch' }, { t: 'leave' }]) {
    c.say(message);
    assert.equal(c.error().code, 'wrong_phase', message.t);
  }
});

// --- rematch ----------------------------------------------------------------

test('a rematch needs both seats, then clears the game and flips who goes first', (t) => {
  const hub = mkHub(t, { pickFirst: () => 0 });
  const { a, b } = inBattle(hub);
  a.say({ t: 'rematch' });
  assert.equal(a.error().code, 'wrong_phase', 'not over yet');
  playToTheEnd(a, b);
  a.say({ t: 'rematch' });
  assert.deepEqual(a.state().rematch, [true, false]);
  assert.deepEqual(b.state().rematch, [true, false]);
  assert.equal(b.state().phase, 'over');
  b.say({ t: 'rematch' });
  for (const p of [a, b]) {
    const s = p.state();
    assert.equal(s.phase, 'placing');
    assert.equal(s.view, null);
    assert.equal(s.fleet, null);
    assert.deepEqual(s.placed, [false, false]);
    assert.deepEqual(s.log, []);
    assert.deepEqual(s.stats, [{ shots: 0, hits: 0 }, { shots: 0, hits: 0 }]);
    assert.deepEqual(s.rematch, [false, false]);
    assert.equal(s.winner, null);
    assert.equal(s.endReason, null);
    assert.equal(s.shot, null);
  }
  a.say({ t: 'place', fleet: FLEET_A });
  b.say({ t: 'place', fleet: FLEET_B });
  assert.equal(a.state().view.turn, 1, 'first flipped from seat 0 to seat 1');
});

// --- protocol hygiene -------------------------------------------------------

test('unknown types, non-objects and bad JSON answer error and never throw out of attach', (t) => {
  const hub = mkHub(t);
  const c = client(hub);
  for (const raw of ['{', 'null', '[]', '5', '"x"', '{"t":5}', '{}', '{"t":"nonsense"}', '']) {
    const heard = c.sent.length;
    assert.doesNotThrow(() => c.say(raw), raw);
    assert.equal(c.sent.length, heard + 1, raw);
    assert.equal(c.error().t, 'error', raw);
  }
});

test('a throw inside the handler becomes an error frame', (t) => {
  const hub = mkHub(t);
  const c = client(hub);
  hub.create = () => { throw new Error('boom'); };
  c.say({ t: 'create' });
  assert.deepEqual(c.error(), { t: 'error', message: 'boom' });
});

test('a sweep only touches rooms that still exist, and close stops it', async (t) => {
  const hub = new SalvoHub({ log: () => {}, idleMs: 10, holdMs: 10, sweepMs: 5, pickFirst: () => 0 });
  const { a, b, code } = inBattle(hub);
  a.drop();
  b.drop();
  hub.rooms.delete(code);
  await sleep(60);
  assert.equal(hub.rooms.size, 0);
  const live = pair(hub);
  hub.close();
  assert.equal(hub.rooms.size, 0);
  live.a.drop();
  live.b.drop();
  await sleep(30);
});

// --- over real sockets ------------------------------------------------------

class Client {
  constructor(url) {
    this.frames = [];
    this.cursor = 0;
    this.closeCode = null;
    this.socket = new WebSocket(url);
    this.socket.addEventListener('message', (event) => this.frames.push(JSON.parse(event.data)));
    this.socket.addEventListener('close', (event) => { this.closeCode = event.code; });
    this.opened = new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve);
      this.socket.addEventListener('error', () => reject(new Error('socket error')));
    });
  }

  send(message) {
    this.socket.send(JSON.stringify(message));
  }

  /** The next unread frame satisfying `match`; earlier unmatched frames stay in `frames`. */
  async next(match, timeoutMs = 3_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let i = this.cursor; i < this.frames.length; i++) {
        if (match(this.frames[i])) {
          this.cursor = i + 1;
          return this.frames[i];
        }
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for a frame');
      await sleep(5);
    }
  }

  state(match = () => true) {
    return this.next((m) => m.t === 'state' && match(m));
  }

  close() {
    this.socket.close();
  }
}

async function startApp(t, options = {}) {
  const app = createAppServer({ public: false, log: () => {}, upgradesPerIp: 1000, maxConnPerIp: 1000, ...options });
  const port = await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  return { app, port, url: `ws://127.0.0.1:${port}/bs` };
}

async function connect(url) {
  const c = new Client(url);
  await c.opened;
  assert.deepEqual(await c.next((m) => m.t === 'welcome'), { t: 'welcome', v: 1 });
  return c;
}

test('over /bs, two sockets play a whole game and no frame leaks the enemy fleet', async (t) => {
  const { port, url } = await startApp(t);
  const a = await connect(url);
  const b = await connect(url);
  a.send({ t: 'create' });
  const created = await a.state();
  assert.equal(created.phase, 'waiting');
  assert.equal(created.seat, 0);
  assert.equal(created.code.length, 5);
  b.send({ t: 'join', code: created.code });
  assert.equal((await b.state()).seat, 1);
  assert.equal((await a.state((m) => m.phase === 'placing')).opponent.connected, true);

  a.send({ t: 'place', fleet: FLEET_A });
  b.send({ t: 'place', fleet: FLEET_B });
  const started = await a.state((m) => m.phase === 'battle');
  await b.state((m) => m.phase === 'battle');
  assert.ok(started.view.turn === 0 || started.view.turn === 1);
  const first = started.view.turn;
  const players = [a, b];
  const targets = [cellsOf(FLEET_B), cellsOf(FLEET_A)];
  // The first shooter hits every cell of the other fleet; the other shoots at empty water.
  const water = [];
  for (const y of first === 0 ? [9, 8] : [0, 1]) for (let x = 0; x < 10; x++) water.push({ x, y });
  for (let i = 0; i < 17; i++) {
    const target = targets[first][i];
    players[first].send({ t: 'fire', x: target.x, y: target.y });
    await players[first].state((m) => m.shot?.by === first && m.shot.x === target.x && m.shot.y === target.y);
    if (i < 16) {
      players[1 - first].send({ t: 'fire', x: water[i].x, y: water[i].y });
      await players[1 - first].state((m) => m.shot?.by === 1 - first && m.shot.x === water[i].x && m.shot.y === water[i].y);
    }
  }
  await until(() => a.frames.some((m) => m.phase === 'over') && b.frames.some((m) => m.phase === 'over'));
  const finalA = a.frames.findLast((m) => m.t === 'state');
  const finalB = b.frames.findLast((m) => m.t === 'state');
  assert.equal(finalA.winner, first);
  assert.equal(finalB.endReason, 'sunk');
  for (const [p, own] of [[a, FLEET_A], [b, FLEET_B]]) {
    for (const s of p.frames.filter((m) => m.t === 'state' && m.view && m.phase !== 'over')) {
      assert.equal('ships' in s.view.enemy, false);
      assert.equal(s.view.own.ships.length, 5);
      assert.deepEqual(s.fleet ?? own, own);
    }
  }
  const info = await (await fetch(`http://127.0.0.1:${port}/api/info`)).json();
  assert.equal(info.salvoRooms, 1);
  assert.equal(info.rooms, 0);
  a.close();
  b.close();
});

test('over /bs, resume on a new socket closes the old one with 4000', async (t) => {
  const { url } = await startApp(t);
  const a = await connect(url);
  a.send({ t: 'create' });
  const created = await a.state();
  const a2 = await connect(url);
  a2.send({ t: 'resume', code: created.code, token: created.token });
  const back = await a2.state();
  assert.equal(back.token, created.token);
  await until(() => a.closeCode === 4000);
  a2.close();
});

test('over /bs, five misses close the socket with 1008', async (t) => {
  const { url } = await startApp(t);
  const c = await connect(url);
  for (let i = 0; i < 5; i++) c.send({ t: 'join', code: 'ZZZZZ' });
  const last = await c.next((m) => m.code === 'rate_limited');
  assert.equal(last.t, 'error');
  await until(() => c.closeCode === 1008);
});

test('Card Games rooms still work on /lan after the change', async (t) => {
  const { port } = await startApp(t);
  const c = new Client(`ws://127.0.0.1:${port}/lan`);
  await c.opened;
  const welcome = await c.next((m) => m.t === 'welcome');
  assert.equal(welcome.v, undefined, 'the Card Games welcome, not the Salvo one');
  c.send({ t: 'create', name: 'Alice' });
  const room = await c.next((m) => m.t === 'room');
  assert.equal(room.room.code.length, 5);
  assert.equal(room.room.seats[0].name, 'Alice');
  c.close();
});

test('an unknown WebSocket path still gets a 400', async (t) => {
  const { port } = await startApp(t);
  const status = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let text = '';
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('close', () => resolve(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? null));
    socket.on('error', reject);
    socket.write([
      'GET /other HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', '', '',
    ].join('\r\n'));
  });
  assert.equal(status, '400');
});

test('a repeated rematch from one seat sends nothing, and the other seat can still accept', (t) => {
  const hub = mkHub(t);
  const { a, b } = inBattle(hub);
  playToTheEnd(a, b);
  a.say({ t: 'rematch' });
  const heard = [a.sent.length, b.sent.length];
  a.say({ t: 'rematch' });
  assert.deepEqual([a.sent.length, b.sent.length], heard);
  b.say({ t: 'rematch' });
  assert.equal(a.state().phase, 'placing');
  assert.equal(b.state().phase, 'placing');
});
