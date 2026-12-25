import test from 'node:test';
import assert from 'node:assert/strict';

import { makeDeck52 } from '../src/core/cards.js';
import { makeRng, randInt } from '../src/core/rng.js';
import { act, advance, createRound, gateRank, legalActions, seatView } from '../src/games/dragongate/engine.js';
import { SKILLS, botTurn, chooseAction, odds, skillByName } from '../src/games/dragongate/ai.js';
import { TABLES, buyIn, minBuyIn, tableAccess, tableById } from '../src/games/dragongate/tables.js';

/** A card by this game's rank (A=1 .. K=13). */
const card = (rank, suit = 0) =>
  makeDeck52().filter((c) => gateRank(c) === rank)[suit];

const seat = (stack, extra = {}) => ({ name: 'p', isHuman: false, isBot: true, skill: 'steady', stack, ...extra });

const round = (stacks, extra = {}) =>
  createRound({ seed: 's', players: stacks.map((s) => seat(s)), ante: 100, ...extra });

const total = (s) => s.pot + s.players.reduce((sum, p) => sum + p.stack, 0);

/** Put a known gate on the table and, on top of the deck, a known third card. */
function rig(state, low, high, third) {
  state.gate = [card(low), card(high, 1)];
  state.phase = 'gate';
  state.outcome = null;
  if (third !== undefined) state.deck.push(card(third, 2));
}

const snapshot = (s) => JSON.stringify(s);

test('antes: funded seats pay, the rest sit out, two are needed', () => {
  const s = round([1000, 99, 100]);
  assert.equal(s.pot, 200);
  assert.deepEqual(s.players.map((p) => [p.stack, p.startStack, p.anted, p.sittingOut]), [
    [900, 1000, true, false], [99, 99, false, true], [0, 100, true, false],
  ]);
  assert.ok(!s.order.includes(1));
  assert.throws(() => round([1000, 99]));
});

test('a pair or no gap refuses both actions, moves nothing and passes the turn on', () => {
  for (const [kind, a, b] of [['pair', 7, 7], ['nogap', 5, 6], ['nogap', 1, 2], ['nogap', 12, 13]]) {
    let s;
    for (let i = 0; !s && i < 5000; i++) {
      const t = createRound({ seed: `skip-${i}`, players: [seat(1000), seat(1000), seat(1000)], ante: 100 });
      if (t.phase === 'skip' && gateRank(t.gate[0]) === a && gateRank(t.gate[1]) === b) s = t;
    }
    assert.ok(s, `no ${a}-${b} gate found`);
    assert.equal(s.outcome.kind, kind);
    const turn = s.turn;
    const before = snapshot(s);
    assert.equal(legalActions(s, turn), null);
    assert.equal(act(s, turn, { type: 'bet', amount: 100 }).ok, false);
    assert.equal(act(s, turn, { type: 'pass' }).ok, false);
    assert.equal(snapshot(s), before);
    assert.equal(advance(s).ok, true);
    assert.equal(s.turn, s.order[1]);
    assert.equal(s.turnsTaken, 1);
    assert.equal(s.pot, 300);
    assert.deepEqual(s.players.map((p) => p.stack), [900, 900, 900]);
  }
});

test('in, out and post move exactly the right coins', () => {
  for (const [third, kind, delta] of [[7, 'in', 150], [12, 'out', -150], [1, 'out', -150], [3, 'post', -300], [10, 'post', -300]]) {
    const s = round([1000, 1000, 1000]);
    const turn = s.turn;
    rig(s, 3, 10, third);
    assert.equal(act(s, turn, { type: 'bet', amount: 150 }).ok, true);
    assert.equal(s.phase, 'shown');
    assert.deepEqual(s.outcome, { kind, bet: 150, moved: Math.abs(delta) });
    assert.equal(s.players[turn].stack, 900 + delta);
    assert.equal(s.pot, 300 - delta);
    assert.equal(total(s), 3000);
  }
});

test('bad bets and wrong seats are refused with the state unchanged', () => {
  const s = round([1000, 1000, 1000]);
  rig(s, 2, 12);
  const before = snapshot(s);
  for (const amount of [NaN, 100.5, -100, 0, 99, 301, '150', Infinity, undefined, null]) {
    assert.equal(act(s, s.turn, { type: 'bet', amount }).ok, false, String(amount));
  }
  for (const action of [null, undefined, {}, { type: 'raise' }]) assert.equal(act(s, s.turn, action).ok, false);
  assert.equal(act(s, (s.turn + 1) % 3, { type: 'bet', amount: 100 }).ok, false);
  assert.equal(act(s, (s.turn + 1) % 3, { type: 'pass' }).ok, false);
  assert.equal(advance(s).ok, false);
  assert.equal(snapshot(s), before);
});

test('bet limits: half the stack, the pot, and pass only when broke', () => {
  const s = round([1000, 1000]);
  rig(s, 2, 12);
  s.players[s.turn].stack = 301;
  assert.deepEqual(legalActions(s, s.turn), { canBet: true, minBet: 100, maxBet: 150, canPass: true });
  s.players[s.turn].stack = 199;
  assert.equal(legalActions(s, s.turn).canBet, false);
  s.players[s.turn].stack = 0;
  assert.equal(legalActions(s, s.turn).canBet, false);
  assert.equal(act(s, s.turn, { type: 'bet', amount: 0 }).ok, false);
  assert.equal(act(s, s.turn, { type: 'pass' }).ok, true);
  s.players[s.turn].stack = 5000;
  s.pot = 40;
  rig(s, 2, 12);
  assert.deepEqual(legalActions(s, s.turn), { canBet: true, minBet: 40, maxBet: 40, canPass: true });
});

test('winning the whole pot ends the round as emptied, even on the last turn', () => {
  for (const lastTurn of [false, true]) {
    const s = round([1000, 1000, 1000]);
    if (lastTurn) s.turnsTaken = 14;
    const turn = s.turn;
    rig(s, 2, 12, 7);
    assert.equal(act(s, turn, { type: 'bet', amount: 300 }).ok, true);
    assert.equal(s.phase, 'shown');
    assert.equal(s.pot, 0);
    assert.equal(advance(s).ok, true);
    assert.equal(s.phase, 'finished');
    assert.equal(s.result.reason, 'emptied');
    assert.deepEqual(s.result.shares, [0, 0, 0]);
    assert.equal(s.result.net[turn], 200);
    assert.equal(botTurn(s, makeRng(1)), null);
    assert.equal(advance(s).ok, false);
  }
});

test('five laps is five turns each, then an even split with the remainder from the first seat', () => {
  let s;
  for (let i = 0; !s; i++) {
    const t = createRound({ seed: `split-${i}`, players: [seat(1000), seat(50), seat(1000), seat(1000)], ante: 100 });
    if (t.order[0] !== 0) s = t;
  }
  s.pot += 2;
  const turns = [0, 0, 0, 0];
  while (s.phase !== 'finished') {
    turns[s.turn]++;
    assert.ok(s.lap <= 5);
    assert.equal(s.lap, turns[s.turn]);
    const res = s.phase === 'gate' ? act(s, s.turn, { type: 'pass' }) : advance(s);
    assert.equal(res.ok, true);
  }
  assert.deepEqual(turns, [5, 0, 5, 5]);
  assert.equal(s.result.reason, 'laps');
  assert.equal(s.lap, 5);
  assert.equal(s.pot, 0);
  const expected = [0, 0, 0, 0];
  s.order.forEach((p, i) => { expected[p] = i < 2 ? 101 : 100; });
  assert.deepEqual(s.result.shares, expected);
  assert.deepEqual(s.result.net, expected.map((x) => (x ? x - 100 : 0)));
});

test('the deck is reshuffled mid-round when fewer than three cards remain', () => {
  const s = round([1000, 1000]);
  s.deck.length = 2;
  s.phase = 'shown';
  advance(s);
  assert.equal(s.deck.length, 50);
  assert.equal(s.seen.length, 2);
  assert.equal(new Set([...s.deck, ...s.seen].map((c) => c.id)).size, 52);
  s.deck.length = 3;
  s.phase = 'shown';
  advance(s);
  assert.equal(s.deck.length, 1);
  assert.equal(s.seen.length, 4);
});

test('seatView hides the deck and is a copy', () => {
  const s = round([1000, 1000]);
  const view = seatView(s, s.turn);
  for (const key of ['deck', 'rng', 'seed']) assert.equal(key in view, false);
  assert.equal(view.deckLeft, 50);
  assert.equal(view.seen.length, 2);
  assert.equal(view.seat, s.turn);
  view.players[0].stack = -1;
  view.seen.length = 0;
  assert.equal(s.players[0].stack, 900);
  assert.equal(s.seen.length, 2);
  assert.equal(seatView(s, (s.turn + 1) % 2).legal, null);
});

test('botTurn waits for a human gate but advances past a human reveal', () => {
  const s = round([1000, 1000]);
  s.players[s.turn].isHuman = true;
  rig(s, 2, 12, 7);
  assert.equal(botTurn(s, makeRng(1)), null);
  act(s, s.turn, { type: 'bet', amount: 100 });
  assert.equal(botTurn(s, makeRng(1)).action.type, 'advance');
});

test('bots: counting, passing bad gates, and who may take the pot', () => {
  const s = round([100_000, 100_000, 100_000]);
  const rng = makeRng('ai');
  rig(s, 1, 13);
  s.seen = [...s.gate];
  for (const [name, skill] of Object.entries(SKILLS)) {
    const action = chooseAction(seatView(s, s.turn), skill, rng);
    assert.equal(action.type, 'bet', name);
    if (name === 'expert') assert.equal(action.amount, 300);
    else assert.ok(action.amount >= 100 && action.amount < 300, name);
  }
  rig(s, 4, 6);
  s.seen = [...s.gate];
  assert.deepEqual(chooseAction(seatView(s, s.turn), 'steady', rng), { type: 'pass' });
  // With every five gone the 4-6 gate cannot be won, which only a counter knows.
  s.seen = [...s.gate, ...makeDeck52().filter((c) => gateRank(c) === 5)];
  assert.equal(odds(seatView(s, s.turn), 'expert').in, 0);
  assert.ok(odds(seatView(s, s.turn), 'steady').in > 0);
  s.pot = 100;
  rig(s, 1, 13);
  assert.deepEqual(chooseAction(seatView(s, s.turn), 'sharp', rng), { type: 'pass' });
  assert.equal(skillByName('nope'), SKILLS.steady);
});

test('500 all-bot rounds keep every coin, never stall and end both ways', () => {
  const names = Object.keys(SKILLS);
  const reasons = new Set();
  const kinds = new Set();
  for (let i = 0; i < 500; i++) {
    const pick = makeRng(`setup-${i}`);
    const players = Array.from({ length: 2 + randInt(pick, 5) }, (_, n) =>
      seat(n < 2 ? 200 + randInt(pick, 5000) : randInt(pick, 3000), {
        skill: i % 5 === 0 ? 'expert' : names[randInt(pick, names.length)],
      }));
    const coins = players.reduce((sum, p) => sum + p.stack, 0);
    const s = createRound({ seed: `sim-${i}`, players, ante: 100 });
    const rng = makeRng(`bots-${i}`);
    let steps = 0;
    assert.equal(total(s), coins);
    while (s.phase !== 'finished') {
      assert.ok(++steps <= 100, `round ${i} stalled`);
      const pot = s.pot;
      const turn = botTurn(s, rng);
      assert.ok(turn?.res.ok, `round ${i} nobody acted`);
      assert.equal(turn.fallback, undefined);
      if (turn.action.type === 'bet') {
        if (s.players[turn.seat].skill !== 'expert') assert.ok(turn.action.amount < pot);
        kinds.add(s.outcome.kind);
      }
      assert.equal(total(s), coins, `round ${i} step ${steps}`);
      assert.ok(s.pot >= 0 && s.players.every((p) => p.stack >= 0));
    }
    assert.equal(s.result.net.reduce((a, b) => a + b, 0), 0);
    reasons.add(s.result.reason);
  }
  assert.deepEqual([...reasons].sort(), ['emptied', 'laps']);
  assert.deepEqual([...kinds].sort(), ['in', 'out', 'post']);
});

test('tables: antes, buy-in and access', () => {
  assert.deepEqual(TABLES.map((t) => t.ante), [50, 200, 1_000, 5_000, 20_000]);
  assert.deepEqual(TABLES.map((t) => t.skill), ['casual', 'steady', 'sharp', 'expert', 'expert']);
  const low = tableById('low');
  assert.equal(minBuyIn(low), 2000);
  assert.equal(buyIn(low, 3000), 3000);
  assert.equal(buyIn(low, 1_000_000), 10_000);
  assert.deepEqual(tableAccess(2000).map((a) => a.locked), [false, false, true, true, true]);
  assert.equal(tableById('nope'), null);
});
