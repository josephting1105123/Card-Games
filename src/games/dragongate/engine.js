/**
 * In Between (射龙门): a gate of two cards, and a bet that the third falls
 * strictly inside it. A pure state machine; bots live in ai.js and the screen
 * drives the pauses by calling advance().
 */

import { makeDeck52 } from '../../core/cards.js';
import { makeRng, randInt, shuffle } from '../../core/rng.js';

export const Phase = { GATE: 'gate', SKIP: 'skip', SHOWN: 'shown', FINISHED: 'finished' };
export const LAPS = 5;

/** The shared deck ranks A high and 2 above it; here A is 1 and 2 is 2. */
export function gateRank(card) {
  if (card.rank === 14) return 1;
  if (card.rank === 15) return 2;
  return card.rank;
}

export function createRound({ seed, players, ante, laps = LAPS }) {
  if (!Number.isInteger(ante) || ante <= 0) throw new Error('ante must be a positive whole number');
  if (!Number.isInteger(laps) || laps <= 0) throw new Error('laps must be a positive whole number');

  const seats = players.map((p) => {
    const funded = p.stack >= ante;
    return {
      ...p,
      stack: funded ? p.stack - ante : p.stack,
      startStack: p.stack,
      anted: funded,
      sittingOut: !funded,
      last: null,
    };
  });
  const funded = seats.map((p, i) => (p.anted ? i : -1)).filter((i) => i >= 0);
  if (funded.length < 2) throw new Error('In Between needs two players with coins');

  const rng = makeRng(seed);
  const at = randInt(rng, funded.length);
  // Play order from the random first seat; the leftover split follows it too.
  const order = [...funded.slice(at), ...funded.slice(0, at)];

  const state = {
    game: 'dragongate',
    phase: Phase.GATE,
    turn: order[0],
    order,
    turnsTaken: 0,
    lap: 1,
    laps,
    pot: ante * funded.length,
    ante,
    gate: [],
    third: null,
    outcome: null,
    log: [],
    players: seats,
    result: null,
    rng,
    deck: shuffle(makeDeck52(), rng),
    seen: [],
  };
  dealGate(state);
  return state;
}

function dealGate(state) {
  // Three, so that the gate on the table can always be followed by a third card.
  if (state.deck.length < 3) {
    state.deck = shuffle(makeDeck52(), state.rng);
    state.seen = [];
    state.log.push({ type: 'shuffle' });
  }
  const cards = [state.deck.pop(), state.deck.pop()];
  state.seen.push(...cards);
  state.gate = cards.sort((a, b) => gateRank(a) - gateRank(b));
  state.third = null;
  state.outcome = null;
  state.players[state.turn].last = null;

  const width = gateRank(state.gate[1]) - gateRank(state.gate[0]);
  if (width > 1) {
    state.phase = Phase.GATE;
    return;
  }
  const kind = width === 0 ? 'pair' : 'nogap';
  state.phase = Phase.SKIP;
  state.outcome = { kind };
  state.players[state.turn].last = { type: 'skip', kind };
  state.log.push({ type: 'skip', seat: state.turn, kind });
}

export function legalActions(state, seat) {
  if (state.phase !== Phase.GATE || seat !== state.turn) return null;
  const minBet = Math.min(state.ante, state.pot);
  // A post costs double, so half the stack is the most that can be covered.
  const maxBet = Math.min(state.pot, Math.floor(state.players[seat].stack / 2));
  const canBet = maxBet >= minBet;
  return { canBet, minBet: canBet ? minBet : 0, maxBet: canBet ? maxBet : 0, canPass: true };
}

export function act(state, seat, action) {
  const legal = legalActions(state, seat);
  if (!legal) return { ok: false, error: 'It is not your turn' };
  const player = state.players[seat];

  if (action?.type === 'pass') {
    player.last = { type: 'pass' };
    state.log.push({ type: 'pass', seat });
    endTurn(state);
    return { ok: true };
  }
  if (action?.type !== 'bet') return { ok: false, error: 'Unknown action' };
  if (!legal.canBet) return { ok: false, error: 'You cannot bet on this gate' };
  const { amount } = action;
  if (!Number.isInteger(amount) || amount < legal.minBet || amount > legal.maxBet) {
    return { ok: false, error: `Bet from ${legal.minBet} to ${legal.maxBet}` };
  }

  const third = state.deck.pop();
  state.seen.push(third);
  const rank = gateRank(third);
  const low = gateRank(state.gate[0]);
  const high = gateRank(state.gate[1]);
  const kind = rank > low && rank < high ? 'in' : rank === low || rank === high ? 'post' : 'out';
  const moved = kind === 'post' ? amount * 2 : amount;
  const toPlayer = kind === 'in' ? moved : -moved;
  player.stack += toPlayer;
  state.pot -= toPlayer;

  state.third = third;
  state.outcome = { kind, bet: amount, moved };
  state.phase = Phase.SHOWN;
  player.last = { type: 'bet', amount, kind, moved };
  state.log.push({ type: 'bet', seat, amount, kind, moved });
  return { ok: true };
}

/** The house step: leave a skipped gate or a revealed card behind. */
export function advance(state) {
  if (state.phase !== Phase.SKIP && state.phase !== Phase.SHOWN) {
    return { ok: false, error: 'Nothing to advance' };
  }
  endTurn(state);
  return { ok: true };
}

function endTurn(state) {
  state.turnsTaken++;
  const n = state.order.length;
  // Emptied is checked first: a whole-pot win on the last turn is still a win.
  if (state.pot === 0) return finish(state, 'emptied');
  if (state.turnsTaken >= n * state.laps) return finish(state, 'laps');
  state.turn = state.order[state.turnsTaken % n];
  state.lap = Math.floor(state.turnsTaken / n) + 1;
  dealGate(state);
}

function finish(state, reason) {
  const shares = state.players.map(() => 0);
  const n = state.order.length;
  const each = Math.floor(state.pot / n);
  const spare = state.pot % n;
  state.order.forEach((seat, i) => {
    shares[seat] = each + (i < spare ? 1 : 0);
    state.players[seat].stack += shares[seat];
  });
  state.pot = 0;
  state.phase = Phase.FINISHED;
  state.result = { net: state.players.map((p) => p.stack - p.startStack), reason, shares };
  state.log.push({ type: 'end', reason });
}

/** Everything but what would give away the cards to come: the deck and the rng. */
export function seatView(state, seat) {
  const { rng, deck, ...open } = state;
  // The seed is never stored on the state, so the rest is safe to send.
  return {
    ...structuredClone(open),
    seat,
    deckLeft: deck.length,
    legal: legalActions(state, seat),
  };
}
