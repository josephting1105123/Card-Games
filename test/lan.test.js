import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { existsSync, readdirSync } from 'node:fs';
import { WsConnection, acceptKey, attachWebSocket } from '../server/ws.js';
import { RoomHub } from '../server/rooms.js';
import { gameAdapter } from '../server/games.js';
import { BIG2_MIN_STACK, BOT_SKILLS, C2S, MAX_MEMBERS, S2C, dealProblem, potForStack, sanitiseSettings } from '../src/net/protocol.js';
import { DEFAULT_ROOM_CURRENCY, SOLO_CURRENCY } from '../src/core/currency.js';
import { ALPHABET, CODE_LENGTH, formatCode, generateCode, parseCode, socketUrlFor } from '../src/net/roomcode.js';
import { legalPlays } from '../src/games/doudizhu/moves.js';
import { legalPlays as bigTwoPlays } from '../src/games/big2/moves.js';

test('the WebSocket accept key follows RFC 6455', () => {
  // The example from the specification.
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('room codes are five characters from the unambiguous alphabet', () => {
  for (let i = 0; i < 200; i++) {
    const code = generateCode();
    assert.equal(code.length, CODE_LENGTH);
    for (const ch of code) assert.ok(ALPHABET.includes(ch), `${ch} is not in the alphabet`);
  }
  assert.equal(ALPHABET.includes('O'), false);
  assert.equal(ALPHABET.includes('I'), false);
  assert.equal(ALPHABET.includes('0'), false);
  assert.equal(ALPHABET.includes('1'), false);
});

test('room codes parse, with or without a host address', () => {
  assert.deepEqual(parseCode('krm7q'), { code: 'KRM7Q', host: null, port: null, valid: true });
  assert.deepEqual(parseCode(' krm 7q '), { code: 'KRM7Q', host: null, port: null, valid: true });
  assert.deepEqual(parseCode('KRM7Q@192.168.1.24'), { code: 'KRM7Q', host: '192.168.1.24', port: 8787, valid: true });
  assert.equal(parseCode('KRM7Q@192.168.1.24:9000').port, 9000);
  assert.equal(parseCode('NOPE').valid, false);
  assert.equal(formatCode('KRM7Q', '192.168.1.24'), 'KRM7Q@192.168.1.24');
  assert.equal(formatCode('KRM7Q', '192.168.1.24', 9000), 'KRM7Q@192.168.1.24:9000');
  assert.equal(formatCode('KRM7Q', null), 'KRM7Q');
});

test('socketUrlFor prefers the address in the code, else the page origin', () => {
  assert.equal(socketUrlFor({ host: '10.0.0.5', port: 8787 }, { protocol: 'http:', host: 'x' }), 'ws://10.0.0.5:8787/lan');
  assert.equal(socketUrlFor({ host: null }, { protocol: 'http:', host: '10.0.0.9:8787' }), 'ws://10.0.0.9:8787/lan');
  assert.equal(socketUrlFor({ host: null }, { protocol: 'https:', host: 'example.com' }), 'wss://example.com/lan');
});

/** A test client over Node's built-in WebSocket. */
class Client {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.inbox = [];
    this.log = []; // every frame received, in order, whether or not anything waited for it
    this.waiters = [];
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      this.log.push(message);
      const waiter = this.waiters.find((w) => w.type === message.t);
      if (waiter) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      } else {
        this.inbox.push(message);
      }
    });
  }

  ready() {
    return this.socket.readyState === 1 ? Promise.resolve() : once(this.socket, 'open');
  }

  send(message) {
    this.socket.send(JSON.stringify(message));
  }

  /** Wait for the next message of a type, checking what already arrived first. */
  next(type, timeoutMs = 4_000) {
    const buffered = this.inbox.findIndex((m) => m.t === type);
    if (buffered >= 0) return Promise.resolve(this.inbox.splice(buffered, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { type, resolve };
      this.waiters.push(waiter);
      setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
          reject(new Error(`timed out waiting for "${type}"`));
        }
      }, timeoutMs).unref();
    });
  }

  /** Drop anything already buffered, so next() waits for a genuinely new message. */
  drain(type) {
    this.inbox = this.inbox.filter((m) => m.t !== type);
  }

  /** Wait for a message of `type` that satisfies `predicate`, skipping earlier ones. */
  async until(type, predicate, timeoutMs = 4_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const message = await this.next(type, Math.max(50, deadline - Date.now()));
      if (predicate(message)) return message;
      if (Date.now() > deadline) throw new Error(`no matching "${type}" arrived`);
    }
  }

  close() {
    this.socket.close();
  }
}

async function startHost() {
  const hub = new RoomHub({ botStepMs: 5, dealGraceMs: 0 });
  const server = createServer((req, res) => res.end('ok'));
  const sockets = attachWebSocket(server, { path: '/lan', onConnection: (conn) => hub.attach(conn) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    url: `ws://127.0.0.1:${port}/lan`,
    stop: () => {
      hub.close();
      sockets.close();
      server.close();
    },
  };
}

test('two clients share a room and play a hand to a settled result', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());

  const alice = new Client(host.url);
  await alice.ready();
  await alice.next(S2C.WELCOME);
  alice.send({ t: 'create', name: 'Alice', settings: { pot: 2_000, startingChips: 20_000, humanSeats: 2, botSkill: 'casual' } });
  const created = await alice.next(S2C.ROOM);
  assert.equal(created.room.settings.pot, 2_000);
  assert.equal(created.room.seats[0].name, 'Alice');
  assert.equal(created.room.settings.currency, DEFAULT_ROOM_CURRENCY,
    'a room the host did not price keeps score in the room default, not chips');
  const code = created.room.code;

  const bob = new Client(host.url);
  await bob.ready();
  await bob.next(S2C.WELCOME);
  bob.send({ t: 'join', code, name: 'Bob' });
  const joined = await bob.next(S2C.ROOM);
  assert.equal(joined.room.seats[1].name, 'Bob');
  assert.equal(joined.room.seats[2].id, null, 'the third seat is left to a bot');

  // Only the host may change the settings or deal.
  bob.send({ t: 'settings', settings: { pot: 999_999 } });
  assert.match((await bob.next(S2C.ERROR)).message, /host/);
  bob.send({ t: 'start' });
  assert.match((await bob.next(S2C.ERROR)).message, /host/);

  alice.send({ t: 'start' });
  const firstView = await alice.next(S2C.VIEW);
  assert.equal(firstView.view.you.hand.length, 17);
  assert.equal(firstView.view.players.length, 3);
  // A seat view must not carry anyone else's cards.
  assert.equal(JSON.stringify(firstView.view).match(/"hand"/g).length, 1);

  const players = { 0: alice, 1: bob };
  const views = { 0: firstView.view, 1: (await bob.next(S2C.VIEW)).view };
  const listen = (seat) => {
    players[seat].socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.t === S2C.VIEW) views[seat] = message.view;
    });
  };
  listen(0);
  listen(1);

  // Drive both human seats with whatever the rules allow, simplest move first.
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the hand never finished')), 20_000);
    for (const seat of [0, 1]) {
      players[seat].socket.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        if (message.t === S2C.RESULT && seat === 0) {
          clearTimeout(timer);
          resolve(message);
        }
      });
    }
    const tick = setInterval(() => {
      for (const seat of [0, 1]) {
        const view = views[seat];
        if (!view) continue;
        if (view.phase === 'bidding' && view.bidding.turn === seat) {
          players[seat].send({ t: 'bid', value: view.bidding.highest < 3 ? view.bidding.highest + 1 : 0 });
        } else if (view.phase === 'playing' && view.turn === seat) {
          const moves = legalPlays(view.you.hand, view.trick?.combo ?? null);
          if (moves.length) players[seat].send({ t: 'play', cards: moves[0].cards.map((c) => c.id) });
          else players[seat].send({ t: 'pass' });
        }
      }
      if (views[0]?.phase === 'finished') clearInterval(tick);
    }, 25);
    timer.unref?.();
  });

  assert.ok(result.rows.length === 3);
  const total = result.rows.reduce((sum, row) => sum + row.delta, 0);
  assert.equal(total, 0, 'chips only move between seats, none are created');
  for (const row of result.rows) assert.ok(row.chips >= 0, 'nobody is left owing chips');
  assert.equal(result.rows.filter((r) => r.won).length, result.result.landlordWon ? 1 : 2);
  alice.close();
  bob.close();
});

test('a bad room code is refused and the table is not disturbed', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());
  const client = new Client(host.url);
  await client.ready();
  await client.next(S2C.WELCOME);
  client.send({ t: 'join', code: 'ZZZZZ', name: 'Nobody' });
  assert.match((await client.next(S2C.ERROR)).message, /no room/);
  client.send({ t: 'nonsense' });
  assert.match((await client.next(S2C.ERROR)).message, /unknown message/);
  client.close();
});

test('a capped hand still conserves chips in a room', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());

  // A big pot against small stacks guarantees the loss caps bite.
  const hub = new RoomHub({ botStepMs: 1, dealGraceMs: 0 });
  const room = {
    code: 'TEST1',
    adapter: gameAdapter('doudizhu'),
    hostId: 'h',
    settings: { pot: 50_000, startingChips: 25_000, baseMultiplier: 2, capFactor: 6, botSkill: 'casual', humanSeats: 1 },
    members: new Map(),
    seats: [null, null, null],
    chips: new Map([['a', 25_000], ['b', 25_000], ['c', 25_000]]),
    phase: 'playing',
    state: {
      players: [{ id: 'a', name: 'A', isBot: false }, { id: 'b', name: 'B', isBot: false }, { id: 'c', name: 'C', isBot: false }],
      result: { landlordWon: true, landlordSeat: 0, multiplier: 6, bombs: 1, bidValue: 3, spring: false, antiSpring: false },
    },
  };
  hub.rooms.set(room.code, room);
  const sent = [];
  room.members.set('a', { id: 'a', name: 'A', seat: 0, connected: true, conn: { send: (text) => sent.push(JSON.parse(text)), sendJson: (v) => sent.push(v) } });

  hub.settle(room);
  hub.close();

  const settlement = sent.find((m) => m.t === S2C.RESULT);
  assert.ok(settlement, 'a result was broadcast');
  const capped = settlement.rows.filter((row) => row.capped);
  assert.ok(capped.length > 0, 'the caps should have bitten at this pot');
  assert.equal(settlement.rows.reduce((sum, row) => sum + row.delta, 0), 0,
    'a capped hand must not mint chips for the winner');
  const startingTotal = 75_000;
  assert.equal(settlement.rows.reduce((sum, row) => sum + row.chips, 0), startingTotal,
    'the chips in the room are the same before and after');
});

/** A finished Dou Di Zhu room hand, settled straight through the adapter. */
function settleRoomHand({ pot, multiplier, landlordWon, stacks }) {
  const players = ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase(), isBot: false }));
  const room = {
    settings: { pot, startingChips: 250, baseMultiplier: 2, capFactor: 100 },
    chips: new Map(players.map((p, i) => [p.id, stacks[i]])),
    state: { players, result: { landlordWon, landlordSeat: 0, multiplier } },
  };
  const { frame } = gameAdapter('doudizhu').settle(room);
  return frame.rows.map((row) => row.delta);
}

test('a room settles zero-sum when the hand ceiling holds the winner down', () => {
  // pot 10 at x64: the landlord may claim 1,000 (the ceiling), the farmers owe 640 each.
  const landlordWins = settleRoomHand({ pot: 10, multiplier: 64, landlordWon: true, stacks: [5_000, 5_000, 5_000] });
  assert.deepEqual(landlordWins, [1_000, -500, -500]);

  // A landlord with a small stack can only pay what the loss cap allows (75 of 100).
  const farmersWin = settleRoomHand({ pot: 10, multiplier: 8, landlordWon: false, stacks: [100, 1_000, 1_000] });
  assert.equal(farmersWin[0], -75);
  assert.equal(farmersWin.reduce((sum, d) => sum + d, 0), 0, 'what the landlord pays is what the farmers split');

  // Odd totals still come out exact.
  const odd = settleRoomHand({ pot: 7, multiplier: 64, landlordWon: true, stacks: [5_000, 5_000, 5_000] });
  assert.equal(odd.reduce((sum, d) => sum + d, 0), 0);
  assert.equal(odd[0], 700);
});

test('a room always counts in silver, whatever the host asks for', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());

  const alice = new Client(host.url);
  await alice.ready();
  await alice.next(S2C.WELCOME);
  alice.send({ t: 'create', name: 'Alice', settings: { currency: 'gold', pot: 5, startingChips: 100, humanSeats: 2 } });
  const created = await alice.next(S2C.ROOM);
  assert.equal(created.room.settings.currency, 'silver', 'an old client asking for gold still gets silver');
  assert.equal(created.room.settings.pot, 5, 'a host may price a room small');
  assert.notEqual(created.room.settings.currency, SOLO_CURRENCY);

  const bob = new Client(host.url);
  await bob.ready();
  await bob.next(S2C.WELCOME);
  bob.send({ t: 'join', code: created.room.code, name: 'Bob' });
  const joined = await bob.next(S2C.ROOM);
  assert.equal(joined.room.settings.currency, 'silver', 'a joiner is told which coins the room counts in');

  bob.drain(S2C.ROOM);
  alice.send({ t: 'settings', settings: { currency: 'gold', baseMultiplier: 5, capFactor: 7 } });
  const changed = await bob.next(S2C.ROOM);
  assert.equal(changed.room.settings.currency, 'silver', 'a settings update cannot switch the coin');
  assert.equal(changed.room.settings.baseMultiplier, 2, 'or the multiplier');
  assert.equal(changed.room.settings.capFactor, 100, 'or the hand ceiling');

  bob.drain(S2C.ROOM);
  alice.send({ t: 'settings', settings: { currency: 'chips' } });
  const refused = await bob.next(S2C.ROOM);
  assert.equal(refused.room.settings.currency, DEFAULT_ROOM_CURRENCY,
    'the single-player purse is not a coin a room can deal in');
  alice.close();
  bob.close();
});

/** The parts of a net.Socket that WsConnection actually touches. */
class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.writable = true;
    this.destroyed = false;
    this.written = [];
  }

  setTimeout() {}
  setNoDelay() {}
  write(chunk, callback) { this.written.push(chunk); callback?.(null); return true; }
  end() { this.destroyed = true; this.writable = false; }
}

test('a client that vanishes does not take the host down with it', () => {
  const socket = new FakeSocket();
  const conn = new WsConnection(socket);
  let closed = false;
  conn.on('close', () => { closed = true; });

  // An EventEmitter with no 'error' listener rethrows, and a reset socket is an
  // everyday event: a phone sleeping, Wi-Fi dropping, a tab being killed.
  assert.doesNotThrow(() => {
    socket.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
  });
  assert.equal(conn.open, false, 'the connection is closed out');
  assert.equal(closed, true, 'and its close is reported so the seat can be handled');
});

test('a reset client keeps its seat held and the room plays on', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());

  const alice = new Client(host.url);
  await alice.ready();
  await alice.next(S2C.WELCOME);
  alice.send({ t: 'create', name: 'Alice', settings: { humanSeats: 2 } });
  const created = await alice.next(S2C.ROOM);

  const bob = new Client(host.url);
  await bob.ready();
  await bob.next(S2C.WELCOME);
  bob.send({ t: 'join', code: created.room.code, name: 'Bob' });
  await bob.next(S2C.ROOM);
  await alice.until(S2C.ROOM, (m) => m.room.seats[1].name === 'Bob');

  bob.close();
  const after = await alice.until(S2C.ROOM, (m) => m.room.seats[1].connected === false);
  assert.equal(after.room.seats[1].name, 'Bob', "Bob's seat is held for him, shown as away");

  // The host is still healthy enough to deal; the held seat plays as a bot.
  alice.send({ t: 'start' });
  const view = await alice.next(S2C.VIEW);
  assert.equal(view.view.you.hand.length, 17);
  assert.equal(view.view.players[1].isBot, true);
  alice.close();
});

/** Answer every VIEW that makes it this seat's turn with the simplest legal move. */
function autopilot(client) {
  let stopped = false;
  const act = (view) => {
    const seat = view.seat;
    if (view.phase === 'bidding' && view.bidding.turn === seat) {
      client.send({ t: 'bid', value: view.bidding.highest < 3 ? view.bidding.highest + 1 : 0 });
    } else if (view.phase === 'playing' && view.turn === seat) {
      const moves = legalPlays(view.you.hand, view.trick?.combo ?? null);
      if (moves.length) client.send({ t: 'play', cards: moves[0].cards.map((c) => c.id) });
      else client.send({ t: 'pass' });
    }
  };
  client.socket.addEventListener('message', (event) => {
    if (stopped) return;
    const message = JSON.parse(event.data);
    if (message.t === S2C.VIEW) act(message.view);
  });
  // The turn may already be sitting on this seat from a view that arrived
  // before the pilot was switched on.
  const latest = client.log.findLast((m) => m.t === S2C.VIEW);
  if (latest) act(latest.view);
  return () => { stopped = true; };
}

async function connect(host) {
  const client = new Client(host.url);
  await client.ready();
  await client.next(S2C.WELCOME);
  return client;
}

test('each member gets their own resume token and nobody sees anyone else\'s', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());

  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice', settings: { humanSeats: 2 } });
  const created = await alice.next(S2C.ROOM);
  assert.equal(typeof created.token, 'string');
  assert.ok(created.token.length >= 16);

  const bob = await connect(host);
  bob.send({ t: 'join', code: created.room.code, name: 'Bob' });
  const joined = await bob.next(S2C.ROOM);
  assert.equal(typeof joined.token, 'string');
  assert.notEqual(joined.token, created.token);
  await alice.until(S2C.ROOM, (m) => m.room.seats[1].name === 'Bob');

  for (const [who, client, token, other] of [
    ['Alice', alice, created.token, joined.token],
    ['Bob', bob, joined.token, created.token],
  ]) {
    const rooms = client.log.filter((m) => m.t === S2C.ROOM);
    assert.ok(rooms.length > 0);
    for (const frame of rooms) assert.equal(frame.token, token, `${who}'s ROOM frames carry ${who}'s token`);
    assert.equal(JSON.stringify(client.log).includes(other), false, `${who} never sees the other token`);
  }
  alice.close();
  bob.close();
});

test('a dropped player resumes mid-hand, takes the seat back from the bot, and the hand settles', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());

  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice', settings: { humanSeats: 2 } });
  const created = await alice.next(S2C.ROOM);
  const code = created.room.code;
  const bob = await connect(host);
  bob.send({ t: 'join', code, name: 'Bob' });
  const joined = await bob.next(S2C.ROOM);
  await alice.until(S2C.ROOM, (m) => m.room.seats[1].name === 'Bob');

  // Alice stays quiet so the hand stalls on her turn while Bob is away.
  alice.send({ t: 'start' });
  await bob.next(S2C.VIEW);
  bob.close();
  const left = await alice.until(S2C.EVENT, (m) => m.kind === 'left');
  assert.equal(left.seat, 1);
  const away = await alice.until(S2C.VIEW, (m) => m.view.players[1].isBot);
  assert.match(away.view.players[1].name, /bot/);

  const back = await connect(host);
  back.send({ t: 'resume', code, token: joined.token });
  const room = await back.next(S2C.ROOM);
  assert.equal(room.you, joined.you, 'the member id survives the new socket');
  assert.equal(room.token, joined.token);
  const view = await back.next(S2C.VIEW);
  assert.equal(view.view.seat, 1);
  assert.equal(view.view.you.hand.length, 17);
  assert.equal(view.view.players[1].isBot, false, 'the seat is human again');
  assert.equal(view.view.players[1].name, 'Bob');
  await alice.until(S2C.EVENT, (m) => m.kind === 'back' && m.seat === 1);

  // The old id must not be needed: the resumed socket can play for the seat.
  autopilot(alice);
  autopilot(back);
  const result = await alice.next(S2C.RESULT, 20_000);
  assert.equal(result.rows[1].isBot, false);
  assert.equal(result.rows[1].name, 'Bob');
  assert.equal(result.rows.reduce((sum, row) => sum + row.delta, 0), 0);
  assert.equal(result.rows.reduce((sum, row) => sum + row.chips, 0), 3 * created.room.settings.startingChips,
    'chips are conserved across the drop and the resume');
  alice.close();
  back.close();
});

test('resuming with a token nobody holds is refused', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());

  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice', settings: { humanSeats: 2 } });
  const created = await alice.next(S2C.ROOM);

  const stranger = await connect(host);
  stranger.send({ t: 'resume', code: created.room.code, token: 'not-a-real-token' });
  const bad = await stranger.next(S2C.ERROR);
  assert.equal(bad.code, 'resume_failed');
  stranger.send({ t: 'resume', code: 'ZZZZZ', token: created.token });
  assert.equal((await stranger.next(S2C.ERROR)).code, 'resume_failed', 'an unknown room fails the same way');
  stranger.send({ t: 'resume', code: created.room.code });
  assert.equal((await stranger.next(S2C.ERROR)).code, 'resume_failed', 'a missing token fails too');
  alice.close();
  stranger.close();
});

test('a newcomer joining mid-hand watches as a spectator and can sit once it ends', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());

  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice', settings: { humanSeats: 3 } });
  const created = await alice.next(S2C.ROOM);
  const code = created.room.code;
  const bob = await connect(host);
  bob.send({ t: 'join', code, name: 'Bob' });
  await bob.next(S2C.ROOM);

  alice.send({ t: 'start' });
  await alice.next(S2C.VIEW);

  const carol = await connect(host);
  carol.send({ t: 'join', code, name: 'Carol' });
  const watching = await carol.next(S2C.ROOM);
  assert.equal(watching.room.phase, 'playing');
  assert.equal(typeof watching.token, 'string');
  assert.deepEqual(watching.room.spectators.map((s) => s.name), ['Carol']);
  assert.equal(watching.room.seats.some((s) => s.name === 'Carol'), false);

  autopilot(alice);
  autopilot(bob);
  await alice.next(S2C.RESULT, 20_000);
  assert.equal(carol.log.some((m) => m.t === S2C.VIEW), false, 'a spectator is never sent a seat\'s view');

  carol.send({ t: 'sit', seat: 2 });
  const seated = await alice.until(S2C.ROOM, (m) => m.room.seats[2].name === 'Carol');
  assert.equal(seated.room.spectators.length, 0);
  alice.close();
  bob.close();
  carol.close();
});

test('a full room gives a dropped member\'s seat to a newcomer, oldest drop first', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());

  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice' });
  const created = await alice.next(S2C.ROOM);
  const code = created.room.code;
  const bob = await connect(host);
  bob.send({ t: 'join', code, name: 'Bob' });
  const joined = await bob.next(S2C.ROOM);
  await alice.until(S2C.ROOM, (m) => m.room.seats[1].name === 'Bob');
  const cara = await connect(host);
  cara.send({ t: 'join', code, name: 'Cara' });
  await cara.next(S2C.ROOM);

  const dave = await connect(host);
  dave.send({ t: 'join', code, name: 'Dave' });
  const watching = await dave.next(S2C.ROOM);
  assert.deepEqual(watching.room.spectators.map((s) => s.name), ['Dave'], 'a full table seats a newcomer as a spectator');

  bob.close();
  await alice.until(S2C.ROOM, (m) => m.room.seats[1].connected === false);
  dave.send({ t: 'join', code, name: 'Dave' });
  const taken = await dave.until(S2C.ROOM, (m) => m.room.seats[1].name === 'Dave');
  assert.equal(taken.room.spectators.length, 0);

  const late = await connect(host);
  late.send({ t: 'resume', code, token: joined.token });
  assert.equal((await late.next(S2C.ERROR)).code, 'resume_failed', 'the evicted seat can no longer be resumed');
  alice.close();
  cara.close();
  dave.close();
  late.close();
});

test('views carry a hand number that goes up on every deal', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());

  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice', settings: { humanSeats: 1 } });
  await alice.next(S2C.ROOM);

  alice.send({ t: 'start' });
  const first = await alice.next(S2C.VIEW);
  assert.equal(first.hand, 1);
  const stop = autopilot(alice);
  await alice.next(S2C.RESULT, 20_000);
  stop();

  alice.send({ t: 'again' });
  const second = await alice.until(S2C.VIEW, (m) => m.hand === 2);
  assert.equal(second.view.you.hand.length, 17);
  alice.close();
});

test('the heartbeat drops a connection that goes silent and keeps one that answers', async (t) => {
  const server = createServer((req, res) => res.end('ok'));
  let silentClosed;
  const dropped = new Promise((resolve) => { silentClosed = resolve; });
  const sockets = attachWebSocket(server, {
    path: '/lan',
    heartbeatMs: 50,
    onConnection: (conn) => { conn.on('close', () => silentClosed(conn)); },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  // A raw socket finishes the upgrade handshake and then says nothing, which is
  // what a phone that went to sleep looks like from the host.
  const raw = net.connect(port, '127.0.0.1');
  raw.on('error', () => {});
  t.after(() => {
    raw.destroy();
    sockets.close();
    server.close();
    server.closeAllConnections?.();
  });
  await once(raw, 'connect');
  raw.write([
    'GET /lan HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
    '\r\n',
  ].join('\r\n'));

  const live = new Client(`ws://127.0.0.1:${port}/lan`);
  t.after(() => live.close());
  await live.ready();

  const started = Date.now();
  const conn = await Promise.race([
    dropped,
    new Promise((_, reject) => setTimeout(() => reject(new Error('the silent connection was never dropped')), 2_000).unref()),
  ]);
  assert.equal(conn.open, false);
  assert.ok(Date.now() - started < 1_500);
  assert.equal(live.socket.readyState, 1, 'a browser that answers pings is left alone');
});

// --- resume/join regressions ---------------------------------------------------

/** startHost, but handing back the hub so a test can inspect rooms and call sweep(). */
async function startHub(options = {}) {
  const hub = new RoomHub({ botStepMs: 5, dealGraceMs: 0, ...options });
  const server = createServer((req, res) => res.end('ok'));
  const sockets = attachWebSocket(server, { path: '/lan', onConnection: (conn) => hub.attach(conn) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    hub,
    url: `ws://127.0.0.1:${port}/lan`,
    stop: () => {
      hub.close();
      sockets.close();
      server.close();
      server.closeAllConnections?.();
    },
  };
}

async function waitFor(condition, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('the condition never became true');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Alice creates a room for two humans and Bob joins it. */
async function twoPlayerRoom(host, settings = {}) {
  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice', settings: { humanSeats: 2, ...settings } });
  const created = await alice.next(S2C.ROOM);
  const bob = await connect(host);
  bob.send({ t: 'join', code: created.room.code, name: 'Bob' });
  const joined = await bob.next(S2C.ROOM);
  await alice.until(S2C.ROOM, (m) => m.room.seats[1].name === 'Bob');
  return { alice, bob, created, joined, code: created.room.code, room: host.hub.rooms.get(created.room.code) };
}

test('the host who dropped first can take the room back when its successor drops too', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob, created, joined, code, room } = await twoPlayerRoom(host);

  alice.close();
  await bob.until(S2C.ROOM, (m) => m.room.hostId === joined.you);
  bob.close();
  await waitFor(() => !room.members.get(joined.you).connected);
  assert.equal(room.hostId, joined.you, 'the host stays on the last member while nobody is connected');

  const back = await connect(host);
  back.send({ t: 'resume', code, token: created.token });
  const resumed = await back.next(S2C.ROOM);
  assert.equal(resumed.room.hostId, created.you, 'the first one back is the host, not the absent successor');
  back.send({ t: 'start' });
  assert.equal((await back.next(S2C.VIEW)).view.you.hand.length, 17);
  back.close();
});

test('a host seat deleted by an explicit leave passes to the held member, who can then deal', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob, joined, code, room } = await twoPlayerRoom(host);

  bob.close();
  await alice.until(S2C.ROOM, (m) => m.room.seats[1].connected === false);
  alice.send({ t: 'leave' });
  await waitFor(() => room.members.size === 1);
  assert.equal(room.hostId, joined.you, 'hostId never names a deleted member');

  const back = await connect(host);
  back.send({ t: 'resume', code, token: joined.token });
  assert.equal((await back.next(S2C.ROOM)).room.hostId, joined.you);
  back.send({ t: 'start' });
  assert.equal((await back.next(S2C.VIEW)).view.you.hand.length, 17);
  alice.close();
  back.close();
});

test('a held seat expires after the TTL, keeping its chips for a rejoin under the same name', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob, joined, code, room } = await twoPlayerRoom(host);
  room.chips.set(joined.you, 12_345);

  bob.close();
  await alice.until(S2C.ROOM, (m) => m.room.seats[1].connected === false);
  host.hub.sweep();
  assert.equal(room.members.size, 2, 'inside the TTL the seat is still held');

  host.hub.options.heldSeatTtlMs = 20;
  await sleep(50);
  host.hub.sweep();
  const gone = await alice.until(S2C.ROOM, (m) => m.room.seats[1].name === null);
  assert.equal(gone.room.seats[1].id, null);
  assert.equal(room.members.size, 1);

  const late = await connect(host);
  late.send({ t: 'resume', code, token: joined.token });
  assert.equal((await late.next(S2C.ERROR)).code, 'resume_failed', 'an expired seat cannot be resumed');

  late.send({ t: 'join', code, name: 'bob' });
  const back = await late.next(S2C.ROOM);
  assert.equal(back.room.seats[1].chips, 12_345, 'the stack comes back, matched on the name without case');
  alice.close();
  late.close();
});

test('leaving between hands and rejoining under the same name returns the same chips', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob, created, code, room } = await twoPlayerRoom(host);
  const start = created.room.settings.startingChips;

  alice.send({ t: 'start' });
  const stops = [autopilot(alice), autopilot(bob)];
  const result = await alice.next(S2C.RESULT, 20_000);
  for (const stop of stops) stop();
  const kept = result.rows[1].chips;
  assert.notEqual(kept, start, 'the hand moved Bob\'s stack, so the check below means something');

  bob.send({ t: 'leave' });
  await waitFor(() => room.members.size === 1);
  assert.equal(room.departed.get('bob'), kept);
  bob.drain(S2C.ROOM);
  bob.send({ t: 'join', code, name: 'Bob' });
  const back = await bob.next(S2C.ROOM);
  assert.equal(back.room.seats[1].chips, kept);
  assert.equal(room.departed.size, 0, 'the stashed stack is used once');
  assert.equal([...room.chips.values()].reduce((a, b) => a + b, 0), 3 * start, 'no chips minted or wiped');
  alice.close();
  bob.close();
});

test('leaving mid-hand files the settled purse under the leaver\'s name', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob, joined, created, code, room } = await twoPlayerRoom(host);
  const start = created.room.settings.startingChips;

  alice.send({ t: 'start' });
  await bob.next(S2C.VIEW);
  bob.send({ t: 'leave' });
  autopilot(alice);
  const result = await alice.next(S2C.RESULT, 20_000);
  const kept = result.rows[1].chips;
  assert.equal(room.departed.get('bob'), kept);
  assert.equal(room.chips.has(joined.you), false, 'nothing is left keyed by the old member id');
  assert.equal([...room.chips.values()].reduce((a, b) => a + b, 0) + kept, 3 * start);

  bob.drain(S2C.ROOM);
  bob.send({ t: 'join', code, name: 'Bob' });
  assert.equal((await bob.next(S2C.ROOM)).room.seats[1].chips, kept);
  alice.close();
  bob.close();
});

test('a drop and resume inside the deal grace does not let the bots start early', async (t) => {
  const host = await startHub({ botStepMs: 20, dealGraceMs: 400 });
  t.after(() => host.stop());
  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice', settings: { humanSeats: 1 } });
  const created = await alice.next(S2C.ROOM);
  const room = host.hub.rooms.get(created.room.code);

  // The first bidder is random; redeal until a bot is first so the timer under test exists.
  let dealtAt;
  do {
    host.hub.deal(room);
    dealtAt = Date.now();
  } while (!room.state.players[room.state.bidding.turn].isBot);

  alice.close();
  await waitFor(() => !room.members.get(created.you).connected);
  const back = await connect(host);
  back.send({ t: 'resume', code: created.room.code, token: created.token });
  await back.next(S2C.ROOM);
  assert.ok(Date.now() - dealtAt < 300, 'the resume landed inside the grace, or this test proves nothing');

  await waitFor(() => room.state.bidding.calls.length > 0, 2_000);
  assert.ok(Date.now() - dealtAt >= 380, `the first bot acted ${Date.now() - dealtAt}ms after the deal`);
  back.close();
});

test('a socket closed as replaced is destroyed even if the peer never answers', async (t) => {
  const server = createServer((req, res) => res.end('ok'));
  let gotConn;
  const connected = new Promise((resolve) => { gotConn = resolve; });
  const sockets = attachWebSocket(server, { path: '/lan', onConnection: (conn) => gotConn(conn) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  const raw = net.connect(port, '127.0.0.1');
  raw.on('error', () => {});
  t.after(() => {
    raw.destroy();
    sockets.close();
    server.close();
    server.closeAllConnections?.();
  });
  await once(raw, 'connect');
  // Never read from `raw`: its end of the socket then never sends the FIN that
  // end() on the host side waits for, which is a half-dead peer.
  raw.pause();
  raw.write([
    'GET /lan HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
    '\r\n',
  ].join('\r\n'));
  const conn = await connected;

  conn.close(4000, 'replaced');
  assert.equal(conn.open, false);
  await sleep(1_300);
  assert.equal(conn.socket.destroyed, true, 'the fd is released without waiting for the peer');
});

test('a newcomer resuming after a hand does not get the previous holder\'s hand or result', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob, created, code } = await twoPlayerRoom(host);

  alice.send({ t: 'start' });
  const stops = [autopilot(alice), autopilot(bob)];
  await alice.next(S2C.RESULT, 20_000);
  for (const stop of stops) stop();

  // Joining takes a free seat first, so fill the third to make Dave take Bob's.
  const cara = await connect(host);
  cara.send({ t: 'join', code, name: 'Cara' });
  await cara.next(S2C.ROOM);
  bob.close();
  await alice.until(S2C.ROOM, (m) => m.room.seats[1].connected === false);
  const dave = await connect(host);
  dave.send({ t: 'join', code, name: 'Dave' });
  const joined = await dave.next(S2C.ROOM);
  assert.equal(joined.room.seats[1].name, 'Dave', 'Dave took the dropped seat');
  dave.close();
  await alice.until(S2C.ROOM, (m) => m.room.seats[1].name === 'Dave' && m.room.seats[1].connected === false);

  const back = await connect(host);
  back.send({ t: 'resume', code, token: joined.token });
  assert.equal((await back.next(S2C.ROOM)).room.phase, 'finished');
  await sleep(150);
  assert.equal(back.log.some((m) => m.t === S2C.VIEW), false, 'no view of Bob\'s cards');
  assert.equal(back.log.some((m) => m.t === S2C.RESULT), false, 'no result row for a hand Dave did not play');

  // Control: someone who did play still gets both.
  const again = await connect(host);
  again.send({ t: 'resume', code, token: created.token });
  await again.next(S2C.VIEW);
  await again.next(S2C.RESULT);
  alice.close();
  cara.close();
  back.close();
  again.close();
});

test('joining the full room you already sit in swaps your seat instead of being refused', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob, code } = await twoPlayerRoom(host);

  bob.drain(S2C.ROOM);
  bob.send({ t: 'join', code, name: 'Bob' });
  const again = await bob.next(S2C.ROOM);
  assert.equal(again.room.seats[1].name, 'Bob');
  assert.equal(again.room.seats[1].connected, true);
  assert.equal(bob.log.some((m) => m.t === S2C.ERROR), false);
  alice.close();
  bob.close();
});

// --- Big Two and hosting ------------------------------------------------------

/** Like autopilot(), for Big Two: lead or beat with the first legal play, else pass. */
function big2Autopilot(client) {
  let stopped = false;
  const act = (view) => {
    if (view.phase !== 'playing' || view.turn !== view.seat) return;
    const opts = { mustInclude: view.leadMustInclude };
    const moves = bigTwoPlays(view.you.hand, view.trick?.combo ?? null, opts);
    if (moves.length) client.send({ t: 'play', cards: moves[0].cards.map((c) => c.id) });
    else client.send({ t: 'pass' });
  };
  client.socket.addEventListener('message', (event) => {
    if (stopped) return;
    const message = JSON.parse(event.data);
    if (message.t === S2C.VIEW) act(message.view);
  });
  const latest = client.log.findLast((m) => m.t === S2C.VIEW);
  if (latest) act(latest.view);
  return () => { stopped = true; };
}

/** Hold'em autopilot: check when free, otherwise call. */
function holdemAutopilot(client) {
  const act = (view) => {
    if (view.phase === 'finished' || view.turn !== view.seat || !view.legal) return;
    client.send({ t: C2S.HOLDEM_ACT, action: { type: view.legal.canCheck ? 'check' : 'call' } });
  };
  client.socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.t === S2C.VIEW) act(message.view);
  });
  const latest = client.log.findLast((m) => m.t === S2C.VIEW);
  if (latest) act(latest.view);
}

test('a Texas Hold\'em room seats six, plays a hand with four bots, and settles to zero', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob, created } = await twoPlayerRoom(host, { game: 'texas', pot: 100, startingChips: 10_000, botSkill: 'casual' });
  assert.equal(created.room.settings.game, 'texas');
  assert.equal(created.room.seats.length, 6);

  holdemAutopilot(alice);
  holdemAutopilot(bob);
  alice.send({ t: 'start' });
  const result = await alice.next(S2C.RESULT, 60_000);

  assert.equal(result.game, 'texas');
  assert.equal(result.rows.length, 6);
  assert.equal(result.rows.reduce((sum, row) => sum + row.delta, 0), 0);
  assert.equal(result.rows.reduce((sum, row) => sum + row.chips, 0), 6 * 10_000);
  for (const row of result.rows) assert.equal(row.chips, 10_000 + row.delta);
  assert.ok(result.rows.some((row) => row.won), 'someone wins the pot');
  assert.ok(Array.isArray(result.pots) && result.pots.length > 0);

  const views = alice.log.filter((m) => m.t === S2C.VIEW).map((m) => m.view);
  const first = views[0];
  assert.equal(first.players.length, 6);
  assert.equal(first.players[first.seat].hole.length, 2, 'you see your own cards');
  assert.ok(first.players.every((p) => p.seat === first.seat || p.hole === null), 'no one else\'s cards before the showdown');
  assert.equal(views.at(-1).phase, 'finished');
  alice.close();
  bob.close();
});

/** A RoomHub driven without sockets: each fake connection records what it was sent. */
function directHub(options = { botStepMs: 1, dealGraceMs: 0 }) {
  const hub = new RoomHub(options);
  let n = 0;
  const conn = () => {
    const c = {
      id: `d${++n}`, data: {}, sent: [], on() {}, close() {},
      sendJson(m) { c.sent.push(m); c.onmsg?.(m); },
      send(text) { const m = JSON.parse(text); c.sent.push(m); c.onmsg?.(m); },
    };
    return c;
  };
  const finished = (room) => new Promise((resolve) => {
    const timer = setInterval(() => { if (room.phase === 'finished') { clearInterval(timer); resolve(); } }, 2);
  });
  return { hub, conn, finished };
}

test('a Hold\'em member who resumes into a seat dealt to a bot gets no chips from it and no moves', async (t) => {
  const { hub, conn, finished } = directHub();
  t.after(() => hub.close());
  const alice = conn();
  hub.handle(alice, { t: 'create', name: 'Alice', settings: { game: 'texas', pot: 100, startingChips: 10_000, humanSeats: 2 } });
  const room = hub.rooms.get(alice.data.room);
  const bob = conn();
  hub.handle(bob, { t: 'join', code: room.code, name: 'Bob' });
  const bobId = bob.data.member;
  room.chips.set(bobId, 1_000);
  hub.disconnect(bob);
  const calls = (c) => {
    c.onmsg = (m) => {
      const v = m.t === S2C.VIEW ? m.view : null;
      if (!v || v.phase === 'finished' || v.turn !== v.seat || !v.legal) return;
      setTimeout(() => hub.handle(c, { t: C2S.HOLDEM_ACT, action: { type: v.legal.canCheck ? 'check' : 'call' } }), 0);
    };
  };
  calls(alice);
  hub.handle(alice, { t: 'start' });
  assert.equal(room.state.players[1].id, 'bot-1', 'Bob\'s seat was dealt to a bot');
  const bob2 = conn();
  calls(bob2);
  hub.handle(bob2, { t: 'resume', code: room.code, token: room.members.get(bobId).token });
  assert.equal(room.state.players[1].id, 'bot-1', 'the seat stays the house\'s for the hand');
  assert.equal(room.state.players[1].isHuman, false);
  const mid = bob2.sent.filter((m) => m.t === S2C.VIEW).at(-1);
  assert.equal(mid?.view.legal, null, 'a resumed member holds no controls in a bot\'s seat');
  await finished(room);
  assert.equal(room.chips.get(bobId), 1_000, 'Bob\'s purse is untouched');
  const total = [...room.chips.values()].reduce((sum, chips) => sum + chips, 0);
  assert.equal(total, 10_000 + 1_000 + 5 * 10_000, 'no chips are minted or lost');
});

test('a Hold\'em seat taken after the hand does not show that seat\'s mucked cards', async (t) => {
  const { hub, conn, finished } = directHub();
  t.after(() => hub.close());
  let checked = false;
  for (let attempt = 0; attempt < 20 && !checked; attempt++) {
    const alice = conn();
    hub.handle(alice, { t: 'create', name: 'Alice', settings: { game: 'texas', pot: 100, startingChips: 10_000, humanSeats: 1 } });
    const room = hub.rooms.get(alice.data.room);
    alice.onmsg = (m) => {
      const v = m.t === S2C.VIEW ? m.view : null;
      if (!v || v.phase === 'finished' || v.turn !== v.seat || !v.legal) return;
      setTimeout(() => hub.handle(alice, { t: C2S.HOLDEM_ACT, action: { type: 'fold' } }), 0);
    };
    hub.handle(alice, { t: 'start' });
    await finished(room);
    const shown = room.state.result.shown;
    const mucked = room.state.players.find((p) => p.seat !== 0 && !shown.includes(p.seat));
    if (mucked) {
      const carol = conn();
      hub.handle(carol, { t: 'join', code: room.code, name: 'Carol' });
      hub.handle(carol, { t: 'sit', seat: mucked.seat });
      const dave = conn();
      hub.handle(dave, { t: 'join', code: room.code, name: 'Dave' });
      hub.disconnect(dave);
      hub.broadcastViews(room); // any later re-broadcast must skip her too
      assert.equal(carol.data.seat, mucked.seat);
      assert.equal(carol.sent.filter((m) => m.t === S2C.VIEW).length, 0, 'no view of a hand she was not dealt into');
      checked = true;
    }
    hub.handle(alice, { t: 'leave' });
  }
  assert.ok(checked, 'a hand with a mucked seat came up');
});

test('Hold\'em cannot be dealt with fewer than two funded players', () => {
  const seat = (chips) => ({ taken: true, connected: true, chips });
  const settings = { game: 'texas', fillBots: false };
  assert.match(dealProblem(settings, [seat(0), seat(500), seat(0)]), /two players/);
  assert.equal(dealProblem(settings, [seat(10), seat(500)]), null);

  const { hub, conn } = directHub();
  const alice = conn();
  hub.handle(alice, { t: 'create', name: 'Alice', settings: { game: 'texas', fillBots: false } });
  const room = hub.rooms.get(alice.data.room);
  hub.handle(alice, { t: 'start' });
  assert.match(alice.sent.at(-1).message, /two players/);
  assert.equal(room.phase, 'lobby', 'a refusal, not a reset');
  hub.close();
});

test('a Dou Di Zhu hand reveals all three hands in the last view, and not before', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob } = await twoPlayerRoom(host);

  autopilot(alice);
  autopilot(bob);
  alice.send({ t: 'start' });
  await alice.next(S2C.RESULT, 30_000);

  const views = alice.log.filter((m) => m.t === S2C.VIEW).map((m) => m.view);
  const firstFinished = views.findIndex((v) => v.phase === 'finished');
  assert.ok(firstFinished >= 0, 'a finished view arrives before the result');
  assert.equal(views[firstFinished].revealedHands.length, 3, 'every hand is public once the deal ends');
  for (const v of views.slice(0, firstFinished)) {
    assert.equal('revealedHands' in v, false, 'no hand is revealed mid-deal');
  }
  alice.close();
  bob.close();
});

test('a Big Two room seats four, plays a hand with two bots, and conserves chips', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob, created } = await twoPlayerRoom(host, { game: 'big2', pot: 1_000, startingChips: 10_000, botSkill: 'casual' });
  assert.equal(created.room.settings.game, 'big2');
  assert.equal(created.room.seats.length, 4);
  assert.equal('baseMultiplier' in created.room.settings, false, 'Big Two carries no Dou Di Zhu multiplier');

  big2Autopilot(alice);
  big2Autopilot(bob);
  alice.send({ t: 'start' });
  const result = await alice.next(S2C.RESULT, 30_000);

  assert.equal(result.game, 'big2');
  assert.equal(result.rate, 100);
  assert.equal(result.rows.length, 4);
  assert.equal(result.rows.reduce((sum, row) => sum + row.delta, 0), 0);
  assert.equal(result.rows.reduce((sum, row) => sum + row.chips, 0), 4 * 10_000);
  const winner = result.rows[result.winner];
  assert.equal(winner.won, true);
  assert.equal(winner.cardsLeft, 0);
  for (const row of result.rows.filter((r) => !r.won)) {
    assert.equal(row.delta, -row.cardsLeft * 100);
    assert.equal(row.chips, 10_000 + row.delta);
  }
  const final = alice.log.findLast((m) => m.t === S2C.VIEW).view;
  assert.equal(final.phase, 'finished');
  assert.equal(final.revealedHands.length, 4, 'every hand is public once the hand ends');
  alice.close();
  bob.close();
});

test('a Big Two payout is capped at each loser bankroll and the winner gets only what was paid', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob } = await twoPlayerRoom(host, { game: 'big2', pot: 1_000, startingChips: 150, botSkill: 'casual' });
  big2Autopilot(alice);
  big2Autopilot(bob);
  alice.send({ t: 'start' });
  const result = await alice.next(S2C.RESULT, 30_000);
  assert.equal(result.rows.reduce((sum, row) => sum + row.delta, 0), 0);
  assert.equal(result.rows.reduce((sum, row) => sum + row.chips, 0), 4 * 150);
  for (const row of result.rows) assert.ok(row.chips >= 0);
  for (const row of result.rows.filter((r) => !r.won)) {
    assert.ok(row.delta >= -150);
    assert.equal(row.capped, row.cardsLeft * 100 > 150);
  }
  // The deal is random, so every loser can end on one card (100, under the
  // 150 stack); the loop above already pins capped to cardsLeft per row.
  if (result.rows.some((r) => !r.won && r.cardsLeft > 1)) {
    assert.ok(result.rows.some((r) => r.capped), 'with a 150 stack at 100 a card, someone is capped');
  }
  alice.close();
  bob.close();
});

test('Big Two plays and passes are announced before the view that shows them', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob } = await twoPlayerRoom(host, { game: 'big2', botSkill: 'casual' });
  big2Autopilot(alice);
  big2Autopilot(bob);
  alice.send({ t: 'start' });
  await alice.next(S2C.RESULT, 30_000);

  let previous = null;
  let pending = [];
  let plays = 0;
  let passes = 0;
  let resolvedPasses = 0;
  let leads = 0;
  for (const frame of alice.log) {
    if (frame.t === S2C.EVENT && (frame.kind === 'play' || frame.kind === 'pass')) {
      pending.push(frame);
    } else if (frame.t === S2C.VIEW) {
      const { view } = frame;
      const moved = previous ? view.history.length - previous.history.length : 0;
      assert.equal(pending.length, moved, 'one event per move, ahead of the view that carries it');
      if (pending.length) {
        const [event] = pending;
        const last = view.history[view.history.length - 1];
        assert.equal(event.seat, last.seat);
        assert.equal(event.kind, last.action);
        if (event.kind === 'play') {
          plays += 1;
          assert.deepEqual(event.cards.map((c) => c.id), last.combo.cards.map((c) => c.id));
          assert.equal(event.leading, previous.trick === null, 'leading means no trick was standing');
          if (event.leading) leads += 1;
        } else {
          passes += 1;
          assert.equal(event.resolved, view.trick === null, 'resolved means the pass cleared the trick');
          if (event.resolved) resolvedPasses += 1;
        }
      }
      pending = [];
      previous = view;
    }
  }
  assert.ok(plays > 0 && passes > 0 && leads > 0 && resolvedPasses > 0,
    `a whole hand shows plays (${plays}), passes (${passes}), leads (${leads}) and a cleared trick (${resolvedPasses})`);
  alice.close();
  bob.close();
});

test('a bid is refused in a Big Two room', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice } = await twoPlayerRoom(host, { game: 'big2' });
  alice.send({ t: 'start' });
  await alice.next(S2C.VIEW);
  alice.send({ t: 'bid', value: 1 });
  assert.match((await alice.next(S2C.ERROR)).message, /not part of this game/);
  alice.close();
});

test('a room has the seats its game has, and only set_game changes the game', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());

  const big = await connect(host);
  big.send({ t: 'create', name: 'Big', settings: { game: 'big2', humanSeats: 9 } });
  const bigRoom = (await big.next(S2C.ROOM)).room;
  assert.equal(bigRoom.seats.length, 4);
  big.send({ t: 'settings', settings: { game: 'doudizhu', pot: 50 } });
  const updated = (await big.until(S2C.ROOM, (m) => m.room.settings.pot === 50)).room;
  assert.equal(updated.settings.game, 'big2', 'a settings update cannot switch the game');
  assert.equal(updated.seats.length, 4);
  big.send({ t: 'seat_fill', humanSeats: 9 });
  assert.match((await big.next(S2C.ERROR)).message, /unknown message/);
  big.send({ t: 'set_game', game: 'doudizhu' });
  const switched = (await big.until(S2C.ROOM, (m) => m.room.settings.game === 'doudizhu')).room;
  assert.equal(switched.seats.length, 3);
  assert.equal(switched.seats[0].name, 'Big');
  big.send({ t: 'set_game', game: 'poker' });
  assert.match((await big.next(S2C.ERROR)).message, /unknown game/);

  const dou = await connect(host);
  dou.send({ t: 'create', name: 'Dou', settings: { game: 'doudizhu', humanSeats: 9 } });
  const douRoom = (await dou.next(S2C.ROOM)).room;
  assert.equal(douRoom.seats.length, 3);

  const odd = await connect(host);
  odd.send({ t: 'create', name: 'Odd', settings: { game: 'poker' } });
  assert.equal((await odd.next(S2C.ROOM)).room.settings.game, 'doudizhu', 'an unknown game is Dou Di Zhu');
  big.close();
  dou.close();
  odd.close();
});

test('a dropped Big Two player resumes mid-hand and takes the seat back from the bot', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { alice, bob, joined, code } = await twoPlayerRoom(host, { game: 'big2', pot: 1_000, startingChips: 10_000, botSkill: 'casual' });

  // Alice stays quiet so the hand stalls on her turn while Bob is away.
  alice.send({ t: 'start' });
  await bob.next(S2C.VIEW);
  bob.close();
  const left = await alice.until(S2C.EVENT, (m) => m.kind === 'left');
  assert.equal(left.seat, 1);
  const away = await alice.until(S2C.VIEW, (m) => !m.view.players[1].isHuman);
  assert.match(away.view.players[1].name, /bot/);

  const back = await connect(host);
  back.send({ t: 'resume', code, token: joined.token });
  const room = await back.next(S2C.ROOM);
  assert.equal(room.you, joined.you);
  const view = (await back.next(S2C.VIEW)).view;
  assert.equal(view.seat, 1);
  assert.equal(view.players[1].isHuman, true, 'the seat is human again');
  assert.equal(view.players[1].name, 'Bob');
  assert.ok(view.you.hand.length > 0 && view.you.hand.length <= 13);
  await alice.until(S2C.EVENT, (m) => m.kind === 'back' && m.seat === 1);

  big2Autopilot(alice);
  big2Autopilot(back);
  const result = await alice.next(S2C.RESULT, 30_000);
  assert.equal(result.game, 'big2');
  assert.equal(result.rows[1].isBot, false);
  assert.equal(result.rows[1].name, 'Bob');
  assert.equal(result.rows.reduce((sum, row) => sum + row.delta, 0), 0);
  assert.equal(result.rows.reduce((sum, row) => sum + row.chips, 0), 4 * 10_000);
  alice.close();
  back.close();
});

test('a public server hides its LAN address and says so in the welcome', async (t) => {
  const open = await startHub({ public: true, advertisedHost: '192.168.1.5', port: 8787 });
  const lan = await startHub({ advertisedHost: '192.168.1.5', port: 8787 });
  t.after(() => { open.stop(); lan.stop(); });

  const online = new Client(open.url);
  await online.ready();
  const welcome = await online.next(S2C.WELCOME);
  assert.equal(welcome.host, null);
  assert.equal(welcome.public, true);

  const local = new Client(lan.url);
  await local.ready();
  const localWelcome = await local.next(S2C.WELCOME);
  assert.equal(localWelcome.host, '192.168.1.5');
  assert.equal(localWelcome.public, false);
  online.close();
  local.close();
});

test('creating a room at the cap is refused with server_full', async (t) => {
  const host = await startHub({ maxRooms: 1 });
  t.after(() => host.stop());
  const first = await connect(host);
  first.send({ t: 'create', name: 'First' });
  await first.next(S2C.ROOM);

  const second = await connect(host);
  second.send({ t: 'create', name: 'Second' });
  const refused = await second.next(S2C.ERROR);
  assert.equal(refused.code, 'server_full');
  assert.equal(host.hub.rooms.size, 1);

  // Joining an existing room still works at the cap.
  second.send({ t: 'join', code: [...host.hub.rooms.keys()][0], name: 'Second' });
  assert.equal((await second.next(S2C.ROOM)).room.seats[1].name, 'Second');
  first.close();
  second.close();
});

// --- a throw inside a table resets it to its lobby -----------------------------

test('a bot turn that throws returns the room to its lobby, and the next deal works', async (t) => {
  const quiet = console.error;
  console.error = () => {};
  t.after(() => { console.error = quiet; });
  const host = await startHub({ botStepMs: 5 });
  t.after(() => host.stop());
  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice' });
  const created = await alice.next(S2C.ROOM);
  const room = host.hub.rooms.get(created.room.code);
  const real = room.adapter;
  room.adapter = { ...real, isBotTurn: () => true, botTurn: () => { throw new Error('boom'); } };

  alice.send({ t: 'start' });
  const error = await alice.next(S2C.ERROR);
  assert.match(error.message, /reset/);
  assert.equal(room.phase, 'lobby');
  assert.equal(room.state, null);
  assert.equal(room.lastResult, null);

  room.adapter = real;
  alice.drain(S2C.VIEW);
  alice.send({ t: 'start' });
  assert.equal((await alice.next(S2C.VIEW)).view.you.hand.length, 17);
  alice.close();
});

test('a throw after a move is applied resets the room instead of leaving it playing', async (t) => {
  const quiet = console.error;
  console.error = () => {};
  t.after(() => { console.error = quiet; });
  const host = await startHub({ botStepMs: 60_000 });
  t.after(() => host.stop());
  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice' });
  const created = await alice.next(S2C.ROOM);
  const room = host.hub.rooms.get(created.room.code);
  alice.send({ t: 'start' });
  await alice.next(S2C.VIEW);
  assert.equal(room.phase, 'playing');
  alice.drain(S2C.ROOM);

  const real = room.adapter;
  room.adapter = {
    ...real,
    actions: { ...real.actions, [C2S.BID]: () => ({ ok: true }) },
    describeAction: () => [],
    isFinished: () => { throw new Error('after the move'); },
  };
  alice.send({ t: 'bid', bid: 1 });
  await alice.until(S2C.ROOM, (m) => m.room.phase === 'lobby');
  assert.equal(room.phase, 'lobby');
  assert.equal(room.state, null);
  room.adapter = real;
});

test('a deal that throws leaves the room in its lobby', async (t) => {
  const quiet = console.error;
  console.error = () => {};
  t.after(() => { console.error = quiet; });
  const host = await startHub();
  t.after(() => host.stop());
  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice' });
  const created = await alice.next(S2C.ROOM);
  const room = host.hub.rooms.get(created.room.code);
  const real = room.adapter;
  room.adapter = { ...real, createGame: () => { throw new Error('bad deal'); } };
  alice.send({ t: 'start' });
  assert.match((await alice.next(S2C.ERROR)).message, /reset/);
  assert.equal(room.phase, 'lobby');
  room.adapter = real;
  alice.close();
});

// --- switching games and spectators ---------------------------------------------

/** A lobby of `names` (the first is the host), each seated or watching as the server placed them. */
async function roomOf(host, names, settings = {}) {
  const [first, ...rest] = names;
  const clients = {};
  clients[first] = await connect(host);
  clients[first].send({ t: 'create', name: first, settings });
  const created = await clients[first].next(S2C.ROOM);
  const ids = { [first]: created.you };
  for (const name of rest) {
    clients[name] = await connect(host);
    clients[name].send({ t: 'join', code: created.room.code, name });
    ids[name] = (await clients[name].next(S2C.ROOM)).you;
  }
  await clients[first].until(
    S2C.ROOM,
    (m) => m.room.seats.filter((s) => s.id).length + m.room.spectators.length === names.length,
  );
  return { clients, ids, code: created.room.code, room: host.hub.rooms.get(created.room.code) };
}

test('switching Dou Di Zhu to Big Two seats the spectator and keeps every purse', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients, ids, room } = await roomOf(host, ['Alice', 'Bob', 'Carol', 'Dan'], {
    game: 'doudizhu', pot: 100, startingChips: 2_500, humanSeats: 3,
  });
  const { Alice, Bob, Carol, Dan } = clients;
  // Different purses, so "kept" cannot be satisfied by everyone holding the same stack.
  room.chips.set(ids.Alice, 3_100);
  room.chips.set(ids.Bob, 1_900);
  room.chips.set(ids.Carol, 2_500);
  room.chips.set(ids.Dan, 777);
  room.departed.set('eve', 400);

  Alice.send({ t: 'set_game', game: 'big2' });
  const switched = (await Alice.until(S2C.ROOM, (m) => m.room.settings.game === 'big2')).room;
  assert.equal(switched.seats.length, 4);
  assert.deepEqual(switched.seats.map((s) => s.name), ['Alice', 'Bob', 'Carol', 'Dan']);
  assert.deepEqual(switched.seats.map((s) => s.chips), [3_100, 1_900, 2_500, 777]);
  assert.equal(switched.spectators.length, 0);
  assert.equal(switched.settings.pot, potForStack('big2', 2_500));
  assert.equal(switched.settings.startingChips, 2_500);
  assert.equal(switched.phase, 'lobby');
  assert.equal(room.departed.get('eve'), 400, 'a switch leaves the purses of people away alone');

  for (const c of Object.values(clients)) c.drain(S2C.VIEW);
  Alice.send({ t: 'start' });
  for (const c of [Alice, Bob, Carol, Dan]) {
    const view = (await c.next(S2C.VIEW)).view;
    assert.equal(view.players.length, 4);
    assert.equal(view.you.hand.length, 13);
  }
  for (const c of Object.values(clients)) c.close();
});

test('switching Big Two to Dou Di Zhu stands one non-host down and keeps the host seated', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients, ids, room } = await roomOf(host, ['Alice', 'Bob', 'Carol', 'Dan'], { game: 'big2', humanSeats: 4 });
  const { Alice, Dan } = clients;

  Alice.send({ t: 'set_game', game: 'doudizhu' });
  const switched = (await Alice.until(S2C.ROOM, (m) => m.room.settings.game === 'doudizhu')).room;
  assert.equal(switched.seats.length, 3);
  assert.equal(switched.seats[0].name, 'Alice');
  assert.deepEqual(switched.spectators.map((s) => s.name), ['Dan']);
  assert.equal(room.members.get(ids.Dan).seat, null);
  assert.equal(room.members.get(ids.Dan).conn.data.seat, null);

  // Growing back seats Dan again; then put the host in the last seat, where a
  // shrink would drop her if the rule did not protect the host.
  Alice.send({ t: 'set_game', game: 'big2' });
  await Alice.until(S2C.ROOM, (m) => m.room.settings.game === 'big2' && m.room.seats[3].name === 'Dan');
  Dan.send({ t: 'stand' });
  await Alice.until(S2C.ROOM, (m) => m.room.seats[3].name === null);
  Alice.send({ t: 'sit', seat: 3 });
  await Alice.until(S2C.ROOM, (m) => m.room.seats[3].name === 'Alice');
  Dan.send({ t: 'sit', seat: 0 });
  await Alice.until(S2C.ROOM, (m) => m.room.seats[0].name === 'Dan');
  Alice.send({ t: 'set_game', game: 'doudizhu' });
  const hostLast = (await Alice.until(S2C.ROOM, (m) => m.room.settings.game === 'doudizhu')).room;
  assert.deepEqual(hostLast.seats.map((s) => s.name), ['Dan', 'Bob', 'Alice']);
  assert.deepEqual(hostLast.spectators.map((s) => s.name), ['Carol']);
  for (const c of Object.values(clients)) c.close();
});

test('a spectator can sit in a bot seat and a player can stand, but only the host moves others', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients, ids } = await roomOf(host, ['Alice', 'Bob'], { game: 'doudizhu', humanSeats: 1 });
  const { Alice, Bob } = clients;
  // Joining takes a free seat, so Bob stands up to be a spectator.
  Bob.send({ t: 'stand' });
  await Alice.until(S2C.ROOM, (m) => m.room.spectators.length === 1);

  Bob.send({ t: 'sit', seat: 0 });
  assert.match((await Bob.next(S2C.ERROR)).message, /taken/);
  Bob.send({ t: 'sit', seat: 7 });
  assert.match((await Bob.next(S2C.ERROR)).message, /taken/);

  Bob.send({ t: 'sit', seat: 1 });
  const sat = (await Alice.until(S2C.ROOM, (m) => m.room.seats[1].name === 'Bob')).room;
  assert.equal(sat.spectators.length, 0);

  Bob.send({ t: 'stand', id: ids.Alice });
  assert.match((await Bob.next(S2C.ERROR)).message, /only the room host/);

  Bob.send({ t: 'stand' });
  const stood = (await Alice.until(S2C.ROOM, (m) => m.room.seats[1].name === null)).room;
  assert.deepEqual(stood.spectators.map((s) => s.name), ['Bob']);
  assert.equal(stood.seats[1].bot, true);

  Bob.send({ t: 'sit', seat: 2 });
  await Alice.until(S2C.ROOM, (m) => m.room.seats[2].name === 'Bob');
  Alice.send({ t: 'stand', id: ids.Bob });
  await Alice.until(S2C.ROOM, (m) => m.room.seats[2].name === null && m.room.spectators.length === 1);

  Bob.send({ t: 'sit', seat: 1 });
  await Alice.until(S2C.ROOM, (m) => m.room.seats[1].name === 'Bob');
  Alice.send({ t: 'start' });
  await Alice.next(S2C.VIEW);
  Bob.send({ t: 'stand' });
  assert.match((await Bob.next(S2C.ERROR)).message, /wait for the hand to end/);
  Bob.send({ t: 'sit', seat: 2 });
  assert.match((await Bob.next(S2C.ERROR)).message, /wait for the hand to end/);
  for (const c of Object.values(clients)) c.close();
});

test('set_game is the host\'s alone and not while a hand is running', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients } = await roomOf(host, ['Alice', 'Bob'], { game: 'doudizhu', humanSeats: 2 });
  const { Alice, Bob } = clients;

  Bob.send({ t: 'set_game', game: 'big2' });
  assert.match((await Bob.next(S2C.ERROR)).message, /only the room host/);

  Alice.send({ t: 'start' });
  await Alice.next(S2C.VIEW);
  Alice.send({ t: 'set_game', game: 'big2' });
  assert.match((await Alice.next(S2C.ERROR)).message, /finish the hand/);
  Alice.send({ t: 'to_lobby' });
  assert.match((await Alice.next(S2C.ERROR)).message, /finish the hand/);
  for (const c of Object.values(clients)) c.close();
});

test('to_lobby leaves a finished hand and then the game can be changed', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients } = await roomOf(host, ['Alice'], { game: 'doudizhu', humanSeats: 1 });
  const { Alice } = clients;

  autopilot(Alice);
  Alice.send({ t: 'start' });
  await Alice.next(S2C.RESULT, 30_000);
  await Alice.until(S2C.ROOM, (m) => m.room.phase === 'finished');

  Alice.send({ t: 'to_lobby' });
  await Alice.until(S2C.ROOM, (m) => m.room.phase === 'lobby');
  Alice.send({ t: 'set_game', game: 'big2' });
  const switched = (await Alice.until(S2C.ROOM, (m) => m.room.settings.game === 'big2')).room;
  assert.equal(switched.seats.length, 4);
  assert.equal(switched.phase, 'lobby');
  Alice.close();
});

test('a full room never evicts a seated player who dropped mid-hand', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const names = ['Alice', 'Bob', 'Carol', 'S1', 'S2', 'S3', 'S4', 'S5'];
  const { clients, ids, code, room } = await roomOf(host, names, { game: 'doudizhu', humanSeats: 3, startingChips: 2_500, pot: 100 });
  clients.Alice.send({ t: 'start' });
  await clients.Alice.next(S2C.VIEW);

  clients.Carol.close();
  await waitFor(() => !room.members.get(ids.Carol).connected);

  const ninth = await connect(host);
  ninth.send({ t: 'join', code, name: 'Ninth' });
  assert.match((await ninth.next(S2C.ERROR)).message, /full/);
  assert.equal(room.members.has(ids.Carol), true, 'the dropped player keeps their seat');
  assert.equal(room.chips.get(ids.Carol), 2_500, 'and their purse is not stashed under their name');
  assert.equal(room.departed.has('carol'), false);
  ninth.close();
  for (const c of Object.values(clients)) c.close();
});

test('switching to Big Two lifts a stack below its floor and leaves purses alone', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients, room } = await roomOf(host, ['Alice', 'Bob'], { game: 'doudizhu', humanSeats: 2, startingChips: 25, pot: 1 });
  assert.equal(room.settings.startingChips, 25);

  clients.Alice.send({ t: 'set_game', game: 'big2' });
  const switched = (await clients.Alice.until(S2C.ROOM, (m) => m.room.settings.game === 'big2')).room;
  assert.equal(switched.settings.startingChips, BIG2_MIN_STACK);
  assert.equal(switched.settings.pot, potForStack('big2', BIG2_MIN_STACK));
  assert.deepEqual(switched.seats.slice(0, 2).map((s) => s.chips), [25, 25]);
  for (const c of Object.values(clients)) c.close();
});

test('a hand cannot be dealt when nobody is sitting at the table', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients } = await roomOf(host, ['Alice'], { game: 'doudizhu', humanSeats: 1 });
  const { Alice } = clients;

  Alice.send({ t: 'stand' });
  await Alice.until(S2C.ROOM, (m) => m.room.spectators.length === 1);
  Alice.send({ t: 'start' });
  assert.match((await Alice.next(S2C.ERROR)).message, /nobody is sitting/);
  Alice.send({ t: 'again' });
  assert.match((await Alice.next(S2C.ERROR)).message, /nobody is sitting/);
  Alice.close();
});

// --- Malaysian Blackjack -----------------------------------------------------

/** Plays a client's blackjack seat as frames arrive: players hit to 16 then stand, the banker draws to 16 then opens. */
function autoplayBlackjack(client, inspect) {
  client.socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.t !== S2C.VIEW) return;
    const { view } = message;
    inspect?.(view);
    if (view.seat === 0) {
      if (view.you.openable.length) client.send({ t: 'bj_open', seat: view.you.openable[0] });
      else if (view.you.canBankerHit) client.send({ t: 'bj_hit' });
    } else if (view.you.canStand) {
      client.send({ t: 'bj_stand' });
    } else if (view.you.canHit) {
      client.send({ t: 'bj_hit' });
    }
  });
}

const bjSettings = { game: 'blackjack', humanSeats: 2, pot: 10, startingChips: 1_000, botSkill: 'casual' };

function bjPlayers(humanSeats, extra = {}) {
  return Array.from({ length: 5 }, (_, seat) => (humanSeats.includes(seat)
    ? { id: `human-${seat}`, name: `H${seat}`, isBot: false, chips: 500, ...extra }
    : { id: `bot-${seat}`, name: `B${seat}`, isBot: true, chips: 1_000 }));
}

test('a human banker and a human player play blackjack rounds that conserve chips', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients, ids, room } = await roomOf(host, ['Alice', 'Bob'], bjSettings);
  const { Alice, Bob } = clients;
  assert.equal(room.seats.length, 5);
  assert.equal(room.members.get(ids.Alice).seat, 0);
  assert.equal(room.members.get(ids.Bob).seat, 1);

  const leaks = [];
  autoplayBlackjack(Alice, (view) => {
    if (view.phase !== 'players') return;
    for (const seat of view.seats) {
      if (seat && !seat.opened && (seat.cards.some((c) => c !== null) || seat.total !== null)) leaks.push(`banker sees seat ${seat.seat}`);
    }
  });
  autoplayBlackjack(Bob, (view) => {
    if (view.phase === 'players' && (view.banker.cards[1] !== null || view.banker.total !== null)) leaks.push('player sees the banker');
  });

  let previous = null;
  for (let round = 0; round < 6; round++) {
    Alice.send({ t: round === 0 ? 'start' : 'again' });
    const [a, b] = await Promise.all([Alice.next(S2C.RESULT, 8_000), Bob.next(S2C.RESULT, 8_000)]);
    assert.deepEqual(a.rows, b.rows);
    assert.equal(a.game, 'blackjack');
    assert.equal(a.rows.reduce((sum, row) => sum + row.delta, 0), 0, 'a settlement moves chips between seats, never mints them');
    assert.equal(a.rows[0].seat, 0);
    assert.equal(a.rows[0].isBanker, true);
    assert.equal(a.rows[0].isBot, false);
    for (const row of a.rows) {
      assert.equal(row.won, row.delta > 0);
      assert.ok(row.chips >= 0);
    }
    const alice = a.rows.find((row) => row.name === 'Alice');
    const bob = a.rows.find((row) => row.name === 'Bob');
    assert.equal(room.chips.get(ids.Alice), alice.chips);
    assert.equal(room.chips.get(ids.Bob), bob.chips);
    if (previous) {
      assert.equal(alice.chips - alice.delta, previous.alice, 'chips carry from one round to the next');
      assert.equal(bob.chips - bob.delta, previous.bob);
    }
    previous = { alice: alice.chips, bob: bob.chips };
  }
  assert.deepEqual(leaks, []);
  Alice.close();
  Bob.close();
});

test('blackjack views hide the banker\'s hole card from players and unopened hands from the banker', () => {
  const adapter = gameAdapter('blackjack');
  const settings = { pot: 10, startingChips: 1_000 };
  let checked = 0;
  for (let n = 0; n < 40 && checked < 5; n++) {
    const state = adapter.createGame({ seed: `view-${n}`, players: bjPlayers([0, 1], { bet: 20 }), settings });
    if (state.round.phase !== 'players') continue;
    checked += 1;

    const bankerView = adapter.seatView(state, 0);
    for (const seat of bankerView.seats) {
      if (!seat || seat.opened) continue;
      assert.ok(seat.count >= 2);
      assert.equal(seat.cards.length, seat.count);
      assert.ok(seat.cards.every((c) => c === null));
      assert.equal(seat.total, null);
      assert.equal(seat.busted, null);
      assert.equal(seat.special, null);
    }
    assert.equal(bankerView.banker.cards.length, 2);
    assert.ok(bankerView.banker.cards.every((c) => c !== null));

    const playerView = adapter.seatView(state, 1);
    assert.notEqual(playerView.banker.cards[0], null);
    assert.equal(playerView.banker.cards[1], null);
    assert.equal(playerView.banker.count, 2);
    assert.equal(playerView.banker.total, null);
    assert.equal(playerView.banker.special, null);
    assert.ok(playerView.seats[0].cards.every((c) => c !== null), 'a player sees their own cards');

    const wire = JSON.stringify(playerView);
    assert.equal(wire.includes(JSON.stringify(state.round.banker.cards[1])), false, 'the hole card never goes on the wire');
    const bankerWire = JSON.stringify(bankerView);
    for (const p of state.round.players) {
      if (p && !p.opened) for (const card of p.cards) assert.equal(bankerWire.includes(JSON.stringify(card)), false);
    }
    assert.equal(bankerView.you.canBankerHit, false);
    assert.deepEqual(bankerView.you.openable, []);
  }
  assert.ok(checked > 0, 'some seeds leave the round in the players phase');
});

test('blackjack bets are clamped to the table limits and to the purse, and only player seats may bet', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients, ids, room } = await roomOf(host, ['Alice', 'Bob', 'Cara'], { ...bjSettings, startingChips: 250 });
  const { Alice, Bob, Cara } = clients;
  Cara.send({ t: 'stand' });
  await Alice.until(S2C.ROOM, (m) => m.room.spectators.length === 1);
  assert.equal(room.members.get(ids.Cara).seat, null);

  const lobby = host.hub.describe(room);
  assert.equal(lobby.seats[0].bet, null);
  assert.equal(lobby.seats[1].bet, 10, 'an unset bet shows the table minimum');

  Bob.send({ t: 'bj_bet', amount: 5_000 });
  await Alice.until(S2C.ROOM, (m) => m.room.seats[1].bet === 100);
  assert.equal(room.bets.get(ids.Bob), 100);

  Bob.send({ t: 'bj_bet', amount: 1 });
  await Alice.until(S2C.ROOM, (m) => m.room.seats[1].bet === 10);

  room.chips.set(ids.Bob, 40);
  Bob.send({ t: 'bj_bet', amount: 500 });
  await Alice.until(S2C.ROOM, (m) => m.room.seats[1].bet === 40);

  Alice.send({ t: 'bj_bet', amount: 20 });
  assert.match((await Alice.next(S2C.ERROR)).message, /player seat/);
  Cara.send({ t: 'bj_bet', amount: 20 });
  assert.match((await Cara.next(S2C.ERROR)).message, /player seat/);
  Bob.send({ t: 'bj_bet', amount: 'lots' });
  assert.match((await Bob.next(S2C.ERROR)).message, /amount/);
  assert.equal(room.bets.has(ids.Alice), false);
  assert.equal(room.bets.has(ids.Cara), false);

  const adapter = gameAdapter('blackjack');
  const settings = { pot: 10, startingChips: 250 };
  const rich = adapter.createGame({ seed: 'bet', players: bjPlayers([0, 1], { bet: 5_000, chips: 400 }), settings });
  assert.equal(rich.round.players[0].bet, 100, 'the deal caps a stale bet at the table maximum');
  const poor = adapter.createGame({ seed: 'bet', players: bjPlayers([0, 1], { bet: 100, chips: 35 }), settings });
  assert.equal(poor.round.players[0].bet, 35, 'and at the chips the player has');
  const broke = adapter.createGame({ seed: 'bet', players: bjPlayers([0, 1], { bet: 100, chips: 0 }), settings });
  assert.equal(broke.round.players[0], null, 'a player with no chips sits the hand out');

  const solo = await connect(host);
  solo.send({ t: 'create', name: 'Solo', settings: { game: 'doudizhu', humanSeats: 1 } });
  await solo.next(S2C.ROOM);
  solo.send({ t: 'bj_bet', amount: 20 });
  assert.match((await solo.next(S2C.ERROR)).message, /no bets/);
  solo.send({ t: 'bj_hit' });
  assert.match((await solo.next(S2C.ERROR)).message, /not part of this game/);
  for (const c of [Alice, Bob, Cara, solo]) c.close();
});

test('a blackjack room with a bot banker settles hands by itself', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients, ids, room } = await roomOf(host, ['Alice'], { ...bjSettings, humanSeats: 1 });
  const { Alice } = clients;
  Alice.send({ t: 'sit', seat: 2 });
  await Alice.until(S2C.ROOM, (m) => m.room.seats[2].name === 'Alice' && m.room.seats[0].bot);
  autoplayBlackjack(Alice);

  for (let round = 0; round < 4; round++) {
    Alice.send({ t: round === 0 ? 'start' : 'again' });
    const result = await Alice.next(S2C.RESULT, 8_000);
    assert.equal(result.rows.reduce((sum, row) => sum + row.delta, 0), 0);
    assert.equal(result.rows[0].isBanker, true);
    assert.equal(result.rows[0].isBot, true);
    const mine = result.rows.find((row) => row.name === 'Alice');
    assert.equal(mine.seat, 2);
    assert.equal(room.chips.get(ids.Alice), mine.chips);
    for (const row of result.rows.filter((r) => r.isBot)) assert.ok(row.chips >= 0);
  }
  Alice.close();
});

function makeBjRng(seed) {
  let x = seed + 1;
  return () => {
    x = (x * 16807) % 2147483647;
    return x / 2147483647;
  };
}

test('blackjack settlement pays winners pro rata when the banker cannot cover them, and still sums to zero', () => {
  const adapter = gameAdapter('blackjack');
  let capped = 0;
  for (let n = 0; n < 200 && capped < 3; n++) {
    const players = bjPlayers([0, 1], { bet: 100 });
    const chips = new Map(players.map((p) => [p.id, p.isBot ? 30 : 500]));
    chips.set(players[0].id, 20); // a banker who can cover almost nothing
    const state = adapter.createGame({ seed: `cap-${n}`, players, settings: { pot: 10, startingChips: 1_000 } });
    const rng = makeBjRng(n);
    // Finish the round: bots through the adapter, the human seats with the same stand-at-16 rule the clients use.
    for (let guard = 0; !adapter.isFinished(state) && guard < 200; guard++) {
      if (adapter.isBotTurn(state)) {
        adapter.botTurn(state, rng);
        continue;
      }
      const seat = adapter.seatOnTurn(state);
      const view = adapter.seatView(state, seat);
      if (seat === 0) {
        if (view.you.openable.length) adapter.actions.bj_open(state, 0, { seat: view.you.openable[0] });
        else adapter.actions.bj_hit(state, 0, {});
      } else {
        adapter.actions[view.you.canStand ? 'bj_stand' : 'bj_hit'](state, seat, {});
      }
    }
    assert.ok(adapter.isFinished(state));
    const { frame, changes } = adapter.settle({ state, chips, settings: { startingChips: 1_000 } });
    assert.equal(frame.rows.reduce((sum, row) => sum + row.delta, 0), 0);
    for (const row of frame.rows) assert.ok(row.chips >= 0, 'nobody is charged or paid below zero');
    assert.equal(changes.length, frame.rows.length);
    if (frame.rows[0].capped) capped += 1;
  }
  assert.ok(capped > 0, 'some seeds leave the banker short');
});

test('switching a room to blackjack gives it five seats with the host in the banker box', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients } = await roomOf(host, ['Alice', 'Bob'], { game: 'doudizhu', humanSeats: 2, startingChips: 250, pot: 10 });
  const { Alice, Bob } = clients;

  Alice.send({ t: 'set_game', game: 'blackjack' });
  const switched = (await Alice.until(S2C.ROOM, (m) => m.room.settings.game === 'blackjack')).room;
  assert.equal(switched.seats.length, 5);
  assert.equal(switched.seats[0].name, 'Alice');
  assert.equal(switched.seats[1].name, 'Bob');
  assert.equal(switched.settings.pot, potForStack('blackjack', 250));
  assert.equal(switched.phase, 'lobby');

  autoplayBlackjack(Alice);
  autoplayBlackjack(Bob);
  Alice.send({ t: 'start' });
  const view = (await Bob.next(S2C.VIEW)).view;
  assert.equal(view.game, 'blackjack');
  assert.equal(view.seats.length, 4);
  await Alice.next(S2C.RESULT, 8_000);

  Alice.send({ t: 'set_game', game: 'big2' });
  assert.equal((await Alice.until(S2C.ROOM, (m) => m.room.settings.game === 'big2')).room.seats.length, 4);
  Alice.close();
  Bob.close();
});

// --- Malaysian Blackjack: audit fixes ----------------------------------------

/** Plays an adapter-level round out: bots by the adapter, human seats stand at 16, a human banker draws then opens. */
function finishBlackjack(adapter, state, rng) {
  for (let guard = 0; !adapter.isFinished(state) && guard < 300; guard++) {
    if (adapter.isBotTurn(state)) {
      adapter.botTurn(state, rng);
      continue;
    }
    const seat = adapter.seatOnTurn(state);
    const view = adapter.seatView(state, seat);
    if (seat === 0) {
      if (view.you.openable.length) adapter.actions.bj_open(state, 0, { seat: view.you.openable[0] });
      else adapter.actions.bj_hit(state, 0, {});
    } else {
      adapter.actions[view.you.canStand ? 'bj_stand' : 'bj_hit'](state, seat, {});
    }
  }
  assert.ok(adapter.isFinished(state));
}

test('the banker cannot tell an unopened bust seat from an unopened standing one', () => {
  const adapter = gameAdapter('blackjack');
  let checked = 0;
  for (let n = 0; n < 200 && checked < 5; n++) {
    const state = adapter.createGame({ seed: `mask-${n}`, players: bjPlayers([0, 1, 2], { bet: 20 }), settings: { pot: 10, startingChips: 1_000 } });
    const open = state.round.players.filter((p) => p && !p.opened);
    if (state.round.phase !== 'players' || open.length < 2) continue;
    checked += 1;
    open[0].stood = true;
    open[0].busted = false;
    open[1].stood = false;
    open[1].busted = true;
    const view = adapter.seatView(state, 0);
    const [a, b] = [open[0], open[1]].map((p) => view.seats[p.seatIndex]);
    assert.equal(a.stood, true);
    assert.equal(b.stood, true, 'a hidden bust reads as done, same as a stand');
    assert.equal(a.busted, null);
    assert.equal(b.busted, null);
    const strip = ({ seat, name, isBot, bet, count, cards, ...rest }) => rest;
    assert.deepEqual(strip(a), strip(b));
    // Everyone else still sees the real thing.
    assert.equal(adapter.seatView(state, 3).seats[open[1].seatIndex].busted, true);
  }
  assert.ok(checked > 0);
});

test('a player with no chips sits out but still gets a result row', async (t) => {
  const adapter = gameAdapter('blackjack');
  const players = bjPlayers([0, 1], { bet: 20 });
  players[1].chips = 0;
  const state = adapter.createGame({ seed: 'out', players, settings: { pot: 10, startingChips: 1_000 } });
  assert.equal(state.round.players[0], null);
  finishBlackjack(adapter, state, makeBjRng(1));
  const chips = new Map(players.map((p) => [p.id, p.chips]));
  const { frame } = adapter.settle({ state, chips, settings: { startingChips: 1_000 } });
  const out = frame.rows.find((row) => row.seat === 1);
  assert.deepEqual({ ...out }, { seat: 1, name: 'H1', isBot: false, isBanker: false, delta: 0, chips: 0, capped: false, won: false, result: 'out' });
  assert.equal(frame.rows.reduce((sum, row) => sum + row.delta, 0), 0);
  assert.deepEqual(frame.rows.map((row) => row.seat), [0, 1, 2, 3, 4]);

  const host = await startHub();
  t.after(() => host.stop());
  const { clients, ids, room } = await roomOf(host, ['Alice', 'Bob'], bjSettings);
  const { Alice, Bob } = clients;
  room.chips.set(ids.Bob, 0);
  autoplayBlackjack(Alice);
  Alice.send({ t: 'start' });
  const [a, b] = await Promise.all([Alice.next(S2C.RESULT, 8_000), Bob.next(S2C.RESULT, 8_000)]);
  assert.equal(a.rows.find((row) => row.name === 'Bob').result, 'out');
  assert.deepEqual(a.rows, b.rows);
  Alice.send({ t: 'again' });
  await Alice.next(S2C.RESULT, 8_000);
  Alice.close();
  Bob.close();
});

test('a stored bet below the table minimum is dealt at the minimum, or at the purse when that is smaller', () => {
  const adapter = gameAdapter('blackjack');
  const settings = { pot: 10, startingChips: 1_000 };
  const flush = adapter.createGame({ seed: 'floor', players: bjPlayers([0, 1], { bet: 3, chips: 400 }), settings });
  assert.equal(flush.round.players[0].bet, 10);
  const short = adapter.createGame({ seed: 'floor', players: bjPlayers([0, 1], { bet: 3, chips: 4 }), settings });
  assert.equal(short.round.players[0].bet, 4);
  const shorter = adapter.createGame({ seed: 'floor', players: bjPlayers([0, 1], { bet: 50, chips: 6 }), settings });
  assert.equal(shorter.round.players[0].bet, 6);
});

test('a dropped player on an opening 15 against a banker special runs instead of hitting', () => {
  const adapter = gameAdapter('blackjack');
  let found = 0;
  for (let n = 0; n < 40_000 && found < 2; n++) {
    const state = adapter.createGame({ seed: `run-${n}`, players: bjPlayers([0, 1], { bet: 20 }), settings: { pot: 10, startingChips: 1_000 } });
    const seat = state.round.players[0];
    if (!seat?.bankerSpecialPending || state.round.activeSeat !== 0) continue;
    found += 1;
    adapter.toBot(state.players[1], null, 'H1 (bot)');
    assert.equal(adapter.isBotTurn(state), true);
    const acted = adapter.botTurn(state, makeBjRng(n));
    assert.deepEqual({ seat: acted.seat, kind: acted.kind }, { seat: 1, kind: 'run' });
    assert.equal(seat.result, 'run');
    assert.equal(seat.payout, 0);
    assert.equal(seat.bankerSpecialPending, false);
  }
  assert.ok(found > 0, 'some seeds deal a human an opening 15 against a banker special');
});

test('a seat dealt to a bot stays a bot when its member comes back', async (t) => {
  const adapter = gameAdapter('blackjack');
  const state = adapter.createGame({ seed: 'dealt', players: bjPlayers([0]), settings: { pot: 10, startingChips: 1_000 } });
  adapter.toHuman(state.players[1], 'member-1', 'Bob');
  assert.deepEqual({ id: state.players[1].id, isBot: state.players[1].isBot }, { id: 'bot-1', isBot: true });
  adapter.toBot(state.players[1], null, 'Bob (bot)');
  assert.equal(state.players[1].name, 'B1', 'a house bot is not renamed after a member who never held the seat');
  const human = adapter.createGame({ seed: 'dealt', players: bjPlayers([0, 1]), settings: { pot: 10, startingChips: 1_000 } });
  adapter.toBot(human.players[1], null, 'H1 (bot)');
  assert.equal(human.players[1].isBot, true);
  adapter.toHuman(human.players[1], 'human-1', 'H1');
  assert.equal(human.players[1].isBot, false, 'a seat dealt to a person still returns to them');

  const host = await startHub();
  t.after(() => host.stop());
  const { clients, ids, code, room } = await roomOf(host, ['Alice', 'Bob'], bjSettings);
  const { Alice, Bob } = clients;
  const token = room.members.get(ids.Bob).token;
  Bob.close();
  await waitFor(() => !room.members.get(ids.Bob).connected);
  autoplayBlackjack(Alice);
  Alice.send({ t: 'start' });
  await waitFor(() => room.state);
  assert.equal(room.state.players[1].dealtHuman, false);
  const back = await connect(host);
  back.send({ t: 'resume', code, token });
  await back.next(S2C.ROOM);
  assert.equal(room.state.players[1].isBot, true, 'the member waits for the next deal');
  assert.match(room.state.players[1].id, /^bot-/);
  const result = await Alice.next(S2C.RESULT, 8_000);
  assert.equal(result.rows.reduce((sum, row) => sum + row.delta, 0), 0);
  assert.equal(room.chips.get(ids.Bob), 1_000, 'the absent member\'s purse is untouched');
  Alice.close();
  back.close();
});

test('a blackjack bet is dropped when its owner leaves', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const { clients, ids, room } = await roomOf(host, ['Alice', 'Bob', 'Cara'], { ...bjSettings, humanSeats: 3 });
  const { Alice, Bob, Cara } = clients;
  Bob.send({ t: 'bj_bet', amount: 50 });
  Cara.send({ t: 'bj_bet', amount: 30 });
  await waitFor(() => room.bets.get(ids.Bob) === 50 && room.bets.get(ids.Cara) === 30);

  Bob.send({ t: 'leave' });
  await waitFor(() => !room.members.has(ids.Bob));
  assert.equal(room.bets.has(ids.Bob), false, 'leaving between hands');

  Alice.send({ t: 'start' });
  await Cara.next(S2C.VIEW);
  Cara.send({ t: 'leave' });
  await waitFor(() => !room.members.has(ids.Cara));
  assert.equal(room.bets.has(ids.Cara), false, 'leaving mid-hand');
  Alice.close();
});

test('a member who resumes into a seat dealt to a bot cannot play it, and the hand still settles', async (t) => {
  // Pin the deal: a random seed can give the banker a special, which settles the hand at the deal.
  const host = await startHub({ makeSeed: () => 'resume-0' });
  t.after(() => host.stop());
  const { clients, ids, code, room } = await roomOf(host, ['Alice', 'Bob'], bjSettings);
  const { Alice, Bob } = clients;
  const token = room.members.get(ids.Bob).token;
  Bob.close();
  await waitFor(() => !room.members.get(ids.Bob).connected);

  Alice.send({ t: 'start' });
  await waitFor(() => room.state);
  assert.equal(room.phase, 'playing', 'the pinned seed must not deal a banker special');
  const back = await connect(host);
  const views = [];
  back.socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.t === S2C.VIEW) views.push(message.view);
  });
  back.send({ t: 'resume', code, token });
  await back.next(S2C.ROOM);
  assert.equal(room.state.players[1].isBot, true);

  for (const t of ['bj_hit', 'bj_stand', 'bj_run']) {
    back.send({ t });
    assert.match((await back.next(S2C.ERROR)).message, /a bot is playing your seat/);
  }
  back.send({ t: 'bj_open', seat: 2 });
  assert.match((await back.next(S2C.ERROR)).message, /a bot is playing your seat/);

  autoplayBlackjack(Alice);
  const result = await Alice.next(S2C.RESULT, 8_000);
  assert.equal(result.rows.reduce((sum, row) => sum + row.delta, 0), 0);
  assert.equal(result.rows.some((row) => row.name === 'Bob'), false, 'the bot played the seat under its own name');
  assert.equal(room.chips.get(ids.Bob), 1_000);
  assert.ok(views.length > 0);
  for (const view of views) {
    assert.deepEqual(view.you, { canRun: false, canHit: false, canStand: false, canBankerHit: false, openable: [] });
  }
  Alice.close();
  back.close();
});

// --- security regressions --------------------------------------------------------

/**
 * A member over a bare TCP socket that creates a room and can then stop reading,
 * which Node's WebSocket client cannot be made to do.
 */
async function rawCreator(t, url, settings) {
  const { port } = new URL(url);
  const socket = net.connect(Number(port), '127.0.0.1');
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  let received = '';
  socket.on('data', (chunk) => { received += chunk.toString('latin1'); });
  socket.write([
    'GET /lan HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
    '\r\n',
  ].join('\r\n'));
  await waitFor(() => received.includes('\r\n\r\n'));
  const body = Buffer.from(JSON.stringify({ t: 'create', name: 'Deaf', settings }));
  const mask = [1, 2, 3, 4];
  socket.write(Buffer.from([0x81, 0x80 | body.length, ...mask, ...body.map((byte, i) => byte ^ mask[i & 3])]));
  await waitFor(() => /"token":"[^"]+"/.test(received));
  socket.pause();
  return { code: /"code":"([A-Z0-9]{5})"/.exec(received)[1], token: /"token":"([^"]+)"/.exec(received)[1] };
}

test('a member dropped for not reading costs the others no frame and can resume', async (t) => {
  const host = await startHub();
  t.after(() => host.stop());
  const deaf = await rawCreator(t, host.url, { humanSeats: 2 });
  const room = host.hub.rooms.get(deaf.code);
  const [deafMember] = room.members.values();
  const deafConn = deafMember.conn;

  // The deaf member is first in the room, so it overflows while the reader is still to be sent to.
  const alice = await connect(host);
  alice.send({ t: 'join', code: deaf.code, name: 'Alice' });
  await alice.next(S2C.ROOM);
  const rooms = () => alice.log.filter((m) => m.t === S2C.ROOM).length;
  // Joining sends the host's peer two ROOM frames, and both must be in before counting.
  await waitFor(() => rooms() === 2);
  const before = rooms();

  let sent = 0;
  while (deafMember.connected && sent < 20_000) {
    // Batched, so the reader's own queue drains between batches.
    for (let i = 0; i < 100 && !deafConn.socket.destroyed; i++, sent++) host.hub.broadcastRoom(room);
    await waitFor(() => rooms() >= before + sent);
    if (deafConn.socket.destroyed) await waitFor(() => !deafMember.connected);
  }
  assert.equal(deafConn.socket.destroyed, true);
  // One more than was broadcast here: the hub's own announcement of the drop.
  await waitFor(() => rooms() === before + sent + 1);
  const told = alice.log.findLast((m) => m.t === S2C.ROOM);
  assert.equal(told.room.seats[0].connected, false);

  const back = await connect(host);
  back.send({ t: 'resume', code: deaf.code, token: deaf.token });
  assert.equal((await back.next(S2C.ROOM)).room.seats[0].connected, true);
  alice.close();
  back.close();
});

test('only a known bot skill is accepted from a client', () => {
  for (const bad of ['x'.repeat(1 << 20), '__proto__', 'constructor', 5]) {
    assert.equal(sanitiseSettings({ botSkill: bad }).botSkill, 'steady', String(bad).slice(0, 20));
  }
  assert.equal(BOT_SKILLS.length, 7);
  for (const skill of BOT_SKILLS) assert.equal(sanitiseSettings({ botSkill: skill }).botSkill, skill);
});

test('BOT_SKILLS lists exactly the skills the games\' AI modules offer', async () => {
  const games = new URL('../src/games/', import.meta.url);
  const offered = new Set();
  for (const entry of readdirSync(games, { withFileTypes: true })) {
    const ai = new URL(`${entry.name}/ai.js`, games);
    if (!entry.isDirectory() || !existsSync(ai)) continue;
    for (const id of Object.keys((await import(ai)).SKILLS)) offered.add(id);
  }
  assert.deepEqual([...BOT_SKILLS].sort(), [...offered].sort());
});

test('room codes do not come from Math.random', () => {
  const real = Math.random;
  Math.random = () => { throw new Error('predictable'); };
  try {
    let code;
    assert.doesNotThrow(() => { code = generateCode(); });
    assert.equal(code.length, CODE_LENGTH);
    assert.ok([...code].every((ch) => ALPHABET.includes(ch)));
  } finally {
    Math.random = real;
  }
});

test('again in the middle of a hand is ignored, and deals once the hand is over', async (t) => {
  const host = await startHost();
  t.after(() => host.stop());
  const alice = await connect(host);
  alice.send({ t: 'create', name: 'Alice', settings: { humanSeats: 1 } });
  await alice.next(S2C.ROOM);
  alice.send({ t: 'start' });
  await alice.next(S2C.VIEW);

  alice.send({ t: 'again' });
  // Messages are handled in order, so the reply to this one marks `again` as done.
  alice.send({ t: 'nonsense' });
  assert.match((await alice.next(S2C.ERROR)).message, /unknown message/);
  assert.deepEqual([...new Set(alice.log.filter((m) => m.t === S2C.VIEW).map((m) => m.hand))], [1]);

  const stop = autopilot(alice);
  await alice.next(S2C.RESULT, 20_000);
  stop();
  alice.send({ t: 'again' });
  await alice.until(S2C.VIEW, (m) => m.hand === 2);
  alice.close();
});

// --- three seats, bots off, and settings between matches -------------------------

/** A directHub room; the first name hosts. Every member gets a free seat. */
function table(t, settings, names = ['Alice', 'Bob']) {
  const { hub, conn, finished } = directHub();
  t.after(() => hub.close());
  const c = {};
  for (const name of names) {
    c[name] = conn();
    if (name === names[0]) hub.handle(c[name], { t: 'create', name, settings });
    else hub.handle(c[name], { t: 'join', code: c[names[0]].data.room, name });
  }
  const room = hub.rooms.get(c[names[0]].data.room);
  const last = (name, type) => c[name].sent.findLast((m) => m.t === type);
  const error = (name, message) => {
    hub.handle(c[name], message);
    return c[name].sent.at(-1).message;
  };
  return { hub, conn, finished, c, room, last, error };
}

/** Checks or calls in Hold'em, and plays a Ban Luck seat or banker box, whenever a view asks. */
function playAlong(hub, c) {
  c.onmsg = (m) => {
    if (m.t !== S2C.VIEW) return;
    const v = m.view;
    let move = null;
    if (v.game === 'blackjack') {
      if (v.you.openable.length) move = { t: 'bj_open', seat: v.you.openable[0] };
      else if (v.you.canBankerHit) move = { t: 'bj_hit' };
      else if (v.you.canStand) move = { t: 'bj_stand' };
      else if (v.you.canHit) move = { t: 'bj_hit' };
    } else if (v.game === 'niu') {
      if (v.you.canShow) move = { t: C2S.NIU_SHOW };
    } else if (v.game === 'dragongate') {
      if (v.legal) move = { t: C2S.GATE_ACT, action: { type: 'pass' } };
    } else if (v.phase !== 'finished' && v.turn === v.seat && v.legal) {
      move = { t: C2S.HOLDEM_ACT, action: { type: v.legal.canCheck ? 'check' : 'call' } };
    }
    if (move) setTimeout(() => hub.handle(c, move), 0);
  };
}

const holdemOff = { game: 'texas', fillBots: false, pot: 10, startingChips: 1_000 };
const bjOff = { game: 'blackjack', fillBots: false, pot: 10, startingChips: 1_000 };

for (const [big2Table, hand, aside] of [['three17', 17, 1], ['three13', 13, 13]]) {
  test(`a ${big2Table} Big Two room deals three seats and settles them`, async (t) => {
    const { hub, c, room, last, finished } = table(t, { game: 'big2', big2Table, startingChips: 1_000, botSkill: 'casual' }, ['Alice']);
    assert.equal(room.seats.length, 3);
    // Alice stays connected: a room with nobody in it stops its bots.
    c.Alice.onmsg = (m) => {
      const v = m.t === S2C.VIEW ? m.view : null;
      if (!v || v.phase !== 'playing' || v.turn !== v.seat) return;
      const [move] = bigTwoPlays(v.you.hand, v.trick?.combo ?? null, { mustInclude: v.leadMustInclude });
      setTimeout(() => hub.handle(c.Alice, move ? { t: 'play', cards: move.cards.map((card) => card.id) } : { t: 'pass' }), 0);
    };
    hub.handle(c.Alice, { t: 'start' });
    const { view } = last('Alice', S2C.VIEW);
    assert.equal(view.you.hand.length >= hand, true);
    assert.equal(view.players.length, 3);
    assert.equal(view.setAside, aside);
    await finished(room);
    assert.equal(room.lastResult.rows.length, 3);
    assert.equal(room.lastResult.hand, 1, 'the result names its hand');
  });
}

test('the diamond rule hands the odd card out instead of setting it aside', (t) => {
  const { hub, c, last } = table(t, { game: 'big2', big2Table: 'three17', big2Leftover: 'diamond' }, ['Alice']);
  hub.handle(c.Alice, { t: 'start' });
  assert.equal(last('Alice', S2C.VIEW).view.setAside, 0);
});

test('with bots off a member away at the deal sits out, resumes without controls and keeps their purse', async (t) => {
  for (const settings of [holdemOff, bjOff]) {
    const { hub, conn, c, room, last, error, finished } = table(t, settings, ['Alice', 'Bob', 'Cara']);
    const bobId = c.Bob.data.member;
    const { token } = room.members.get(bobId);
    hub.disconnect(c.Bob);
    assert.equal(last('Alice', S2C.ROOM).room.seats[1].filler, 'empty');
    assert.equal(last('Alice', S2C.ROOM).room.seats[0].filler, null);
    playAlong(hub, c.Alice);
    playAlong(hub, c.Cara);
    // Held until Bob is back, so the hand is still running when he is.
    const [onAlice, onCara] = [c.Alice.onmsg, c.Cara.onmsg];
    c.Alice.onmsg = c.Cara.onmsg = undefined;
    hub.options.makeSeed = () => 'resume-0';
    hub.handle(c.Alice, { t: 'start' });
    assert.equal(room.phase, 'playing');
    assert.equal(room.state.players[1].empty, true);
    assert.equal(room.chips.has('empty-1'), false);
    const bob = conn();
    hub.handle(bob, { t: 'resume', code: room.code, token });
    const view = bob.sent.findLast((m) => m.t === S2C.VIEW).view;
    const bj = view.game === 'blackjack';
    if (!bj) {
      assert.equal(view.players[1].empty, true);
      assert.equal(view.legal, null);
    } else {
      assert.equal(view.seats[0], null);
      assert.deepEqual(view.you, { canRun: false, canHit: false, canStand: false, canBankerHit: false, openable: [] });
    }
    const move = bj ? { t: 'bj_hit' } : { t: C2S.HOLDEM_ACT, action: { type: 'call' } };
    hub.handle(bob, move);
    assert.equal(bob.sent.at(-1).message, 'you join from the next hand');

    // Away at the deal, resumed, then gone mid-hand: the purse is filed, not lost.
    room.chips.set(bobId, 777);
    hub.handle(bob, { t: 'leave' });
    assert.equal(room.departed.get('bob'), 777);
    assert.equal(room.chips.has(bobId), false);
    [c.Alice.onmsg, c.Cara.onmsg] = [onAlice, onCara];
    for (const name of ['Alice', 'Cara']) c[name].onmsg(last(name, S2C.VIEW));
    await finished(room);
    assert.equal(room.lastResult.rows.some((row) => row.name === 'Bob' || row.seat === 1), false);
    assert.equal(room.departed.get('bob'), 777);
    const again = conn();
    hub.handle(again, { t: 'join', code: room.code, name: 'Bob' });
    assert.equal(room.chips.get(again.data.member), 777);
  }
});

test('everyone but one leaving mid-hand still settles and files their purses', async (t) => {
  for (const settings of [holdemOff, bjOff]) {
    const { hub, c, room, finished } = table(t, settings, ['Alice', 'Bob', 'Cara']);
    hub.options.makeSeed = () => 'resume-0';
    playAlong(hub, c.Alice);
    hub.handle(c.Alice, { t: 'start' });
    hub.handle(c.Bob, { t: 'leave' });
    hub.handle(c.Cara, { t: 'leave' });
    await finished(room);
    const rows = Object.fromEntries(room.lastResult.rows.map((row) => [row.name.replace(' (bot)', ''), row]));
    assert.equal(room.departed.get('bob'), rows.Bob.chips);
    assert.equal(room.departed.get('cara'), rows.Cara.chips);
    assert.equal(room.chips.size, 1, 'nothing is left keyed by a leaver');
    assert.equal(rows.Alice.chips + rows.Bob.chips + rows.Cara.chips, 3_000);
    assert.equal(room.lastResult.rows.reduce((sum, row) => sum + row.delta, 0), 0);
  }
});

test('a table that shrinks to three keeps the host and stands one down; growing back seats them', (t) => {
  const names = ['Alice', 'Bob', 'Cara', 'Dan'];
  const { hub, c, room } = table(t, { game: 'big2' }, names);
  hub.handle(c.Alice, { t: 'settings', settings: { big2Table: 'three13' } });
  assert.equal(room.seats.length, 3);
  assert.equal(room.members.get(c.Alice.data.member).seat, 0);
  assert.equal(room.members.get(c.Dan.data.member).seat, null);
  assert.equal(c.Dan.data.seat, null);
  hub.handle(c.Alice, { t: 'settings', settings: { big2Table: 'four13' } });
  assert.equal(room.seats.length, 4);
  assert.equal(room.seats[3], c.Dan.data.member);
  assert.equal(c.Dan.data.seat, 3);
});

test('settings are the host\'s, wait for the hand to end, and move purses only with a new stack', async (t) => {
  const { hub, c, room, error, finished } = table(t, holdemOff);
  assert.match(error('Bob', { t: 'settings', settings: { fillBots: true } }), /host/);
  playAlong(hub, c.Alice);
  playAlong(hub, c.Bob);
  hub.handle(c.Alice, { t: 'start' });
  assert.equal(error('Alice', { t: 'settings', settings: { botSkill: 'casual' } }), 'finish the hand before changing the settings');
  await finished(room);

  const bob = c.Bob.data.member;
  room.chips.set(bob, 321);
  room.departed.set('eve', 400);
  room.bets.set(bob, 30);
  hub.handle(c.Alice, { t: 'settings', settings: { botSkill: 'casual' } });
  assert.equal(room.phase, 'lobby');
  assert.equal(room.state, null);
  assert.equal(room.lastResult, null);
  assert.equal(room.settings.botSkill, 'casual');
  assert.equal(room.settings.fillBots, false);
  assert.equal(room.settings.pot, 10);
  assert.deepEqual([room.chips.get(bob), room.departed.get('eve'), room.bets.get(bob)], [321, 400, 30]);

  hub.handle(c.Alice, { t: 'settings', settings: { startingChips: 50 } });
  assert.equal(room.settings.startingChips, 200, 'lifted to the Hold\'em floor');
  assert.equal(room.settings.pot, potForStack('texas', 200));
  assert.deepEqual([room.chips.get(bob), room.departed.size, room.bets.size], [200, 0, 0]);
});

test('a disconnect after the hand sends no views', async (t) => {
  const { hub, c, room, finished } = table(t, holdemOff, ['Alice', 'Bob', 'Cara']);
  for (const name of ['Alice', 'Bob', 'Cara']) playAlong(hub, c[name]);
  hub.handle(c.Alice, { t: 'start' });
  await finished(room);
  const views = () => c.Alice.sent.filter((m) => m.t === S2C.VIEW).length;
  const before = views();
  hub.disconnect(c.Cara);
  assert.equal(views(), before);
});

test('the Hold\'em button moves on across a return to the room', async (t) => {
  const { hub, c, room, finished } = table(t, holdemOff);
  playAlong(hub, c.Alice);
  playAlong(hub, c.Bob);
  hub.handle(c.Alice, { t: 'start' });
  const first = room.state.button;
  await finished(room);
  hub.handle(c.Alice, { t: 'to_lobby' });
  hub.handle(c.Alice, { t: 'start' });
  assert.notEqual(room.state.button, first);
});

test('ten hands with bots off conserve the coins', async (t) => {
  for (const settings of [holdemOff, bjOff]) {
    const { hub, c, room, finished } = table(t, settings, ['Alice', 'Bob', 'Cara']);
    for (const name of ['Alice', 'Bob', 'Cara']) playAlong(hub, c[name]);
    for (let hand = 0; hand < 10; hand++) {
      hub.handle(c.Alice, { t: hand ? 'again' : 'start' });
      await finished(room);
      assert.equal(room.lastResult.hand, hand + 1);
      assert.equal(room.lastResult.rows.length, 3, 'empty chairs get no row');
      assert.equal(room.lastResult.rows.reduce((sum, row) => sum + row.delta, 0), 0);
    }
    assert.equal(room.chips.size, 3);
    assert.equal([...room.chips.values()].reduce((sum, chips) => sum + chips, 0), 3_000);
  }
});

test('Ban Luck with bots off has a house banker, empty player seats and a refusal with nobody betting', (t) => {
  const { hub, c, room, last, error } = table(t, bjOff, ['Alice']);
  assert.equal(last('Alice', S2C.ROOM).room.blocked, 'Ban Luck needs someone in a player seat');
  assert.equal(error('Alice', { t: 'start' }), 'Ban Luck needs someone in a player seat');
  hub.handle(c.Alice, { t: 'sit', seat: 2 });
  const lobby = last('Alice', S2C.ROOM).room;
  assert.equal(lobby.blocked, null);
  assert.deepEqual(lobby.seats.map((s) => s.filler), ['bot', 'empty', null, 'empty', 'empty']);
  hub.options.makeSeed = () => 'resume-0';
  hub.handle(c.Alice, { t: 'start' });
  assert.deepEqual(room.state.players.map((p) => p.empty), [false, true, false, true, true]);
  assert.equal(room.state.round.players.filter(Boolean).length, 1);
});

test('a junk amount in a settings change leaves the stack, pot and purses alone', (t) => {
  const { hub, c, room } = table(t, holdemOff);
  const bob = c.Bob.data.member;
  room.chips.set(bob, 1_777);
  room.departed.set('cara', 40);
  for (const junk of ['', ' ', null, [], false, true, 'abc', {}]) {
    for (const key of ['startingChips', 'pot']) {
      hub.handle(c.Alice, { t: 'settings', settings: { [key]: junk } });
      const label = `${key}: ${JSON.stringify(junk)}`;
      assert.equal(room.settings.startingChips, 1_000, label);
      assert.equal(room.settings.pot, 10, label);
      assert.equal(room.chips.get(bob), 1_777, label);
      assert.equal(room.departed.get('cara'), 40, label);
    }
  }
});

test('shrinking to three seats benches a dropped player before a connected one', (t) => {
  const { hub, c, room } = table(t, { game: 'big2', startingChips: 1_000 }, ['Alice', 'Bob', 'Cara', 'Dan']);
  const ids = Object.fromEntries(Object.entries(c).map(([name, conn]) => [name, conn.data.member]));
  hub.disconnect(c.Bob);
  hub.handle(c.Alice, { t: 'settings', settings: { big2Table: 'three17' } });
  assert.deepEqual(room.seats, [ids.Alice, ids.Dan, ids.Cara]);
  assert.equal(room.members.get(ids.Bob).seat, null);
  assert.equal(room.chips.get(ids.Bob), 1_000);
});

// --- leaving and rejoining while the hand is still running -----------------------

const GAMES = ['doudizhu', 'big2', 'blackjack', 'texas', 'niu', 'dragongate'];
const START = 1_000;
const PURSE = 400;

const purseTotal = (room) => [...room.chips.values(), ...room.departed.values()].reduce((a, b) => a + b, 0);

/** Alice hosts, Bob holds a short purse, a hand is running and Bob has left it. */
function leftMidHand(t, game = 'texas') {
  const setup = table(t, { game, pot: 10, startingChips: START });
  const { hub, c, room } = setup;
  const bobId = c.Bob.data.member;
  room.chips.set(bobId, PURSE);
  hub.options.makeSeed = () => 'resume-0';
  hub.handle(c.Alice, { t: 'start' });
  const total = purseTotal(room);
  const seat = room.state.players.findIndex((p) => p.id === bobId);
  hub.handle(c.Bob, { t: 'leave' });
  assert.equal(room.phase, 'playing', `${game}: the hand is still running`);
  const join = (name, conn = setup.conn()) => {
    hub.handle(conn, { t: 'join', code: room.code, name });
    return conn;
  };
  // Bots play every seat once Alice drops; someone else has to stay connected.
  const finish = async () => {
    hub.disconnect(c.Alice);
    await waitFor(() => room.phase === 'finished');
    return room.lastResult.rows.find((row) => row.seat === seat);
  };
  return { ...setup, bobId, seat, total, join, finish };
}

const chipsOf = (room, conn) => room.chips.get(conn.data.member);

for (const game of GAMES) {
  test(`${game}: rejoining mid-hand returns the leaver's own purse and mints nothing`, async (t) => {
    const { room, total, join, finish } = leftMidHand(t, game);
    const bob = join('Bob');
    assert.equal(chipsOf(room, bob), PURSE);
    assert.equal(purseTotal(room), total);
    const row = await finish();
    assert.equal(chipsOf(room, bob), PURSE + row.delta);
    assert.equal(room.departed.has('bob'), false);
    assert.equal(purseTotal(room), total);
  });

  test(`${game}: a lone player who leaves and rejoins mid-hand sees it finish`, async (t) => {
    const { hub, conn, c, room } = table(t, { game, startingChips: START }, ['Solo']);
    hub.options.makeSeed = () => 'resume-0';
    hub.handle(c.Solo, { t: 'start' });
    hub.handle(c.Solo, { t: 'leave' });
    assert.equal(room.phase, 'playing');
    const again = conn();
    hub.handle(again, { t: 'join', code: room.code, name: 'Solo' });
    await waitFor(() => room.phase === 'finished');
  });

  test(`${game}: a rejoined spectator who drops and resumes alone sees the hand finish`, async (t) => {
    const { hub, conn, c, room } = table(t, { game, startingChips: START }, ['Solo']);
    hub.options.makeSeed = () => 'resume-0';
    hub.handle(c.Solo, { t: 'start' });
    hub.handle(c.Solo, { t: 'leave' });
    const again = conn();
    hub.handle(again, { t: 'join', code: room.code, name: 'Solo' });
    const { token } = room.members.get(again.data.member);
    hub.disconnect(again);
    assert.equal(room.phase, 'playing');
    hub.handle(conn(), { t: 'resume', code: room.code, token });
    await waitFor(() => room.phase === 'finished');
  });
}

for (const [label, name] of [['the same', 'Bob'], ['a different', 'Zed']]) {
  test(`rejoining mid-hand on the same connection under ${label} name keeps the purses straight`, async (t) => {
    const { c, room, total, join, finish } = leftMidHand(t);
    join(name, c.Bob);
    assert.equal(chipsOf(room, c.Bob), name === 'Bob' ? PURSE : START);
    assert.equal(purseTotal(room), name === 'Bob' ? total : total + START);
    const row = await finish();
    if (name === 'Bob') assert.equal(chipsOf(room, c.Bob), PURSE + row.delta);
    else {
      assert.equal(chipsOf(room, c.Bob), START);
      assert.equal(room.departed.get('bob'), PURSE + row.delta);
    }
  });
}

test('a leaver\'s purse is claimed by name without case, and only once', async (t) => {
  const { room, total, join, finish } = leftMidHand(t);
  const first = join('bob');
  const second = join('Bob');
  assert.equal(chipsOf(room, first), PURSE);
  assert.equal(chipsOf(room, second), START);
  const row = await finish();
  assert.equal(chipsOf(room, first), PURSE + row.delta);
  assert.equal(purseTotal(room), total + START);
});

test('of two leavers with one name, a player back on their own connection gets their own purse', (t) => {
  const { hub, c, room } = table(t, { game: 'texas', startingChips: START }, ['Alice', 'Player', 'Cara']);
  const cara = c.Cara;
  room.members.get(cara.data.member).name = 'Player';
  room.chips.set(c.Player.data.member, PURSE);
  room.chips.set(cara.data.member, 1_600);
  hub.options.makeSeed = () => 'resume-0';
  hub.handle(c.Alice, { t: 'start' });
  hub.handle(c.Player, { t: 'leave' });
  hub.handle(cara, { t: 'leave' });
  assert.equal(room.phase, 'playing');
  hub.handle(cara, { t: 'join', code: room.code, name: 'Player' });
  assert.equal(chipsOf(room, cara), 1_600);
  hub.handle(c.Player, { t: 'join', code: room.code, name: 'Player' });
  assert.equal(chipsOf(room, c.Player), PURSE);
});

test('leaving and rejoining twice in one hand still moves one purse',async (t) => {
  const { hub, c, room, total, join, finish } = leftMidHand(t);
  join('Bob', c.Bob);
  hub.handle(c.Bob, { t: 'leave' });
  assert.equal(purseTotal(room), total);
  join('Bob', c.Bob);
  assert.equal(chipsOf(room, c.Bob), PURSE);
  const row = await finish();
  assert.equal(chipsOf(room, c.Bob), PURSE + row.delta);
  assert.equal(purseTotal(room), total);

  // Between hands the same player's purse is filed, not left keyed by their id.
  const bobId = c.Bob.data.member;
  hub.handle(c.Bob, { t: 'leave' });
  assert.equal(room.departed.get('bob'), PURSE + row.delta);
  assert.equal(room.chips.has(bobId), false);
});

test('a member who only dropped keeps their purse from a namesake', (t) => {
  const { hub, conn, c, room } = table(t, { game: 'texas', startingChips: START });
  const bobId = c.Bob.data.member;
  room.chips.set(bobId, PURSE);
  hub.options.makeSeed = () => 'resume-0';
  hub.handle(c.Alice, { t: 'start' });
  hub.disconnect(c.Bob);
  const other = conn();
  hub.handle(other, { t: 'join', code: room.code, name: 'Bob' });
  assert.equal(chipsOf(room, other), START);
  assert.equal(room.chips.get(bobId), PURSE);
});

test('a rejoiner watches, and resumes by token still watching with the purse intact', (t) => {
  const { hub, conn, room, join } = leftMidHand(t);
  const bob = join('Bob');
  const { token } = room.members.get(bob.data.member);
  const refused = () => {
    hub.handle(bob, { t: C2S.HOLDEM_ACT, action: { type: 'call' } });
    assert.equal(bob.sent.at(-1).message, 'you are not seated');
  };
  refused();
  hub.disconnect(bob);
  const back = conn();
  hub.handle(back, { t: 'resume', code: room.code, token });
  assert.equal(back.data.seat, null);
  assert.equal(chipsOf(room, back), PURSE);
  assert.equal([...bob.sent, ...back.sent].some((m) => m.t === S2C.VIEW), false);
});

test('a rejoiner evicted from full stands leaves their purse to be filed', async (t) => {
  const { hub, room, total, join, finish } = leftMidHand(t);
  const bob = join('Bob');
  const bobId = bob.data.member;
  hub.disconnect(bob);
  for (let i = 0; room.members.size < MAX_MEMBERS; i++) join(`Fan ${i}`);
  join('Late');
  assert.equal(room.members.has(bobId), false);
  assert.equal(room.chips.get(bobId), PURSE);
  assert.equal(room.departed.has('bob'), false);
  const row = await finish();
  assert.equal(room.departed.get('bob'), PURSE + row.delta);
  assert.equal(purseTotal(room), total + (MAX_MEMBERS - 1) * START);
});

test('a fault mid-hand leaves a rejoiner with their purse', (t) => {
  t.mock.method(console, 'error', () => {});
  const { hub, room, join } = leftMidHand(t);
  const bob = join('Bob');
  hub.isolate(room, new Error('boom'));
  assert.equal(chipsOf(room, bob), PURSE);
  assert.equal(room.departed.has('bob'), false);
});

test('a newcomer mid-hand does not push the next bot move back', (t) => {
  for (let i = 0; i < 40; i++) {
    const { hub, conn, c, room } = table(t, { game: 'big2' }, ['Alice']);
    hub.options.botStepMs = 5_000;
    hub.options.makeSeed = () => `timer-${i}`;
    hub.handle(c.Alice, { t: 'start' });
    if (!room.adapter.isBotTurn(room.state)) continue;
    const timer = room.botTimer;
    assert.ok(timer, 'a bot move is pending');
    hub.handle(conn(), { t: 'join', code: room.code, name: 'Newcomer' });
    assert.equal(room.members.size, 2);
    assert.ok(room.botTimer === timer, 'the pending bot move keeps its timer');
    return;
  }
  assert.fail('no seed gave a bot the first turn');
});

// --- Niu Niu and In Between ------------------------------------------------------

const niuOff = { game: 'niu', fillBots: false, pot: 10, startingChips: 1_000 };
const gateOff = { game: 'dragongate', fillBots: false, pot: 10, startingChips: 1_000 };
const coins = (room) => [...room.chips.values()].reduce((sum, chips) => sum + chips, 0);

/** Every card id a view names: cards themselves, and the bull, pair and swap lists of a hand. */
function cardIds(value, found = new Set()) {
  if (!value || typeof value !== 'object') return found;
  if (typeof value.id === 'number') found.add(value.id);
  for (const [key, child] of Object.entries(value)) {
    if ((key === 'bull' || key === 'pairIds') && Array.isArray(child)) {
      for (const item of child) if (typeof item === 'number') found.add(item);
    }
    cardIds(child, found);
  }
  return found;
}

/** No VIEW may name a card another seat (or a seat dealt to a bot) has not shown. */
function watchHidden(room, conn, viewerSeat) {
  // Collected, not asserted here: a throw inside a send would be swallowed as a room fault.
  const seen = [];
  seen.leaks = [];
  const next = conn.onmsg;
  conn.onmsg = (m) => {
    if (m.t === S2C.VIEW && m.view.game === 'niu') {
      const { round, players } = room.state;
      // Through JSON, so this reads what went over the wire.
      const named = cardIds(JSON.parse(JSON.stringify(m.view)));
      [round.banker, ...round.players].forEach((p, seat) => {
        if (!p || p.shown || (seat === viewerSeat && !players[seat].isBot)) return;
        for (const card of p.cards) if (named.has(card.id)) seen.leaks.push(`seat ${seat}'s ${card.id} reached seat ${viewerSeat}`);
      });
      // The control: a card this viewer may see has to be found by the same match.
      const own = viewerSeat === 0 ? round.banker : round.players[viewerSeat - 1];
      if (own && !players[viewerSeat].isBot) {
        for (const card of own.cards) if (!named.has(card.id)) seen.leaks.push(`own ${card.id} not matched`);
      }
      seen.push(m.view);
    }
    next?.(m);
  };
  return seen;
}

for (const [settings, names] of [[niuOff, ['Alice', 'Bob', 'Cara']], [gateOff, ['Alice', 'Bob', 'Cara']]]) {
  test(`${settings.game}: rooms with and without bots play ten hands and conserve the coins`, async (t) => {
    for (const fillBots of [false, true]) {
      const { hub, c, room, finished } = table(t, { ...settings, fillBots }, names);
      for (const name of names) playAlong(hub, c[name]);
      let total = null;
      for (let hand = 0; hand < 10; hand++) {
        hub.handle(c.Alice, { t: hand ? 'again' : 'start' });
        // Bots are topped up at the deal, so the total is taken after it.
        total = coins(room);
        await finished(room);
        assert.equal(room.lastResult.game, settings.game);
        assert.equal(room.lastResult.rows.reduce((sum, row) => sum + row.delta, 0), 0);
        assert.equal(coins(room), total);
      }
    }
  });
}

test('niu: hidden hands stay hidden, humans show in either order, and rows name the hands', async (t) => {
  for (const order of [['Bob', 'Cara'], ['Cara', 'Bob']]) {
    const { hub, c, room, finished } = table(t, { ...niuOff, fillBots: true }, ['Alice', 'Bob', 'Cara']);
    const views = ['Alice', 'Bob', 'Cara'].map((name, seat) => watchHidden(room, c[name], seat));
    hub.handle(c.Alice, { t: 'start' });
    // Both humans show before any bot timer has run.
    for (const name of order) hub.handle(c[name], { t: C2S.NIU_SHOW });
    await waitFor(() => room.state.round.phase === 'banker');
    hub.handle(c.Alice, { t: C2S.NIU_SHOW });
    await finished(room);
    for (const list of views) {
      assert.ok(list.length > 0);
      assert.deepEqual(list.leaks, []);
    }
    for (const row of room.lastResult.rows) {
      assert.equal(typeof row.label, 'string');
      assert.ok([1, 2, 3, 5, 7].includes(row.multiple));
    }
  }
});

test('niu: a spectator, the wrong seat and the wrong game are refused', async (t) => {
  const { hub, conn, c, room, error } = table(t, niuOff, ['Alice', 'Bob']);
  hub.handle(c.Alice, { t: 'start' });
  assert.equal(error('Alice', { t: C2S.NIU_SHOW }), 'Not the banker’s turn');
  assert.equal(error('Alice', { t: C2S.GATE_ACT, action: { type: 'pass' } }), 'that move is not part of this game');
  const watcher = conn();
  hub.handle(watcher, { t: 'join', code: room.code, name: 'Wen' });
  hub.handle(watcher, { t: C2S.NIU_SHOW });
  assert.equal(watcher.sent.at(-1).message, 'you are not seated');
  hub.handle(c.Bob, { t: C2S.NIU_SHOW });
  assert.equal(error('Bob', { t: C2S.NIU_SHOW }), 'Not the players’ turn');
});

test('niu: a drop by the only unshown seat, or by the banker, is finished by a bot', async (t) => {
  for (const leaver of ['Bob', 'Alice']) {
    const { hub, c, room, finished } = table(t, niuOff, ['Alice', 'Bob']);
    hub.handle(c.Alice, { t: 'start' });
    const total = coins(room);
    if (leaver === 'Alice') hub.handle(c.Bob, { t: C2S.NIU_SHOW });
    hub.handle(c[leaver], { t: 'leave' });
    if (leaver === 'Bob') {
      await waitFor(() => room.state.round.phase === 'banker');
      hub.handle(c.Alice, { t: C2S.NIU_SHOW });
    }
    await finished(room);
    assert.equal(purseTotal(room), total);
  }
});

test('niu: a member who resumes into a seat dealt to a bot sees no hidden card of it and cannot show', async (t) => {
  const { hub, conn, c, room, finished } = table(t, { ...niuOff, fillBots: true }, ['Alice', 'Bob']);
  const { token } = room.members.get(c.Bob.data.member);
  hub.disconnect(c.Bob);
  hub.handle(c.Alice, { t: 'start' });
  const back = conn();
  const views = watchHidden(room, back, 1);
  hub.handle(back, { t: 'resume', code: room.code, token });
  assert.ok(views.length > 0);
  assert.deepEqual(views[0].players[0].cards, [null, null, null, null, null]);
  assert.deepEqual(views[0].you, { canShow: false, hand: null });
  hub.handle(back, { t: C2S.NIU_SHOW });
  assert.match(back.sent.at(-1).message, /a bot is playing your seat/);
  await waitFor(() => room.state.round.phase === 'banker');
  hub.handle(c.Alice, { t: C2S.NIU_SHOW });
  await finished(room);
  assert.deepEqual(views.leaks, []);
});

test('niu: a player who drops and resumes in the same hand takes the seat back and shows', async (t) => {
  const { hub, conn, c, room, finished } = table(t, niuOff, ['Alice', 'Bob']);
  const { token } = room.members.get(c.Bob.data.member);
  hub.handle(c.Alice, { t: 'start' });
  const total = coins(room);
  hub.disconnect(c.Bob);
  const back = conn();
  const views = watchHidden(room, back, 1);
  hub.handle(back, { t: 'resume', code: room.code, token });
  assert.equal(room.state.players[1].isBot, false);
  assert.equal(views.at(-1).you.canShow, true);
  assert.ok(views.at(-1).players[0].cards.every((card) => card?.id));
  hub.handle(back, { t: C2S.NIU_SHOW });
  hub.handle(c.Alice, { t: C2S.NIU_SHOW });
  await finished(room);
  assert.deepEqual(views.leaks, []);
  assert.equal(coins(room), total);
});

test('In Between: the player on a gate who drops and resumes gets the turn back', async (t) => {
  const { hub, conn, c, room, finished } = table(t, gateOff, ['Alice', 'Bob']);
  hub.handle(c.Alice, { t: 'start' });
  const total = coins(room);
  await waitFor(() => room.state.phase === 'gate');
  const seat = room.state.turn;
  const [on, other] = seat === 0 ? ['Alice', 'Bob'] : ['Bob', 'Alice'];
  const { token } = room.members.get(c[on].data.member);
  hub.disconnect(c[on]);
  const back = conn();
  hub.handle(back, { t: 'resume', code: room.code, token });
  assert.equal(room.state.players[seat].isHuman, true);
  assert.ok(back.sent.findLast((m) => m.t === S2C.VIEW).view.legal);
  playAlong(hub, c[other]);
  playAlong(hub, back);
  hub.handle(back, { t: C2S.GATE_ACT, action: { type: 'pass' } });
  assert.notEqual(back.sent.at(-1).t, S2C.ERROR);
  await finished(room);
  assert.equal(coins(room), total);
});

test('niu: four broke players with bots on are refused and the room is left alone', (t) => {
  const { hub, c, room, error } = table(t, { ...niuOff, fillBots: true }, ['Alice', 'B', 'C', 'D', 'E']);
  for (const name of ['B', 'C', 'D', 'E']) room.chips.set(c[name].data.member, 0);
  assert.equal(error('Alice', { t: 'start' }), 'Niu Niu needs someone in a player seat');
  assert.equal(room.phase, 'lobby');
  assert.equal(c.Alice.sent.some((m) => /was reset/.test(m.message ?? '')), false);
});

test('a bet is clamped to the Niu Niu range and dropped when the game changes', (t) => {
  const { hub, c, room, last } = table(t, { game: 'blackjack', pot: 10, startingChips: 1_000 });
  const bob = c.Bob.data.member;
  hub.handle(c.Bob, { t: 'bj_bet', amount: 90 });
  assert.equal(room.bets.get(bob), 90);
  hub.handle(c.Alice, { t: 'set_game', game: 'niu' });
  assert.equal(room.bets.size, 0);
  const { pot } = room.settings;
  assert.equal(last('Alice', S2C.ROOM).room.seats[1].bet, pot);
  hub.handle(c.Bob, { t: 'bj_bet', amount: 999_999 });
  assert.equal(room.bets.get(bob), pot * 5);
});

test('In Between: an ante above the starting stack is refused without a reset', (t) => {
  const { room, error } = table(t, { game: 'dragongate', pot: 2_000, startingChips: 1_000 }, ['Alice']);
  assert.equal(error('Alice', { t: 'start' }), 'In Between needs two players with coins');
  assert.equal(room.phase, 'lobby');
});

test('In Between: the wrong seat and malformed actions are refused and move nothing', async (t) => {
  const { hub, conn, c, room, error } = table(t, gateOff, ['Alice', 'Bob']);
  hub.handle(c.Alice, { t: 'start' });
  await waitFor(() => room.state.phase === 'gate');
  const [on, off] = room.state.turn === 0 ? ['Alice', 'Bob'] : ['Bob', 'Alice'];
  const before = JSON.stringify([room.state.pot, room.state.players.map((p) => p.stack)]);
  assert.equal(error(off, { t: C2S.GATE_ACT, action: { type: 'pass' } }), 'It is not your turn');
  for (const action of [undefined, null, 'pass', [], { type: 'run' }]) {
    assert.equal(error(on, { t: C2S.GATE_ACT, action }), 'Unknown action', JSON.stringify(action));
  }
  for (const amount of ['10', [10], true, 10.5, -10, 1e9]) {
    assert.match(error(on, { t: C2S.GATE_ACT, action: { type: 'bet', amount } }), /^Bet from/, JSON.stringify(amount));
  }
  const watcher = conn();
  hub.handle(watcher, { t: 'join', code: room.code, name: 'Wen' });
  hub.handle(watcher, { t: C2S.GATE_ACT, action: { type: 'pass' } });
  assert.equal(watcher.sent.at(-1).message, 'you are not seated');
  assert.equal(JSON.stringify([room.state.pot, room.state.players.map((p) => p.stack)]), before);
  const view = c[on].sent.findLast((m) => m.t === S2C.VIEW).view;
  assert.equal('deck' in view || 'rng' in view, false);
});

test('In Between: the player on a gate drops and a bot takes the turn', async (t) => {
  const { hub, c, room, finished } = table(t, gateOff, ['Alice', 'Bob']);
  hub.handle(c.Alice, { t: 'start' });
  const total = coins(room);
  await waitFor(() => room.state.phase === 'gate');
  const [on, other] = room.state.turn === 0 ? ['Alice', 'Bob'] : ['Bob', 'Alice'];
  playAlong(hub, c[other]);
  hub.handle(c[on], { t: 'leave' });
  // The other human may already be on a gate the autopilot has not been shown.
  if (room.state.phase === 'gate' && room.state.players[room.state.turn].isHuman) {
    hub.handle(c[other], { t: C2S.GATE_ACT, action: { type: 'pass' } });
  }
  await finished(room);
  assert.equal(purseTotal(room), total);
});

test('In Between: a member who resumes into a seat dealt to a bot only watches', (t) => {
  const { hub, conn, c, room } = table(t, { ...gateOff, fillBots: true }, ['Alice', 'Bob']);
  const { token } = room.members.get(c.Bob.data.member);
  hub.disconnect(c.Bob);
  hub.handle(c.Alice, { t: 'start' });
  const back = conn();
  hub.handle(back, { t: 'resume', code: room.code, token });
  assert.equal(room.state.players[1].isHuman, false);
  assert.equal(back.sent.findLast((m) => m.t === S2C.VIEW).view.legal, null);
  hub.handle(back, { t: C2S.GATE_ACT, action: { type: 'pass' } });
  assert.match(back.sent.at(-1).message, /a bot is playing your seat/);
});

test('a revealed card or a skipped gate is held for revealMs, not botStepMs', (t) => {
  const adapter = gameAdapter('dragongate');
  assert.deepEqual(['shown', 'skip', 'gate', 'finished'].map((phase) => adapter.revealMs({ phase })), [2_100, 1_600, 0, 0]);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const cases = [
    [{}, 'shown', 2_100],
    [{}, 'skip', 1_600],
    [{ revealMs: 90, botStepMs: 5 }, 'shown', 90],
    [{ botStepMs: 5 }, 'shown', 5],
  ];
  for (const [options, phase, wait] of cases) {
    const { hub, conn } = directHub({ dealGraceMs: 0, ...options });
    t.after(() => hub.close());
    const host = conn();
    hub.handle(host, { t: 'create', name: 'Alice', settings: { game: 'dragongate' } });
    hub.handle(host, { t: 'start' });
    const room = hub.rooms.get(host.data.room);
    room.state.phase = phase;
    const turns = room.state.turnsTaken;
    hub.scheduleBots(room);
    t.mock.timers.tick(wait - 1);
    assert.equal(room.state.turnsTaken, turns, `${phase} moved before ${wait}`);
    t.mock.timers.tick(1);
    assert.equal(room.state.turnsTaken, turns + 1, `${phase} did not move at ${wait}`);
    hub.close();
  }
});

test('a drop or resume during a reveal does not restart the pause', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { hub, conn } = directHub({ dealGraceMs: 0 });
  t.after(() => hub.close());
  const host = conn();
  hub.handle(host, { t: 'create', name: 'Alice', settings: { game: 'dragongate' } });
  hub.handle(host, { t: 'start' });
  const room = hub.rooms.get(host.data.room);
  room.state.phase = 'shown';
  const turns = room.state.turnsTaken;
  hub.scheduleBots(room);
  t.mock.timers.tick(2_000);
  hub.scheduleBots(room);
  t.mock.timers.tick(100);
  assert.equal(room.state.turnsTaken, turns + 1);
});

test('niu: the room shows the bet the deal will use after the pot or the purse changes', (t) => {
  const { hub, c, room } = table(t, { ...niuOff, pot: 20 }, ['Alice', 'Bob']);
  const shown = () => c.Alice.sent.findLast((m) => m.t === S2C.ROOM).room.seats[1].bet;
  hub.handle(c.Bob, { t: C2S.BJ_BET, amount: 100 });
  assert.equal(shown(), 100);
  hub.handle(c.Alice, { t: C2S.SETTINGS, settings: { pot: 5 } });
  assert.equal(shown(), 25);
  room.chips.set(c.Bob.data.member, 3);
  hub.broadcastRoom(room);
  assert.equal(shown(), 3);
});

test('a reveal nobody was there to see is held in full when they come back', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { hub, conn } = directHub({ dealGraceMs: 0 });
  t.after(() => hub.close());
  const host = conn();
  hub.handle(host, { t: 'create', name: 'Alice', settings: { game: 'dragongate' } });
  hub.handle(host, { t: 'start' });
  const room = hub.rooms.get(host.data.room);
  const { token } = room.members.get(host.data.member);
  room.state.phase = 'shown';
  const turns = room.state.turnsTaken;
  hub.scheduleBots(room);
  hub.disconnect(host);
  t.mock.timers.tick(10_000);
  hub.handle(conn(), { t: 'resume', code: room.code, token });
  t.mock.timers.tick(2_099);
  assert.equal(room.state.turnsTaken, turns);
  t.mock.timers.tick(1);
  assert.equal(room.state.turnsTaken, turns + 1);
});
