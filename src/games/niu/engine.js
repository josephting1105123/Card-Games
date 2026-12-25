/**
 * One hand of Niu Niu: a banker against up to four seats. Pure state, no DOM,
 * because the LAN host runs it too.
 *
 * Two numberings: showSeat() takes a player index 0..3, while everything that
 * has to include the banker (views, nets, bot callbacks) uses table seats,
 * 0 = banker and 1..4 = players.
 */

import { makeDeck52 } from '../../core/cards.js';
import { makeRng, randInt, shuffle } from '../../core/rng.js';
import { compare, evaluate } from './rules.js';

export const SEAT_COUNT = 4;
const HAND_SIZE = 5;
const BOT_BET_STEPS = 5;
const BOT_NAMES = ['Azman', 'Bee', 'Chandra', 'Farid'];

function makeSeat(name, isHuman, bet) {
  return { name, isHuman, bet, cards: [], shown: false, hand: null, result: null, payout: 0 };
}

/**
 * @param {object} args
 * @param {number|string} args.seed
 * @param {{min: number, max?: number}} args.limits
 * @param {Array<null|{name?: string, isHuman?: boolean, bet?: number}>} args.seats length 4
 * @param {boolean} [args.bankerIsHuman]
 */
export function startRound({ seed, limits, seats, bankerIsHuman }) {
  if (seats.length !== SEAT_COUNT) throw new Error('niu: seats must have length 4');
  if (seats.every((s) => !s)) throw new Error('niu: no seat is filled');
  const rng = makeRng(seed);
  // A table whose ladder is shorter than five minimums (rescue) caps the bots too.
  const steps = Math.min(BOT_BET_STEPS, Math.floor((limits.max ?? Infinity) / limits.min));

  const players = seats.map((seat, i) => {
    if (!seat) return null;
    const bet = seat.isHuman ? seat.bet : (1 + randInt(rng, steps)) * limits.min;
    // A bad bet would turn every payout into NaN and lose coins silently.
    if (!Number.isInteger(bet) || bet <= 0) throw new Error(`niu: bad bet at seat ${i}`);
    return makeSeat(seat.name || BOT_NAMES[i], !!seat.isHuman, bet);
  });
  const banker = makeSeat('Banker', !!bankerIsHuman, 0);

  const deck = shuffle(makeDeck52(), rng);
  for (let pass = 0; pass < HAND_SIZE; pass++) {
    for (const p of players) if (p) p.cards.push(deck.pop());
    banker.cards.push(deck.pop());
  }

  return {
    variant: 'niu',
    limits,
    bankerIsHuman: !!bankerIsHuman,
    phase: 'players',
    banker,
    players,
  };
}

function reveal(seat) {
  seat.shown = true;
  seat.hand = evaluate(seat.cards);
}

/** Show player index 0..3. Any unshown seat, in any order. */
export function showSeat(round, i) {
  if (round.phase !== 'players') return { ok: false, error: 'Not the players’ turn' };
  const seat = Number.isInteger(i) ? round.players[i] : null;
  if (!seat) return { ok: false, error: 'No such seat' };
  if (seat.shown) return { ok: false, error: 'Already shown' };
  reveal(seat);
  if (round.players.every((p) => !p || p.shown)) round.phase = 'banker';
  return { ok: true };
}

/** The banker shows last, which settles every seat. */
export function showBanker(round) {
  if (round.phase !== 'banker') return { ok: false, error: 'Not the banker’s turn' };
  const { banker } = round;
  reveal(banker);
  let net = 0;
  for (const p of round.players) {
    if (!p) continue;
    // Keys never tie: the high card settles it and no card is dealt twice.
    const wins = compare(p.hand.key, banker.hand.key) > 0;
    p.result = wins ? 'win' : 'lose';
    p.payout = wins ? p.bet * p.hand.multiple : -p.bet * banker.hand.multiple;
    net -= p.payout;
  }
  banker.payout = net;
  banker.result = net >= 0 ? 'win' : 'lose';
  round.phase = 'settled';
  return { ok: true };
}

/**
 * Show one bot hand, if one is due.
 * @param {(seat: number) => boolean} isBotSeat asked with table seats 1..4
 * @param {boolean} bankerIsBot
 * @returns {number|null} the table seat that showed
 */
export function botStep(round, isBotSeat, bankerIsBot) {
  if (round.phase === 'players') {
    const i = round.players.findIndex((p, n) => p && !p.shown && isBotSeat(n + 1));
    if (i < 0) return null;
    showSeat(round, i);
    return i + 1;
  }
  if (round.phase === 'banker' && bankerIsBot) {
    showBanker(round);
    return 0;
  }
  return null;
}

function seatAt(round, seat) {
  if (seat === 0) return round.banker;
  return round.players[seat - 1] ?? null;
}

/** The round as one table seat may see it; any other viewer sees no hidden card. */
export function seatView(round, viewer) {
  const mask = (p, seat) => {
    if (!p) return null;
    const open = p.shown || seat === viewer;
    return {
      ...p,
      cards: open ? [...p.cards] : p.cards.map(() => null),
      hand: p.shown ? p.hand : null,
    };
  };
  const own = seatAt(round, viewer);
  const due = viewer === 0 ? 'banker' : 'players';
  return {
    variant: round.variant,
    limits: round.limits,
    bankerIsHuman: round.bankerIsHuman,
    phase: round.phase,
    banker: mask(round.banker, 0),
    players: round.players.map((p, i) => mask(p, i + 1)),
    you: {
      canShow: !!own && !own.shown && round.phase === due,
      hand: own ? evaluate(own.cards) : null,
    },
  };
}

/** Signed coins for one table seat; 0 until the hand is settled. */
export function roundNet(round, viewer) {
  return seatAt(round, viewer)?.payout ?? 0;
}
