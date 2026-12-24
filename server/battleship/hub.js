/**
 * Salvo (Battleship) rooms: two players, one code, the server rules on every shot.
 *
 * The server holds both fleets and sends each seat only its own view, so a client
 * never learns where the enemy ships are until the game is over. The protocol is
 * written up in the Battleship repo's docs/ONLINE.md; this is its server half.
 *
 * Timing is one sweep interval, not a timer per room: a dropped seat has a
 * timestamp, and the sweep acts on whatever has expired. A room that is deleted
 * therefore has nothing left that could fire into it.
 */

import { randomBytes, randomInt } from 'node:crypto';
import { generateCode, normaliseCode } from '../../src/net/roomcode.js';
import { FLEET, createMatch, seatView, shoot, validateFleet } from './rules.js';

const MAX_LOOKUP_MISSES = 5;
const LIMIT_LOG_INTERVAL_MS = 60_000;
const PLACEMENT_KEYS = ['id', 'x', 'y', 'dir'];

const freshStats = () => [{ shots: 0, hits: 0 }, { shots: 0, hits: 0 }];

/**
 * Copy an untrusted fleet into plain placements, exactly once, refusing anything
 * the validator would ignore (extra keys on a ship). Never throws.
 * @returns {{fleet: object[]}|{reason: string}}
 */
function cleanFleet(raw) {
  try {
    if (!Array.isArray(raw)) return { reason: 'fleet must be an array' };
    if (raw.length !== FLEET.length) return { reason: `fleet needs ${FLEET.length} ships` };
    const fleet = [];
    for (const p of raw) {
      if (p === null || typeof p !== 'object' || Array.isArray(p)) return { reason: 'ship must be an object' };
      const keys = Object.keys(p);
      if (keys.length !== PLACEMENT_KEYS.length || !PLACEMENT_KEYS.every((k) => keys.includes(k))) {
        return { reason: 'ship has unexpected fields' };
      }
      fleet.push({ id: p.id, x: p.x, y: p.y, dir: p.dir });
    }
    return { fleet };
  } catch {
    return { reason: 'malformed fleet' };
  }
}

export class SalvoHub {
  /**
   * @param {{maxRooms?: number, maxRoomsPerIp?: number, holdMs?: number, idleMs?: number,
   *   sweepMs?: number, pickFirst?: () => number, log?: (text: string) => void}} [options]
   */
  constructor({
    maxRooms = 300,
    maxRoomsPerIp = 3,
    holdMs = 60_000,
    idleMs = 600_000,
    sweepMs = 10_000,
    pickFirst = () => randomInt(2),
    log = console.warn,
  } = {}) {
    this.options = { maxRooms, maxRoomsPerIp, holdMs, idleMs, sweepMs, pickFirst, log };
    /** @type {Map<string, object>} */
    this.rooms = new Map();
    this.lastLimitLog = 0;
    this.sweeper = setInterval(() => this.sweep(Date.now()), sweepMs);
    this.sweeper.unref?.();
  }

  close() {
    clearInterval(this.sweeper);
    // Closing sockets later run disconnect(); with no rooms left it has nothing to act on.
    this.rooms.clear();
  }

  attach(conn) {
    conn.sendJson({ t: 'welcome', v: 1 });
    conn.on('message', (text) => {
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        return this.fail(conn, 'that was not valid JSON');
      }
      if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.t !== 'string') {
        return this.fail(conn, 'malformed message');
      }
      try {
        this.handle(conn, message);
      } catch (error) {
        this.fail(conn, error?.message ?? 'something went wrong');
      }
      return undefined;
    });
    conn.on('close', () => {
      try {
        this.disconnect(conn, false);
      } catch (error) {
        this.options.log(`salvo: error while closing a connection: ${error?.message ?? error}`);
      }
    });
    // A reset from a client that vanished is normal; the close that follows handles the seat.
    conn.on('error', () => {});
  }

  fail(conn, message, code) {
    conn.sendJson(code ? { t: 'error', message, code } : { t: 'error', message });
  }

  /** One line a minute at most: a flood hitting a limit must not become a flood of log lines. */
  logLimit(text) {
    const now = Date.now();
    if (now - this.lastLimitLog < LIMIT_LOG_INTERVAL_MS) return;
    this.lastLimitLog = now;
    this.options.log(text);
  }

  /** Count a lookup that found nothing; the fifth miss on one connection cuts it off. */
  lookupFailed(conn, message, code) {
    conn.data.lookupMisses = (conn.data.lookupMisses ?? 0) + 1;
    if (conn.data.lookupMisses >= MAX_LOOKUP_MISSES) {
      this.fail(conn, 'too many failed attempts', 'rate_limited');
      conn.close(1008, 'too many failed lookups');
      return;
    }
    this.fail(conn, message, code);
  }

  handle(conn, message) {
    switch (message.t) {
      case 'create': return this.create(conn);
      case 'join': return this.join(conn, message);
      case 'resume': return this.resume(conn, message);
      case 'place':
      case 'fire':
      case 'rematch':
      case 'leave': {
        const where = this.locate(conn);
        if (!where) return this.fail(conn, 'create or join a room first', 'wrong_phase');
        if (message.t === 'place') return this.place(conn, where, message);
        if (message.t === 'fire') return this.fire(conn, where, message);
        if (message.t === 'rematch') return this.rematch(conn, where);
        return this.disconnect(conn, true);
      }
      default: return this.fail(conn, 'unknown message type');
    }
  }

  // --- room lifecycle --------------------------------------------------------

  /** The room and seat this connection currently holds, or null. */
  locate(conn) {
    const room = this.rooms.get(conn.data.salvoRoom);
    const seat = conn.data.salvoSeat;
    const member = room?.seats[seat];
    return member && member.conn === conn ? { room, seat, member } : null;
  }

  bind(conn, room, seat) {
    conn.data.salvoRoom = room.code;
    conn.data.salvoSeat = seat;
  }

  newMember(conn) {
    // ip is kept so create() can pick out this address's own dropped seats to free, not to tell whether the creator still holds a seat.
    return { conn, token: randomBytes(12).toString('hex'), connected: true, droppedAt: null, ip: conn.data.ip };
  }

  create(conn) {
    const current = this.locate(conn);
    const ip = conn.data.ip;
    // An address flagged as a proxy's (ipTrusted false) is shared by every player
    // behind it, so a per-address cap would lock them all out together.
    if (ip && conn.data.ipTrusted !== false) {
      let live = 0;
      for (const other of [...this.rooms.values()]) {
        if (other.creatorIp !== ip) continue;
        if (other === current?.room) {
          // Leaving it below frees only this seat; it lives on, and counts, if the other seat is held.
          if (other.seats[1 - current.seat]) live += 1;
          continue;
        }
        // Leftovers of this address (closed tabs) must not lock a shared address out
        // for the whole idle window. Held battles stay: their players may come back.
        // Nobody is connected there, so no conn.data can be left pointing at it. Only
        // this address's own dropped seats are freed: a seat held by another address
        // stays, and so does the room around it (freeSeat deletes a room it empties).
        if (other.phase !== 'battle' && !other.seats.some((m) => m?.connected)) {
          for (let i = 0; i < other.seats.length; i++) {
            const m = other.seats[i];
            if (m && !m.connected && m.ip === ip) this.freeSeat(other, i);
          }
          if (this.rooms.get(other.code) !== other) continue;
        }
        // A room counts against the address that created it for as long as any seat is
        // held, even after the creator leaves: otherwise create, let a friend join,
        // leave, repeat would mint rooms without limit.
        if (other.seats[0] || other.seats[1]) live += 1;
      }
      if (live >= this.options.maxRoomsPerIp) {
        this.logLimit(`salvo per-IP room cap reached by ${ip}`);
        return this.fail(conn, 'too many rooms from your connection', 'rate_limited');
      }
    }
    // After the per-address check, so a create it refuses evicts nothing, and after
    // its reclaim, which may already have freed the space. Both checks still run
    // before leaving the current room: a refused create should not cost the player
    // the seat they already have.
    if (this.rooms.size >= this.options.maxRooms) this.evictMemberless();
    if (this.rooms.size >= this.options.maxRooms) {
      return this.fail(conn, 'the server is full right now, try again in a few minutes', 'server_full');
    }
    if (current) this.disconnect(conn, true);
    let code = generateCode();
    while (this.rooms.has(code)) code = generateCode();
    const room = {
      code,
      seats: [this.newMember(conn), null],
      phase: 'waiting',
      fleets: [null, null],
      match: null,
      first: this.options.pickFirst() === 1 ? 1 : 0,
      rematch: [false, false],
      log: [],
      stats: freshStats(),
      creatorIp: ip,
      winner: null,
      endReason: null,
      emptySince: null,
    };
    this.rooms.set(code, room);
    this.bind(conn, room, 0);
    this.broadcast(room);
    return undefined;
  }

  join(conn, message) {
    const room = this.rooms.get(normaliseCode(message.code));
    if (!room) return this.lookupFailed(conn, 'no room with that code', 'no_room');
    const current = this.locate(conn);
    if (current?.room === room) {
      this.sendState(room, current.seat, null);
      return undefined;
    }
    // A room that has started, or is over with a seat empty, takes no newcomers either.
    if (room.phase !== 'waiting' || (room.seats[0] && room.seats[1])) {
      return this.fail(conn, 'that room is full', 'room_full');
    }
    if (current) this.disconnect(conn, true);
    const seat = room.seats[0] ? 1 : 0;
    room.seats[seat] = this.newMember(conn);
    room.phase = 'placing';
    room.emptySince = null;
    this.bind(conn, room, seat);
    this.broadcast(room);
    return undefined;
  }

  resume(conn, message) {
    const room = this.rooms.get(normaliseCode(message.code));
    const token = typeof message.token === 'string' ? message.token : '';
    const seat = room && token ? room.seats.findIndex((m) => m && m.token === token) : -1;
    if (seat < 0) return this.lookupFailed(conn, 'that seat is no longer held', 'resume_failed');

    const member = room.seats[seat];
    const current = this.locate(conn);
    if (current && (current.room !== room || current.seat !== seat)) this.disconnect(conn, true);
    if (member.conn !== conn) {
      // The old socket may be a half-dead one the heartbeat has not caught yet. Its
      // data is cleared first so its close does not read as a drop of the new seat.
      const old = member.conn;
      old.data.salvoRoom = null;
      old.data.salvoSeat = null;
      member.conn = conn;
      if (member.connected) old.close(4000, 'replaced');
    }
    member.connected = true;
    member.droppedAt = null;
    room.emptySince = null;
    this.bind(conn, room, seat);
    this.broadcast(room);
    return undefined;
  }

  /**
   * @param {boolean} explicit true for a leave (or moving to another room); a plain
   *   drop keeps the seat so the same player can resume.
   */
  disconnect(conn, explicit) {
    const where = this.locate(conn);
    conn.data.salvoRoom = null;
    conn.data.salvoSeat = null;
    if (!where) return;
    const { room, seat, member } = where;
    if (explicit) {
      if (room.phase === 'battle') this.forfeit(room, seat, 'left');
      this.freeSeat(room, seat);
      return;
    }
    member.connected = false;
    member.droppedAt = Date.now();
    this.broadcast(room);
  }

  /** The other seat wins. Revealing the fleets is safe now: nothing is left to hide. */
  forfeit(room, loser, reason) {
    const winner = 1 - loser;
    room.phase = 'over';
    room.winner = winner;
    room.endReason = reason;
    room.match = { ...room.match, winner };
    room.rematch = [false, false];
  }

  /**
   * Empty a seat for good. Waiting rooms die with their only player; a room
   * being placed goes back to waiting with the fleets cleared, keeping its code.
   */
  freeSeat(room, seat) {
    room.seats[seat] = null;
    room.rematch[seat] = false;
    if (!room.seats[0] && !room.seats[1]) {
      this.rooms.delete(room.code);
      return;
    }
    if (room.phase === 'placing') {
      room.phase = 'waiting';
      room.fleets = [null, null];
      room.match = null;
      room.log = [];
      room.stats = freshStats();
      room.winner = null;
      room.endReason = null;
      room.rematch = [false, false];
    }
    this.broadcast(room);
  }

  /**
   * Make room for one more. Held battles are the last to go: a player is still
   * entitled to resume them, while an abandoned lobby or finished game is not.
   */
  evictMemberless() {
    const lastSeen = (r) => Math.max(0, ...r.seats.map((m) => m?.droppedAt ?? 0));
    const idle = [...this.rooms.values()]
      .filter((r) => !r.seats.some((m) => m?.connected))
      .sort((a, b) => (a.phase === 'battle') - (b.phase === 'battle') || lastSeen(a) - lastSeen(b));
    for (const r of idle) {
      if (this.rooms.size < this.options.maxRooms) break;
      this.rooms.delete(r.code);
    }
  }

  // --- play ------------------------------------------------------------------

  place(conn, { room, seat }, message) {
    if (room.phase !== 'placing') return this.fail(conn, 'fleets can only be placed before the battle', 'wrong_phase');
    const cleaned = cleanFleet(message.fleet);
    const checked = cleaned.fleet ? validateFleet(cleaned.fleet) : { ok: false, reason: cleaned.reason };
    if (!checked.ok) return this.fail(conn, checked.reason, 'bad_fleet');
    room.fleets[seat] = cleaned.fleet;
    if (room.fleets[0] && room.fleets[1]) {
      room.match = createMatch({ fleets: room.fleets, first: room.first });
      room.phase = 'battle';
      // The hold promise starts when the battle does: a seat that dropped while placing
      // would otherwise carry its old droppedAt and be forfeited by the next sweep, with
      // a first frame whose holdUntil is already in the past.
      const now = Date.now();
      for (const m of room.seats) if (m && !m.connected) m.droppedAt = now;
    }
    this.broadcast(room);
    return undefined;
  }

  fire(conn, { room, seat }, message) {
    if (room.phase !== 'battle') return this.fail(conn, 'there is no battle to fire in', 'wrong_phase');
    if (room.match.turn !== seat) return this.fail(conn, 'not your turn', 'not_your_turn');
    const { x, y } = message;
    const result = shoot(room.match, seat, x, y);
    if (result.error) return this.fail(conn, result.error, 'bad_shot');

    room.match = result.match;
    room.stats[seat].shots += 1;
    if (result.result !== 'miss') room.stats[seat].hits += 1;
    const shot = { by: seat, x, y, result: result.result };
    const entry = { seat, x, y, result: result.result };
    if (result.shipId) {
      shot.shipId = result.shipId;
      entry.shipId = result.shipId;
    }
    room.log.push(entry);
    if (result.match.winner !== null) {
      room.phase = 'over';
      room.winner = result.match.winner;
      room.endReason = 'sunk';
      room.rematch = [false, false];
    }
    this.broadcast(room, shot);
    return undefined;
  }

  rematch(conn, { room, seat }) {
    if (room.phase !== 'over') return this.fail(conn, 'a rematch needs a finished game', 'wrong_phase');
    if (!room.seats[0] || !room.seats[1]) return this.fail(conn, 'your opponent has left', 'wrong_phase');
    // This seat already has that state; a repeat would re-broadcast a large frame to the opponent each time.
    if (room.rematch[seat]) return undefined;
    room.rematch[seat] = true;
    if (room.rematch[0] && room.rematch[1]) {
      room.phase = 'placing';
      room.fleets = [null, null];
      room.match = null;
      room.log = [];
      room.stats = freshStats();
      room.first = 1 - room.first;
      room.winner = null;
      room.endReason = null;
      room.rematch = [false, false];
    }
    this.broadcast(room);
    return undefined;
  }

  // --- frames ----------------------------------------------------------------

  broadcast(room, shot = null) {
    for (let seat = 0; seat < 2; seat++) this.sendState(room, seat, shot);
  }

  sendState(room, seat, shot) {
    const member = room.seats[seat];
    if (!member?.connected) return;
    try {
      member.conn.sendJson(this.stateFor(room, seat, shot));
    } catch (error) {
      this.options.log(`salvo: could not send to a seat: ${error?.message ?? error}`);
    }
  }

  /** The frame one seat sees; the opponent's fleet is never in it before the game ends. */
  stateFor(room, seat, shot) {
    const me = room.seats[seat];
    const other = room.seats[1 - seat];
    const holding = room.phase === 'battle' && other && !other.connected && other.droppedAt !== null;
    return {
      t: 'state',
      v: 1,
      code: room.code,
      token: me.token,
      seat,
      phase: room.phase,
      opponent: { present: !!other, connected: !!other?.connected },
      placed: [!!room.fleets[0], !!room.fleets[1]],
      fleet: room.fleets[seat] ? room.fleets[seat].map((p) => ({ ...p })) : null,
      view: room.match ? seatView(room.match, seat) : null,
      log: room.log.map((e) => ({ ...e })),
      stats: room.stats.map((s) => ({ ...s })),
      shot: shot ? { ...shot } : null,
      rematch: [...room.rematch],
      winner: room.winner,
      endReason: room.endReason,
      holdUntil: holding ? other.droppedAt + this.options.holdMs : null,
    };
  }

  // --- time ------------------------------------------------------------------

  sweep(now) {
    // Snapshot: a room can be deleted while an earlier one is being handled.
    for (const room of [...this.rooms.values()]) {
      if (this.rooms.get(room.code) !== room) continue;
      try {
        this.sweepRoom(room, now);
      } catch (error) {
        this.options.log(`salvo: sweep error in room ${room.code}: ${error?.message ?? error}`);
      }
    }
  }

  sweepRoom(room, now) {
    const { holdMs, idleMs } = this.options;
    const droppedFor = (seat) => {
      const m = room.seats[seat];
      return m && !m.connected && m.droppedAt !== null ? now - m.droppedAt : -1;
    };
    // Oldest drop first, so when both expire together the one gone longest forfeits.
    const byAge = () => [0, 1].sort((a, b) => droppedFor(b) - droppedFor(a));

    if (room.phase === 'battle') {
      const loser = byAge().find((seat) => droppedFor(seat) >= holdMs);
      if (loser !== undefined) {
        this.forfeit(room, loser, 'timeout');
        this.broadcast(room);
      }
    }
    if (room.phase !== 'battle') {
      for (const seat of byAge()) {
        if (droppedFor(seat) < idleMs || !room.seats[seat]) continue;
        this.freeSeat(room, seat);
        if (this.rooms.get(room.code) !== room) return;
      }
    }
    // Safety net: whatever else is left, a room nobody is connected to does not live for ever.
    if (room.seats.some((m) => m?.connected)) {
      room.emptySince = null;
    } else {
      room.emptySince ??= now;
      if (now - room.emptySince >= idleMs) this.rooms.delete(room.code);
    }
  }
}
