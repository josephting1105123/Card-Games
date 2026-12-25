import test from 'node:test';
import assert from 'node:assert/strict';

import { cardFromId, cardId, makeDeck52 } from '../src/core/cards.js';
import { makeRng, shuffle } from '../src/core/rng.js';
import { compare, evaluate, tripleReadout } from '../src/games/niu/rules.js';
import { botStep, roundNet, seatView, showBanker, showSeat, startRound } from '../src/games/niu/engine.js';
import { TABLES, TOP_MULTIPLE, canBank, maxBet, tableById } from '../src/games/niu/tables.js';

const RANKS = { A: 14, 2: 15, T: 10, J: 11, Q: 12, K: 13 };
const SUITS = { s: 'spade', h: 'heart', c: 'club', d: 'diamond' };
const hand = (text) => text.split(' ').map((t) => cardFromId(cardId(RANKS[t[0]] ?? Number(t[0]), SUITS[t[1]])));
const ev = (text) => evaluate(hand(text));

test('each category pays its multiple and ranks in order', () => {
  const cases = [
    ['none', 1, 'Ah Ac 2d 2s 4h'],
    ['bull', 1, 'Th Jc Qd As Ks'.replace('As', 'Ah').replace('Ks', 'Td')],
    ['bull', 1, 'Th Jc Qd 4s 5h'],
    ['pair', 2, 'Th Jc Qd 4s 4h'],
    ['niuniu', 3, 'Th Jc Qd Ks Th'.replace('Th Jc', '9h Ac')],
    ['donggu', 5, '2h 8c Td As Kh'],
    ['fiveDukes', 7, 'Jh Jc Qd Qs Kh'],
  ];
  for (const [category, multiple, text] of cases) {
    const h = ev(text);
    assert.equal(h.category, category, text);
    assert.equal(h.multiple, multiple, text);
  }
  const ladder = ['Ah Ac 2d 2s 4h', 'Th Jc Qd Ah Td', 'Th Jc Qd 4s 5h', 'Th Jc Qd 4s 4h',
    '9h Ac Qd Ks Th', '2h 8c Td As Kh', 'Jh Jc Qd Qs Kh'].map(ev);
  for (let i = 1; i < ladder.length; i++) {
    assert.equal(compare(ladder[i].key, ladder[i - 1].key), 1, ladder[i].label);
    assert.equal(compare(ladder[i - 1].key, ladder[i].key), -1);
  }
});

test('labels', () => {
  assert.equal(ev('Ah Ac 2d 2s 4h').label, 'No bull 没牛');
  assert.equal(ev('Th Jc Qd 2s 5h').label, 'Bull 7 牛七');
  assert.equal(ev('Th Jc Qd 4s 4h').label, 'Double 对子');
  assert.equal(ev('9h Ac Qd Ks Th').label, 'Niu Niu 牛牛');
  assert.equal(ev('2h 8c Td As Kh').label, 'Dong Gu 牛冬菇');
  assert.equal(ev('Jh Jc Qd Qs Kh').label, 'Five Dukes 五公');
});

test('ties: pair rank first, then high card, then suit', () => {
  assert.equal(compare(ev('Th Jc Qd 4s 4h').key, ev('Ks Kh Kc 2s 2h').key), 1);
  assert.equal(compare(ev('Ts Js Ks 2h 5h').key, ev('Th Jh Qh 2s 5s').key), 1);
  assert.equal(compare(ev('Th Jh Ks 2h 5h').key, ev('Tc Jc Kh 2s 5s').key), 1);
});

test('the three near misses do not qualify', () => {
  assert.equal(ev('2h 8c Th As Td').category, 'bull');
  assert.notEqual(ev('Jh Jc Qd Qs Th').category, 'fiveDukes');
  const h = ev('Th Jc Qd 3s 6h');
  assert.notEqual(h.category, 'pair');
  assert.equal(h.category, 'bull');
});

test('3 and 6 swap to the best hand with the fewest swaps', () => {
  const a = ev('3s 3h 3c 4h 4c');
  assert.equal(a.category, 'niuniu');
  assert.equal(a.swaps.length, 1);
  const b = ev('6s 6h 6c 4h 4c');
  assert.equal(b.category, 'niuniu');
  assert.equal(b.swaps.length, 2);
  // Three 3s and two pictures: no swap setting reaches a ten.
  assert.equal(ev('3s 3h 3c Th Jc').category, 'none');
  assert.equal(ev('6s 6h 6c Th Jc').category, 'none');
  const d = ev('3s 3h 3c 2h 2c');
  assert.equal(d.category, 'pair');
  assert.equal(ev('Th Jc Qd 3s 3h').swaps.length, 0);
});

test('tripleReadout tries swaps', () => {
  assert.deepEqual(tripleReadout(hand('Ks 4h 6c')), { isBull: true, sum: 20 });
  assert.deepEqual(tripleReadout(hand('Ks 4h 3c')), { isBull: true, sum: 20 });
  assert.deepEqual(tripleReadout(hand('Ks 4h 3c').slice(0, 2).concat(hand('2d'))), { isBull: false, sum: 16 });
});

/** A deliberately dumb second opinion that shares nothing with rules.js. */
function naive(cards) {
  const rank = (c) => (c.rank === 14 ? 1 : c.rank === 15 ? 2 : c.rank);
  const value = (c) => Math.min(rank(c), 10);
  const suit = { spade: 4, heart: 3, club: 2, diamond: 1 };
  const high = cards.map((c) => rank(c) * 10 + suit[c.suit]).reduce((a, b) => Math.max(a, b));
  const found = [{ score: 0, category: 'none', points: 0, swaps: 0 }];
  const triples = [];
  for (let m = 0; m < 32; m++) {
    const idx = [0, 1, 2, 3, 4].filter((n) => m & (1 << n));
    if (idx.length === 3) triples.push(idx);
  }
  assert.equal(triples.length, 10);
  for (let mask = 0; mask < 32; mask++) {
    let valid = true;
    let swaps = 0;
    const values = cards.map((c, n) => {
      if (!(mask & (1 << n))) return value(c);
      if (value(c) !== 3 && value(c) !== 6) valid = false;
      swaps++;
      return 9 - value(c);
    });
    if (!valid) continue;
    for (const t of triples) {
      if ((values[t[0]] + values[t[1]] + values[t[2]]) % 10) continue;
      const [x, y] = [0, 1, 2, 3, 4].filter((n) => !t.includes(n));
      const points = (values[x] + values[y]) % 10 || 10;
      const two = [cards[x], cards[y]];
      const dong = two.some((c) => c.rank === 14 && c.suit === 'spade') && two.some((c) => rank(c) > 10);
      let category = 'bull';
      let score = 1000 + points * 100;
      if (cards.every((c) => rank(c) > 10)) { category = 'fiveDukes'; score = 6000; }
      else if (dong) { category = 'donggu'; score = 5000; }
      else if (points === 10) { category = 'niuniu'; score = 4000; }
      else if (rank(two[0]) === rank(two[1])) { category = 'pair'; score = 3000 + rank(two[0]); }
      found.push({ score, category, points, swaps });
    }
  }
  found.sort((a, b) => b.score - a.score || a.swaps - b.swaps);
  // With no bull there is only the placeholder; otherwise it sorts last.
  return { ...found[0], high };
}

test('evaluate equals a naive search over 20,000 random hands', () => {
  const rng = makeRng('niu-brute');
  const value = (c) => (c.rank === 14 ? 1 : c.rank === 15 ? 2 : Math.min(c.rank, 10));
  for (let n = 0; n < 20_000; n++) {
    const cards = shuffle(makeDeck52(), rng).slice(0, 5);
    const got = evaluate(cards);
    const want = naive(cards);
    const where = cards.map((c) => `${c.rank}${c.suit[0]}`).join(' ');
    assert.equal(got.category, want.category, where);
    assert.equal(got.swaps.length, want.swaps, where);
    if (want.category !== 'pair') assert.equal(got.points, want.points, where);
    const [, bull, pairRank, hi, suit] = got.key;
    assert.equal(hi * 10 + suit, want.high, where);
    if (want.category === 'bull') assert.equal(bull, want.points, where);
    if (want.category === 'pair') assert.equal(3000 + pairRank, want.score, where);
    if (want.category !== 'none') {
      const as = new Map(got.swaps.map((s) => [s.id, s.as]));
      const sum = got.bull.reduce((s, id) => s + (as.get(id) ?? value(cardFromId(id))), 0);
      assert.equal(sum % 10, 0, where);
      assert.equal(new Set([...got.bull, ...got.pairIds]).size, 5, where);
    }
  }
});

const LIMITS = { min: 100, max: 500 };
const human = (bet) => ({ name: 'Me', isHuman: true, bet });
const bot = { name: 'Bot', isHuman: false };
const deal = (over = {}) => startRound({ seed: 7, limits: LIMITS, seats: [human(200), bot, null, bot], bankerIsHuman: false, ...over });

test('startRound deals and rolls bot bets, and refuses an empty table', () => {
  for (let seed = 0; seed < 200; seed++) {
    const r = deal({ seed, limits: { min: 100, max: 400 } });
    for (const p of [r.players[1], r.players[3]]) {
      assert.ok(p.bet >= 100 && p.bet <= 400 && p.bet % 100 === 0);
    }
    const ids = [r.banker, ...r.players.filter(Boolean)].flatMap((p) => p.cards.map((c) => c.id));
    assert.equal(new Set(ids).size, 20);
  }
  assert.throws(() => deal({ seats: [null, null, null, null] }));
  assert.throws(() => deal({ seats: [human(NaN), null, null, null] }));
});

test('showing in any order settles by the winner’s multiple', () => {
  for (let seed = 0; seed < 100; seed++) {
    const r = deal({ seed });
    assert.equal(showBanker(r).ok, false);
    assert.equal(showSeat(r, 3).ok, true);
    assert.equal(showSeat(r, 3).ok, false);
    assert.equal(showSeat(r, 2).ok, false);
    assert.equal(showSeat(r, 0).ok, true);
    assert.equal(showBanker(r).ok, false);
    assert.equal(showSeat(r, 1).ok, true);
    assert.equal(r.phase, 'banker');
    assert.equal(showBanker(r).ok, true);
    assert.equal(r.phase, 'settled');
    let total = roundNet(r, 0);
    for (const i of [0, 1, 3]) {
      const p = r.players[i];
      const wins = compare(p.hand.key, r.banker.hand.key) > 0;
      assert.equal(p.result, wins ? 'win' : 'lose');
      assert.equal(p.payout, wins ? p.bet * p.hand.multiple : -p.bet * r.banker.hand.multiple);
      assert.equal(roundNet(r, i + 1), p.payout);
      total += p.payout;
    }
    assert.equal(total, 0);
    assert.equal(showBanker(r).ok, false);
  }
});

test('seatView hides unshown cards from everyone but their owner', () => {
  const r = deal();
  const mine = seatView(r, 1);
  assert.ok(mine.players[0].cards.every(Boolean));
  assert.equal(mine.players[0].hand, null);
  assert.equal(mine.you.canShow, true);
  assert.ok(mine.you.hand);
  for (const p of [mine.banker, mine.players[1], mine.players[3]]) {
    assert.deepEqual(p.cards, [null, null, null, null, null]);
    assert.equal(p.hand, null);
  }
  assert.equal(mine.players[2], null);
  assert.equal(seatView(r, 0).you.canShow, false);
  assert.deepEqual(seatView(r, null).you, { canShow: false, hand: null });
  assert.deepEqual(seatView(r, 3).you, { canShow: false, hand: null });
  showSeat(r, 1);
  assert.ok(seatView(r, 1).players[1].cards.every(Boolean));
});

test('botStep shows one bot hand at a time and leaves humans alone', () => {
  const r = deal({ bankerIsHuman: true });
  const isBot = (seat) => seat !== 1;
  assert.equal(botStep(r, isBot, false), 2);
  assert.equal(botStep(r, isBot, false), 4);
  assert.equal(botStep(r, isBot, false), null);
  showSeat(r, 0);
  assert.equal(botStep(r, isBot, false), null);
  assert.equal(seatView(r, 0).you.canShow, true);
  assert.equal(botStep(r, isBot, true), 0);
  assert.equal(r.phase, 'settled');
});

test('table limits', () => {
  assert.equal(TOP_MULTIPLE, 7);
  assert.deepEqual(TABLES.map((t) => [t.id, t.min, t.max]), [
    ['rescue', 100, 400], ['low', 100, 500], ['club', 1000, 5000],
    ['high', 10000, 50000], ['vip', 100000, 500000],
  ]);
  const low = tableById('low');
  const rescue = tableById('rescue');
  assert.equal(maxBet(rescue, 0, true), 400);
  assert.equal(maxBet(rescue, 10_000, false), 0);
  assert.equal(maxBet(low, 1000, true), 142);
  assert.equal(maxBet(low, 100_000), 500);
  assert.equal(canBank(low, 14_000, 4), true);
  assert.equal(canBank(low, 13_999, 4), false);
});
