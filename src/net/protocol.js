/**
 * The wire protocol for local network play. Shared by the browser client and the
 * Node host so both ends agree on the spelling in one place.
 *
 * Everything is JSON text. The host is authoritative: it shuffles, it validates
 * every action against the same rules module the client uses, and it sends each
 * seat only its own hand.
 */

import { DEFAULT_ROOM_CURRENCY } from '../core/currency.js';

export const C2S = {
  HELLO: 'hello',
  CREATE: 'create',
  JOIN: 'join',
  SETTINGS: 'settings',
  START: 'start',
  BID: 'bid',
  PLAY: 'play',
  PASS: 'pass',
  AGAIN: 'again',
  LEAVE: 'leave',
  CHAT: 'chat',
  RESUME: 'resume',         // reclaim a held seat with the token from the ROOM frame
  SET_GAME: 'set_game',     // host switches the room's game between hands ({game})
  SIT: 'sit',               // take a free seat ({seat}); a spectator or a seated player moving
  STAND: 'stand',           // give up a seat and watch; the host may pass {id} to stand someone else
  TO_LOBBY: 'to_lobby',     // host leaves a finished hand's result and returns the room to its lobby
  // Blackjack keeps its own spellings: STAND above already means "move to the watchers".
  BJ_BET: 'bj_bet',         // a seated player's standing bet ({amount}); applies from the next deal
  BJ_RUN: 'bj_run',         // run on an opening 15
  BJ_HIT: 'bj_hit',         // a player's hit on their turn, or the banker's draw in the banker phase
  BJ_STAND: 'bj_stand',
  BJ_OPEN: 'bj_open',       // the banker opens a player's hand ({seat}: room seat 1-4)
  HOLDEM_ACT: 'holdem_act', // a Hold'em move ({action: {type, amount?}})
  NIU_SHOW: 'niu_show',     // show your Niu Niu hand (the banker's too, once every player has)
  GATE_ACT: 'gate_act',     // an In Between turn ({action: {type: 'bet'|'pass', amount?}})
};

export const S2C = {
  WELCOME: 'welcome',
  ROOM: 'room',
  VIEW: 'view',
  EVENT: 'event',
  RESULT: 'result',
  ERROR: 'error',
  CHAT: 'chat',
};

/** Seats at the table, per game. The host can switch a room's game between hands (SET_GAME). */
export const SEATS_BY_GAME = { doudizhu: 3, big2: 4, blackjack: 5, texas: 6, niu: 5, dragongate: 6 };

/**
 * Seated players plus spectators in one room. Spectators cost the server a socket
 * and a ROOM frame per change but no game state, so the cap only has to stop one
 * room hoarding connections, not to size a table.
 */
export const MAX_MEMBERS = 8;

/**
 * Smallest starting stack a Big Two room can have. The per-card rate is pot / 10
 * and a pot is a fraction of the stack, so anything smaller rounds the rate to nothing.
 */
export const BIG2_MIN_STACK = 100;

/** Smallest Hold'em stack: a big blind is a hundredth of it and never under 2. */
export const TEXAS_MIN_STACK = 200;

/** One starting stack suggested for every game, so switching games never asks for a new one. */
export const SUGGESTED_STACK = 1_000;
export const STACK_PRESETS = [500, 1_000, 2_000, 5_000];

/** Smallest stack each game still plays sensibly with. */
export function minStackFor(game) {
  if (game === 'big2') return BIG2_MIN_STACK;
  if (game === 'texas') return TEXAS_MIN_STACK;
  return 50;
}

/** How many of a game's pots make a stack, for a room that names a pot and no stack. */
const STACK_PER_POT = { doudizhu: 50, big2: 10, blackjack: 50, texas: 100, niu: 50, dragongate: 50 };

/**
 * The pot a room should play for with this stack. Big Two stakes move in tens and
 * its rate is pot / 10, so a card costs a hundredth of the stack.
 */
export function potForStack(game, stack) {
  // Hold'em's pot is the big blind, kept even so the small blind is exactly half: a stack of about 100 big blinds.
  if (game === 'texas') return Math.max(2, Math.round(stack / 200) * 2);
  return game === 'big2'
    ? Math.max(10, Math.round(stack / 100) * 10)
    : Math.max(1, Math.round(stack / STACK_PER_POT.doudizhu));
}

/** Seats the room's table has: the three-handed Big Two variants seat three. */
export function seatsFor(settings) {
  if (settings.game === 'big2' && settings.big2Table !== 'four13') return 3;
  return SEATS_BY_GAME[settings.game];
}

/** Games a host may run without bots in the empty seats. */
export const BOTS_OPTIONAL = ['blackjack', 'texas', 'niu', 'dragongate'];

export function fillsBots(settings) {
  return !BOTS_OPTIONAL.includes(settings.game) || settings.fillBots !== false;
}

/**
 * Why a hand cannot be dealt, or null. `seats` is in seat order. Shared so the
 * host's button and the server agree.
 */
export function dealProblem(settings, seats) {
  const seated = (seat) => Boolean(seat.taken && seat.connected);
  if (!seats.some(seated)) return 'nobody is sitting at the table';
  // Seat 0 is the banker; a round needs someone betting against it.
  if (settings.game === 'blackjack' && !fillsBots(settings)
    && !seats.slice(1, 5).some((seat) => seated(seat) && seat.chips >= 1)) {
    return 'Ban Luck needs someone in a player seat';
  }
  if (settings.game === 'texas') {
    const bots = fillsBots(settings);
    const funded = seats.filter((seat) => (seated(seat) ? seat.chips > 0 : bots)).length;
    if (funded < 2) return 'Hold’em needs two players with coins';
  }
  // Checked with bots on too: four broke players would leave the engine an empty table.
  if (settings.game === 'niu') {
    const bots = fillsBots(settings);
    if (!seats.slice(1, 5).some((seat) => (seated(seat) ? seat.chips >= 1 : bots))) {
      return 'Niu Niu needs someone in a player seat';
    }
  }
  if (settings.game === 'dragongate') {
    const bots = fillsBots(settings);
    // A bot is dealt in with a full starting stack; an empty chair has nothing.
    const stack = (seat) => (seated(seat) ? seat.chips : bots ? settings.startingChips : 0);
    if (seats.filter((seat) => stack(seat) >= settings.pot).length < 2) return 'In Between needs two players with coins';
  }
  return null;
}

/** A blackjack room's bet range: the pot is the table minimum, the ceiling ten of them. */
export function blackjackLimits(settings) {
  return { min: settings.pot, max: settings.pot * 10 };
}

/** Games with a banker in seat 0 and a standing bet in the player seats. */
export const BANKER_GAMES = ['blackjack', 'niu'];

/** The bet range of a banker game, or null for a game without standing bets. */
export function betLimits(settings) {
  if (settings.game === 'blackjack') return blackjackLimits(settings);
  if (settings.game === 'niu') return { min: settings.pot, max: settings.pot * 5 };
  return null;
}

/** The stake a purse really plays for a standing bet. A short purse lowers the floor too. */
export function clampBet(limits, bet, chips) {
  const low = Math.min(limits.min, chips);
  return Math.max(low, Math.min(Math.min(limits.max, chips), Math.round(bet ?? limits.min)));
}

const knownGame = (id) => (Object.hasOwn(SEATS_BY_GAME, id) ? id : 'doudizhu');

/** Big Two table options; the first of each is the default. */
const BIG2_TABLES = ['four13', 'three17', 'three13'];
const BIG2_LEFTOVERS = ['discard', 'diamond'];

/** Defaults for a new room of `game`; an unknown game gets Dou Di Zhu's. */
export function defaultSettings(game = 'doudizhu') {
  const id = knownGame(game);
  const base = {
    game: id,
    // A room deals out its own temporary coins rather than touching anybody's
    // single-player purse. Always silver; see core/currency.js.
    currency: DEFAULT_ROOM_CURRENCY,
    pot: potForStack(id, SUGGESTED_STACK),
    startingChips: SUGGESTED_STACK,
  };
  if (id === 'doudizhu') {
    base.baseMultiplier = 2;
    // Matches core/economy.js's HAND_CAP_FACTOR: doubled alongside the multiplier
    // itself now that the base is a real factor rather than a floor, so an
    // ordinary bomb or two still settles in full at the default room settings.
    base.capFactor = 100;
  }
  base.botSkill = 'steady';
  // Kept for every game, so a host who switches games and back finds them as they were.
  base.big2Table = BIG2_TABLES[0];
  base.big2Leftover = BIG2_LEFTOVERS[0];
  base.fillBots = true;
  return base;
}

export const DEFAULT_SETTINGS = defaultSettings('doudizhu');

export const SETTING_LIMITS = {
  // Low minimums on purpose: a room keeping score in ringgit wants a pot of 5,
  // not 5,000. Amounts are whole units in every currency.
  pot: { min: 1, max: 10_000_000, step: 1 },
  startingChips: { min: 1, max: 1_000_000_000, step: 10 },
};

/**
 * Every skill id any game's ai.js offers. Listed here because the browser loads
 * this file without the AI modules.
 */
export const BOT_SKILLS = ['novice', 'casual', 'steady', 'sharp', 'expert', 'master', 'grandmaster'];

/**
 * A typed amount, or NaN. Number() alone reads null (what JSON makes of NaN),
 * blank strings, arrays and booleans as real stacks.
 */
export function amountOf(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
}

/** Clamp whatever a host typed into something the table can actually run. */
export function sanitiseSettings(input = {}) {
  const game = knownGame(input.game);
  const out = defaultSettings(game);
  // The host no longer picks a coin or tunes the multiplier: the create form
  // doesn't offer them, and an older client that still sends them is ignored
  // here so every room plays the same way.
  out.currency = DEFAULT_ROOM_CURRENCY;
  const clamp = (key, value) => {
    const limit = SETTING_LIMITS[key];
    // Whole units only: the engines refuse a fractional ante or bet.
    return Math.min(limit.max, Math.max(limit.min, Math.round(value)));
  };
  // Either amount can be derived from the other; with neither, the defaults stand.
  const pot = amountOf(input.pot);
  const stack = amountOf(input.startingChips);
  if (Number.isFinite(stack)) {
    out.startingChips = clamp('startingChips', stack);
    out.pot = clamp('pot', Number.isFinite(pot) ? pot : potForStack(game, out.startingChips));
  } else if (Number.isFinite(pot)) {
    out.pot = clamp('pot', pot);
    out.startingChips = clamp('startingChips', out.pot * STACK_PER_POT[game]);
  }
  // baseMultiplier and capFactor stay at the defaults set above; Big Two
  // settles by cards left and has neither.
  if (BOT_SKILLS.includes(input.botSkill)) out.botSkill = input.botSkill;
  if (BIG2_TABLES.includes(input.big2Table)) out.big2Table = input.big2Table;
  if (BIG2_LEFTOVERS.includes(input.big2Leftover)) out.big2Leftover = input.big2Leftover;
  out.fillBots = input.fillBots !== false;
  return out;
}

export function encode(message) {
  return JSON.stringify(message);
}

/** Never throws: a malformed frame comes back as null and is dropped. */
export function decode(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && typeof value.t === 'string' ? value : null;
  } catch {
    return null;
  }
}
