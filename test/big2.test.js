import test from 'node:test';
import assert from 'node:assert/strict';
import { cardFromId, cardId } from '../src/core/cards.js';
import { makeRng } from '../src/core/rng.js';
import {
  Combo, beats, cardValue, classify, comboName, describeCombo, fiveCardStrength,
} from '../src/games/big2/rules.js';
import { findHints, legalPlays, verifyMove } from '../src/games/big2/moves.js';
import {
  HAND_SIZE, Phase, SEATS, cardsInPlay, canPass, createGame, pass, play, seatView, settle,
} from '../src/games/big2/engine.js';
import {
  SKILLS, bestMove, chooseMove, passEvents, sampleWorld, skillByName, unseenCards,
} from '../src/games/big2/ai.js';
import { botTurn, runSeries, simulateGame } from '../src/games/big2/match.js';

// --- helpers ------------------------------------------------------------------

const RANK = { 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10, T: 10, J: 11, Q: 12, K: 13, A: 14, 2: 15 };
/** A card of an exact rank+suit, built on core/cards.js's own id scheme. */
function card(rank, suit) {
  return cardFromId(cardId(RANK[rank] ?? rank, suit));
}
/** `hand([[3,'diamond'],[4,'club']])` — pairs of [rank, suit]. */
function makeHand(pairs) {
  return pairs.map(([r, s]) => card(r, s));
}
const c = (pairs) => classify(makeHand(pairs));

// --- F1: classify() and beats() ----------------------------------------------

test('single, pair and triple classify, and reject mismatched ranks', () => {
  assert.equal(c([[5, 'spade']]).type, Combo.SINGLE);
  assert.equal(c([[7, 'spade'], [7, 'diamond']]).type, Combo.PAIR);
  assert.equal(classify(makeHand([[3, 'spade'], [4, 'diamond']])), null, 'different ranks are not a pair');
  assert.equal(c([[7, 'spade'], [7, 'diamond'], [7, 'heart']]).type, Combo.TRIPLE);
  assert.equal(classify(makeHand([[3, 'spade'], [3, 'diamond'], [4, 'heart']])), null, 'not a triple');
});

test('no four-card play exists, even four of a kind alone', () => {
  const four = makeHand([[9, 'spade'], [9, 'heart'], [9, 'club'], [9, 'diamond']]);
  assert.equal(classify(four), null, 'Big Two has no four-card combination');
});

test('pairs and triples compare by their highest card, suit included', () => {
  // 7s7d beats 7h7c — the spec's own worked example.
  const strong = c([[7, 'spade'], [7, 'diamond']]);
  const weak = c([[7, 'heart'], [7, 'club']]);
  assert.equal(beats(strong, weak), true);
  assert.equal(beats(weak, strong), false);
  const triA = c([[9, 'spade'], [9, 'diamond'], [9, 'club']]);
  const triB = c([[9, 'heart'], [9, 'club'], [9, 'diamond']]);
  assert.equal(beats(triA, triB), true, '9s9d9c outranks 9h9c9d on the spade');
});

test('a higher rank always wins regardless of suit', () => {
  assert.equal(beats(c([['A', 'diamond']]), c([['K', 'spade']])), true);
  // The '2' card outranks the ace — "3 < 4 < ... < K < A < 2" — even on a weaker suit.
  assert.equal(beats(c([['2', 'diamond']]), c([['A', 'spade']])), true);
  assert.equal(beats(c([['A', 'diamond']]), c([['2', 'spade']])), false);
});

test('straights: A2345 lowest, JQKA2 highest, and the wrap stops at one use of the two', () => {
  assert.equal(c([['A', 'diamond'], ['2', 'club'], [3, 'heart'], [4, 'spade'], [5, 'diamond']]).type, Combo.STRAIGHT);
  assert.equal(c([['J', 'diamond'], ['Q', 'club'], ['K', 'heart'], ['A', 'spade'], ['2', 'diamond']]).type, Combo.STRAIGHT);
  assert.equal(c([[10, 'diamond'], ['J', 'club'], ['Q', 'heart'], ['K', 'spade'], ['A', 'diamond']]).type, Combo.STRAIGHT);
  // QKA23 and KA234 wrap the ladder a second time and are explicitly not straights.
  assert.equal(classify(makeHand([['Q', 'diamond'], ['K', 'club'], ['A', 'heart'], ['2', 'spade'], [3, 'diamond']])), null,
    'QKA23 is not a straight');
  assert.equal(classify(makeHand([['K', 'diamond'], ['A', 'club'], ['2', 'heart'], [3, 'spade'], [4, 'diamond']])), null,
    'KA234 is not a straight');
});

test('JQKA2 outranks A2345 by sequence position, not by the numeric rank of its cards', () => {
  const low = c([['A', 'diamond'], ['2', 'club'], [3, 'heart'], [4, 'spade'], [5, 'diamond']]); // A2345
  const high = c([['J', 'diamond'], ['Q', 'club'], ['K', 'heart'], ['A', 'spade'], ['2', 'diamond']]); // JQKA2
  assert.equal(beats(high, low), true);
  assert.equal(beats(low, high), false);
});

test('straight vs straight of the same sequence position ties on the suit of the sequence\'s top card', () => {
  // 34567: top card is the 7. Same window, different suit on the 7 only.
  const sevenDiamond = c([[3, 'diamond'], [4, 'club'], [5, 'heart'], [6, 'spade'], [7, 'diamond']]);
  const sevenSpade = c([[3, 'club'], [4, 'diamond'], [5, 'spade'], [6, 'heart'], [7, 'spade']]);
  assert.equal(beats(sevenSpade, sevenDiamond), true, 'spade (highest suit) outranks diamond on a tied straight');
  assert.equal(beats(sevenDiamond, sevenSpade), false);

  // A2345: top card is the 5, not the 2 or ace, even though both outrank a
  // bare 5 everywhere else in the game.
  const fiveClub = c([['A', 'heart'], ['2', 'spade'], [3, 'diamond'], [4, 'club'], [5, 'club']]);
  const fiveSpade = c([['A', 'club'], ['2', 'heart'], [3, 'spade'], [4, 'diamond'], [5, 'spade']]);
  assert.equal(beats(fiveSpade, fiveClub), true, "A2345 ties are broken on the suit of the '5', the notated top card");
});

test('flush vs flush: suit first, then the highest number', () => {
  const lowFlush = c([[3, 'diamond'], [4, 'diamond'], [6, 'diamond'], [8, 'diamond'], [10, 'diamond']]);
  const highFlush = c([[3, 'spade'], [4, 'spade'], [6, 'spade'], [8, 'spade'], ['J', 'spade']]);
  assert.equal(lowFlush.type, Combo.FLUSH);
  assert.equal(beats(highFlush, lowFlush), true, 'spade flush beats diamond flush');
  // Suit beats number: a heart flush topped by a 9 outranks a diamond flush topped by an ace.
  const heartNine = c([[3, 'heart'], [5, 'heart'], [6, 'heart'], [7, 'heart'], [9, 'heart']]);
  const diamondAce = c([[3, 'diamond'], [5, 'diamond'], [7, 'diamond'], [9, 'diamond'], ['A', 'diamond']]);
  assert.equal(heartNine.type, Combo.FLUSH);
  assert.equal(diamondAce.type, Combo.FLUSH);
  assert.equal(beats(heartNine, diamondAce), true, 'heart 9-high beats diamond A-high');
  assert.equal(beats(diamondAce, heartNine), false, 'low suit with the higher number does not beat the higher suit');
  // Same suit: the highest number decides.
  const clubKing = c([[3, 'club'], [5, 'club'], [7, 'club'], [9, 'club'], ['K', 'club']]);
  const clubTen = c([[3, 'club'], [5, 'club'], [7, 'club'], [8, 'club'], [10, 'club']]);
  assert.equal(beats(clubKing, clubTen), true, 'same suit, K high beats 10 high');
  assert.equal(beats(clubTen, clubKing), false, 'same suit, 10 high does not beat K high');
});

test('full house by the triple\'s rank, four of a kind by the quad\'s rank', () => {
  const house9 = c([[9, 'diamond'], [9, 'club'], [9, 'heart'], [4, 'spade'], [4, 'diamond']]);
  const house10 = c([[10, 'diamond'], [10, 'club'], [10, 'heart'], [4, 'club'], [4, 'heart']]);
  assert.equal(house9.type, Combo.FULL_HOUSE);
  assert.equal(describeCombo(house9), 'Full house, 9s');
  assert.equal(beats(house10, house9), true);

  const quad7 = c([[7, 'diamond'], [7, 'club'], [7, 'heart'], [7, 'spade'], [3, 'diamond']]);
  const quad9 = c([[9, 'diamond'], [9, 'club'], [9, 'heart'], [9, 'spade'], [3, 'club']]);
  assert.equal(quad7.type, Combo.FOUR_KIND);
  assert.equal(beats(quad9, quad7), true);
});

test('five-card ladder: straight < flush < full house < four of a kind < straight flush, regardless of raw key', () => {
  const highStraight = c([[10, 'diamond'], ['J', 'club'], ['Q', 'heart'], ['K', 'spade'], ['A', 'diamond']]); // top ace
  const lowFlush = c([[3, 'club'], [4, 'club'], [6, 'club'], [8, 'club'], [9, 'club']]); // top 9, non-consecutive
  assert.equal(beats(lowFlush, highStraight), true, 'a weak flush still beats a strong straight');

  const lowFullHouse = c([[3, 'diamond'], [3, 'club'], [3, 'heart'], [4, 'spade'], [4, 'diamond']]);
  const highFlush = c([[3, 'spade'], [5, 'spade'], [7, 'spade'], [9, 'spade'], ['A', 'spade']]);
  assert.equal(beats(lowFullHouse, highFlush), true, 'a weak full house still beats a strong flush');

  const lowFourKind = c([[3, 'diamond'], [3, 'club'], [3, 'heart'], [3, 'spade'], [4, 'diamond']]);
  const highFullHouse = c([['A', 'diamond'], ['A', 'club'], ['A', 'heart'], ['K', 'spade'], ['K', 'diamond']]);
  assert.equal(beats(lowFourKind, highFullHouse), true, 'a weak four of a kind still beats a strong full house');

  const lowStraightFlush = c([[3, 'diamond'], [4, 'diamond'], [5, 'diamond'], [6, 'diamond'], [7, 'diamond']]);
  const highFourKind = c([['A', 'diamond'], ['A', 'club'], ['A', 'heart'], ['A', 'spade'], ['K', 'diamond']]);
  assert.equal(beats(lowStraightFlush, highFourKind), true, 'a weak straight flush still beats a strong four of a kind');

  assert.equal(fiveCardStrength(Combo.STRAIGHT) < fiveCardStrength(Combo.FLUSH), true);
  assert.equal(fiveCardStrength(Combo.FLUSH) < fiveCardStrength(Combo.FULL_HOUSE), true);
  assert.equal(fiveCardStrength(Combo.FULL_HOUSE) < fiveCardStrength(Combo.FOUR_KIND), true);
  assert.equal(fiveCardStrength(Combo.FOUR_KIND) < fiveCardStrength(Combo.STRAIGHT_FLUSH), true);
});

test('a five-card hand beats only a five-card hand', () => {
  const single = c([['A', 'spade']]);
  const pair = c([[3, 'diamond'], [3, 'club']]);
  const triple = c([[4, 'diamond'], [4, 'club'], [4, 'heart']]);
  const five = c([[3, 'diamond'], [4, 'diamond'], [5, 'diamond'], [6, 'diamond'], [7, 'diamond']]);
  assert.equal(beats(five, single), false);
  assert.equal(beats(single, five), false);
  assert.equal(beats(five, pair), false);
  assert.equal(beats(five, triple), false);
  assert.equal(beats(pair, triple), false, 'size must match even between two non-five shapes');
});

test('comboName and describeCombo read naturally', () => {
  assert.equal(comboName(Combo.STRAIGHT_FLUSH), 'Straight flush');
  assert.equal(describeCombo(null), 'Pass');
  assert.equal(describeCombo(c([['K', 'spade']])), 'Single, K');
  assert.equal(describeCombo(c([[9, 'diamond'], [9, 'club']])), 'Pair, 9s');
});

test('classify rejects a repeated card and anything longer than five', () => {
  const repeated = [card(5, 'spade'), card(5, 'spade')];
  assert.equal(classify(repeated), null);
  const six = makeHand([[3, 'diamond'], [4, 'diamond'], [5, 'diamond'], [6, 'diamond'], [7, 'diamond'], [8, 'diamond']]);
  assert.equal(classify(six), null, 'Big Two never plays six cards at once');
});

// --- moves.js ------------------------------------------------------------------

test('legalPlays only offers plays that beat the current combo, in the same size', () => {
  const hand = makeHand([[4, 'diamond'], [8, 'club'], [8, 'heart'], [9, 'spade'], ['K', 'diamond'], ['A', 'club']]);
  const current = c([[7, 'spade']]);
  const answers = legalPlays(hand, current);
  assert.ok(answers.length > 0);
  for (const move of answers) {
    assert.equal(move.size, 1);
    assert.ok(beats(move, current));
    assert.ok(verifyMove(move));
  }
  // 4d does not beat a 7, so it must not appear.
  assert.ok(!answers.some((m) => m.cards[0].rank === 4));
});

test('mustInclude restricts leads to plays that contain a specific card', () => {
  const hand = makeHand([[3, 'diamond'], [3, 'club'], [4, 'heart'], [5, 'spade']]);
  const threeDiamond = card(3, 'diamond');
  const moves = legalPlays(hand, null, { mustInclude: threeDiamond.id });
  assert.ok(moves.length > 0);
  for (const move of moves) assert.ok(move.cards.some((c2) => c2.id === threeDiamond.id));
  // Sanity: without the restriction there are strictly more leads available.
  assert.ok(legalPlays(hand, null).length > moves.length);
});

test('findHints orders legal plays weakest first', () => {
  const hand = makeHand([[3, 'diamond'], [9, 'club'], ['K', 'heart']]);
  const current = c([[5, 'spade']]);
  const hints = findHints(hand, current);
  assert.deepEqual(hints.map((m) => m.rank), [9, 13], 'the 3 cannot beat a 5, so only 9 and K remain, weakest first');
});

// --- F1: engine.js — the 3d opening rule, passing, tricks ----------------------

const humanPlayers = () => [
  { name: 'You', isHuman: true },
  { name: 'Bot A' },
  { name: 'Bot B' },
  { name: 'Bot C' },
];

test('a deal gives four hands of 13 from a 52-card deck, no jokers', () => {
  const state = createGame({ seed: 'deal-1', players: humanPlayers() });
  assert.equal(state.phase, Phase.PLAYING);
  for (const hand of state.hands) assert.equal(hand.length, HAND_SIZE);
  const ids = new Set(state.hands.flat().map((c) => c.id));
  assert.equal(ids.size, 52, 'all 52 cards dealt exactly once');
  assert.ok(!state.hands.flat().some((c) => c.suit === 'joker'), 'Big Two has no jokers');
});

test('the seed determines the deal exactly', () => {
  const a = createGame({ seed: 'repeat-me', players: humanPlayers() });
  const b = createGame({ seed: 'repeat-me', players: humanPlayers() });
  assert.deepEqual(a.hands, b.hands);
  const different = createGame({ seed: 'not-the-same', players: humanPlayers() });
  assert.notDeepEqual(a.hands, different.hands);
});

test('the 3 of diamonds holder leads, and the opening play must contain it', () => {
  const state = createGame({ seed: 'open-1', players: humanPlayers() });
  const leader = state.turn;
  const threeDiamond = state.hands[leader].find((c2) => c2.rank === 3 && c2.suit === 'diamond');
  assert.ok(threeDiamond, 'the seat on turn must be the one holding the 3 of diamonds');
  assert.equal(state.leadMustInclude, threeDiamond.id);

  // Try to open without it: pick any other card in that hand.
  const other = state.hands[leader].find((c2) => c2.id !== threeDiamond.id);
  const rejected = play(state, leader, [other]);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /3 of diamonds/);

  // Opening with it succeeds, and the rule never applies again.
  const accepted = play(state, leader, [threeDiamond]);
  assert.equal(accepted.ok, true);
  assert.equal(state.leadMustInclude, null);
});

test('passing does not lock a seat out of the hand', () => {
  // A hand-built deal (rather than whatever seed 'pass-1' happens to deal)
  // so the seat that passes is guaranteed to hold a card that can beat the
  // leader's next lead — the point being tested, not an accident of the deal.
  const state = createGame({ seed: 'pass-1', players: humanPlayers() });
  const threeDiamond = card(3, 'diamond');
  state.hands = [
    // A spare filler card so playing the 3d and then the 9s does not empty
    // the leader's hand and end the game before this test is done with it.
    [threeDiamond, card(9, 'spade'), card(2, 'club')],
    [card('K', 'diamond'), card(4, 'club')],
    [card(5, 'heart')],
    [card(6, 'club')],
  ];
  state.turn = 0;
  state.leadMustInclude = threeDiamond.id;

  assert.equal(play(state, 0, [threeDiamond]).ok, true);
  const passer = state.turn; // seat 1
  assert.equal(pass(state, passer).ok, true);
  // Everyone else also passes, clearing the trick back to the leader...
  assert.equal(pass(state, state.turn).ok, true);
  assert.equal(pass(state, state.turn).ok, true);
  assert.equal(state.turn, 0, 'three passes hand the lead back to the last player to actually play');

  // ...and the leader opens a new trick. Turn order puts the seat that passed
  // before right back on turn immediately (leader -> passer -> ...): it can
  // still play normally, nothing about having passed excluded it.
  assert.equal(play(state, 0, [card(9, 'spade')]).ok, true);
  assert.equal(state.turn, passer);
  const backToPasser = play(state, passer, [card('K', 'diamond')]);
  assert.equal(backToPasser.ok, true, 'the seat that passed earlier can still play once the turn reaches it again');
});

test('three consecutive passes clear the trick and hand the lead to the last player', () => {
  const state = createGame({ seed: 'clear-1', players: humanPlayers() });
  const leader = state.turn;
  const threeDiamond = state.hands[leader].find((c2) => c2.rank === 3 && c2.suit === 'diamond');
  play(state, leader, [threeDiamond]);
  assert.ok(state.trick, 'a trick is standing after the lead');

  assert.equal(pass(state, state.turn).ok, true);
  assert.equal(state.trick !== null, true, 'one pass does not clear the trick');
  assert.equal(pass(state, state.turn).ok, true);
  assert.equal(state.trick !== null, true, 'two passes do not clear the trick');
  assert.equal(pass(state, state.turn).ok, true);
  assert.equal(state.trick, null, 'the third consecutive pass clears the trick');
  assert.equal(state.turn, leader);
  assert.equal(state.passesInRow, 0);
});

test('a seat on lead may not pass', () => {
  const state = createGame({ seed: 'lead-pass-1', players: humanPlayers() });
  assert.equal(canPass(state, state.turn), false);
  const res = pass(state, state.turn);
  assert.equal(res.ok, false);
  assert.match(res.error, /lead/);
});

test('canPass agrees with pass(): true only in play, on turn, mid-trick', () => {
  const state = createGame({ seed: 'canpass-1', players: humanPlayers() });
  const leader = state.turn;
  const threeDiamond = state.hands[leader].find((c2) => c2.rank === 3 && c2.suit === 'diamond');
  assert.equal(canPass(state, leader), false, 'leading: no trick to pass on');
  play(state, leader, [threeDiamond]);
  assert.equal(canPass(state, state.turn), true);
  assert.equal(canPass(state, (state.turn + 1) % SEATS), false, 'not their turn');
});

test('cardsInPlay always accounts for all 52 cards, in hand or played', () => {
  const state = createGame({ seed: 'conserve-1', players: humanPlayers() });
  assert.equal(cardsInPlay(state), 52);
  const leader = state.turn;
  const threeDiamond = state.hands[leader].find((c2) => c2.rank === 3 && c2.suit === 'diamond');
  play(state, leader, [threeDiamond]);
  assert.equal(cardsInPlay(state), 52);
  pass(state, state.turn);
  assert.equal(cardsInPlay(state), 52);
});

test('seatView redacts other hands to counts but not the trick or history', () => {
  const state = createGame({ seed: 'view-1', players: humanPlayers() });
  const leader = state.turn;
  const threeDiamond = state.hands[leader].find((c2) => c2.rank === 3 && c2.suit === 'diamond');
  play(state, leader, [threeDiamond]);
  const view = seatView(state, (leader + 1) % SEATS);
  assert.equal(view.you.hand.length, HAND_SIZE);
  for (const p of view.players) {
    if (p.seat !== view.seat) assert.equal(p.hand, undefined, 'no seat exposes another seat\'s hand');
  }
  assert.equal(view.trick.combo.cards[0].id, threeDiamond.id, 'the trick itself is public');
  assert.equal(view.turn, (leader + 1) % SEATS);
  assert.equal(view.leadMustInclude, null);
  assert.equal(view.history.length, 1);
});

// --- F1: settle() ---------------------------------------------------------------

test('settle() pays each loser\'s cardsLeft x rate to the winner, and nets to zero', () => {
  const state = createGame({ seed: 'settle-1', players: humanPlayers() });
  // Force a finish: give seat 0 a single card (the 3 of diamonds) and deal the
  // rest out arbitrarily among the other seats, then have it play out.
  const threeDiamond = state.hands.flat().find((c2) => c2.rank === 3 && c2.suit === 'diamond');
  const rest = state.hands.flat().filter((c2) => c2.id !== threeDiamond.id);
  state.hands = [[threeDiamond], rest.slice(0, 20), rest.slice(20, 40), rest.slice(40)];
  state.turn = 0;
  state.leadMustInclude = threeDiamond.id;
  assert.equal(play(state, 0, [threeDiamond]).ok, true);
  assert.equal(state.phase, Phase.FINISHED);
  assert.equal(state.winner, 0);

  const rate = 7;
  const { payouts, cardsLeft } = settle(state, rate);
  assert.deepEqual(cardsLeft, [0, 20, 20, 11]); // 52 - 1 (the 3d) = 51, split 20/20/11
  assert.equal(payouts.reduce((a, b) => a + b, 0), 0, 'settle() is zero-sum');
  assert.equal(payouts[1], -20 * rate);
  assert.equal(payouts[2], -20 * rate);
  assert.equal(payouts[3], -11 * rate);
  assert.equal(payouts[0], (20 + 20 + 11) * rate);
});

test('settle() on an unfinished hand pays nothing, still zero-sum', () => {
  const state = createGame({ seed: 'settle-unfinished', players: humanPlayers() });
  const { payouts } = settle(state, 5);
  assert.deepEqual(payouts, [0, 0, 0, 0]);
});

// --- F3: bot quality -------------------------------------------------------------

test('never an illegal move over 2,000 simulated hands; every hand terminates', () => {
  const skillNames = Object.keys(SKILLS);
  let fallbacks = 0;
  let totalSteps = 0;
  const N = 2000;
  for (let i = 0; i < N; i++) {
    const skills = [
      skillNames[i % skillNames.length],
      skillNames[(i * 3 + 1) % skillNames.length],
      skillNames[(i * 5 + 2) % skillNames.length],
      skillNames[(i * 7 + 3) % skillNames.length],
    ];
    const { steps, actions } = simulateGame({ seed: `illegal-check:${i}`, skills });
    totalSteps += steps;
    for (const action of actions) {
      if (action.kind === 'fallback') fallbacks += 1;
    }
  }
  assert.equal(fallbacks, 0, `no bot decision should ever be illegal (saw ${fallbacks} over ${N} hands)`);
  assert.ok(totalSteps > N, 'sanity: real hands were played, not instant no-ops');
});

test('a seeded hand replays to the exact same sequence of actions', () => {
  const skills = ['grandmaster', 'expert', 'sharp', 'master'];
  const seeds = Array.from({ length: 30 }, (_, i) => `replay-check:${i}`);
  for (const seed of seeds) {
    const a = simulateGame({ seed, skills });
    const b = simulateGame({ seed, skills });
    assert.deepEqual(a.actions, b.actions, `seed ${seed} must replay identically`);
    assert.equal(a.winner, b.winner);
    assert.deepEqual(a.cardsLeft, b.cardsLeft);
  }
});

test('replay does not depend on the clock: ai.js never reads Date.now or performance.now', () => {
  const realPerfNow = globalThis.performance.now;
  const realDateNow = Date.now;
  const skills = ['grandmaster', 'expert', 'sharp', 'master'];
  const seeds = Array.from({ length: 10 }, (_, i) => `slow-clock:${i}`);
  const baselines = seeds.map((seed) => simulateGame({ seed, skills }));
  let clock = 0;
  globalThis.performance.now = () => { clock += 50; return clock; };
  Date.now = () => { clock += 50; return clock; };
  let stubbed;
  try {
    stubbed = seeds.map((seed) => simulateGame({ seed, skills }));
  } finally {
    globalThis.performance.now = realPerfNow;
    Date.now = realDateNow;
  }
  for (let i = 0; i < seeds.length; i++) {
    assert.deepEqual(stubbed[i].actions, baselines[i].actions, `seed ${seeds[i]}: a crawling clock must not change a single decision`);
  }
});

test('one-card blocking rule: forced to beat a single with the next seat down to one card, play the highest single', () => {
  const hand = makeHand([[7, 'diamond'], [9, 'club'], ['J', 'heart'], ['A', 'spade'], [4, 'club']]);
  const current = c([[6, 'spade']]);
  const view = {
    seat: 0,
    you: { seat: 0, hand },
    players: [
      { seat: 0, cards: hand.length },
      { seat: 1, cards: 1 }, // the very next seat is down to one card
      { seat: 2, cards: 8 },
      { seat: 3, cards: 8 },
    ],
    trick: { combo: current, seat: 3 },
    leadMustInclude: null,
  };
  for (const name of ['sharp', 'expert', 'master', 'grandmaster']) {
    const move = bestMove(view, SKILLS[name]);
    assert.equal(move.action, 'play');
    assert.equal(move.cards.length, 1);
    assert.equal(move.cards[0].rank, 14, `${name} should spend the highest single (the ace) to deny the one-card seat`);
  }
  // A tier below the rule's cutoff plays its usual cheapest legal answer instead.
  const relaxed = bestMove(view, SKILLS.novice);
  assert.equal(relaxed.cards[0].rank, 7, 'novice has no blocking discipline and just answers with its cheapest single');
});

test('does not break a made pair to answer a single when an unpaired card will do', () => {
  const hand = makeHand([[9, 'diamond'], [9, 'club'], [10, 'heart'], [3, 'spade']]);
  const current = c([[5, 'spade']]);
  const view = {
    seat: 0,
    you: { seat: 0, hand },
    players: [
      { seat: 0, cards: hand.length },
      { seat: 1, cards: 6 },
      { seat: 2, cards: 6 },
      { seat: 3, cards: 6 },
    ],
    trick: { combo: current, seat: 3 },
    leadMustInclude: null,
  };
  for (const name of ['casual', 'sharp', 'grandmaster']) {
    const move = bestMove(view, SKILLS[name]);
    assert.equal(move.cards.length, 1);
    assert.equal(move.cards[0].rank, 10, `${name} should play the unpaired 10, not cannibalise the pair of 9s`);
  }
});

test('strength ladder: expert vs three novices wins at least 40% (baseline 25%)', () => {
  const { games, wins } = runSeries({ games: 400, skills: ['expert', 'novice', 'novice', 'novice'], seedPrefix: 'ladder-expert' });
  const rate = wins[0] / games;
  console.log(`[big2] expert vs 3 novices: seat 0 (expert) won ${wins[0]}/${games} = ${(rate * 100).toFixed(1)}%`, wins);
  assert.ok(rate >= 0.40, `expert should win at least 40% of hands against three novices, got ${(rate * 100).toFixed(1)}%`);
});

test('strength ladder: grandmaster is at least as strong as expert head-to-head', () => {
  const { games, wins } = runSeries({
    games: 400, skills: ['grandmaster', 'expert', 'grandmaster', 'expert'], seedPrefix: 'ladder-gm-expert',
  });
  const gmWins = wins[0] + wins[2];
  const expertWins = wins[1] + wins[3];
  console.log(`[big2] grandmaster vs expert head-to-head over ${games} hands: gm=${gmWins}, expert=${expertWins}`, wins);
  assert.ok(gmWins >= expertWins, `grandmaster should win at least as often as expert, got gm=${gmWins} vs expert=${expertWins}`);
});

test('SKILLS is keyed exactly like doudizhu/ai.js, so lobby.skill works unchanged', () => {
  assert.deepEqual(Object.keys(SKILLS), ['novice', 'casual', 'steady', 'sharp', 'expert', 'master', 'grandmaster']);
  assert.equal(skillByName('sharp'), SKILLS.sharp);
  assert.equal(skillByName('not-a-real-skill'), SKILLS.steady, 'unknown skill names fall back to steady');
});

test('chooseMove always returns {action:"play",cards} or {action:"pass"}', () => {
  const state = createGame({ seed: 'shape-check', players: humanPlayers() });
  const view = seatView(state, state.turn);
  const move = chooseMove(view, SKILLS.steady, makeRng('shape-check:rng'));
  assert.ok(move.action === 'play' || move.action === 'pass');
  if (move.action === 'play') assert.ok(Array.isArray(move.cards) && move.cards.length > 0);
});

test('botTurn never has to fall back, across many seeds and skill assignments', () => {
  const rng = makeRng('botTurn-fuzz');
  for (let i = 0; i < 50; i++) {
    const state = createGame({
      seed: `fuzz:${i}`,
      players: [
        { name: 'a', skill: SKILLS.sharp },
        { name: 'b', skill: SKILLS.novice },
        { name: 'c', skill: SKILLS.grandmaster },
        { name: 'd', skill: SKILLS.expert },
      ],
    });
    let guard = 0;
    while (state.phase !== Phase.FINISHED) {
      if (++guard > 2000) throw new Error('fuzz game did not terminate');
      const acted = botTurn(state, rng);
      assert.notEqual(acted.kind, 'fallback', `botTurn had to fall back: ${JSON.stringify(acted)}`);
    }
  }
});

// --- search: world sampling, determinism, legality ---------------------------------

/** A mid-hand game: `steps` expert-played actions in, so history holds plays and passes. */
function midHand(seed, steps) {
  const state = createGame({
    seed,
    players: ['expert', 'expert', 'expert', 'expert'].map((n, i) => ({ name: `e${i}`, isHuman: false, skill: SKILLS[n] })),
  });
  const rng = makeRng(`${seed}:play`);
  for (let i = 0; i < steps && state.phase === Phase.PLAYING; i++) botTurn(state, rng);
  return state;
}

test('sampleWorld deals the unseen pool by the known counts, never a card we hold or that was played', () => {
  let checked = 0;
  let withEvents = 0;
  for (let i = 0; i < 12; i++) {
    const state = midHand(`world-check:${i}`, 8 + i * 3);
    if (state.phase !== Phase.PLAYING) continue;
    const view = seatView(state, state.turn);
    const unseen = unseenCards(view);
    const events = passEvents(view);
    checked += 1;
    if (events.length) withEvents += 1;
    const known = new Set(view.you.hand.map((x) => x.id));
    for (const h of view.history) if (h.action === 'play') for (const x of h.combo.cards) known.add(x.id);
    const rng = makeRng(`world-check:${i}:rng`);
    for (let w = 0; w < 5; w++) {
      const { hands } = sampleWorld(view, unseen, events, rng);
      assert.equal(hands[view.seat], null, 'our own seat is never dealt');
      const seen = new Set();
      for (let seat = 0; seat < SEATS; seat++) {
        if (seat === view.seat) continue;
        assert.equal(hands[seat].length, view.players[seat].cards, `seat ${seat} gets exactly its known card count`);
        for (const x of hands[seat]) {
          assert.ok(!known.has(x.id), `card ${x.id} is in our hand or already played`);
          assert.ok(!seen.has(x.id), `card ${x.id} dealt twice`);
          seen.add(x.id);
        }
      }
      assert.equal(seen.size, unseen.length, 'the three hands use the whole unseen pool');
    }
  }
  assert.ok(checked >= 8, `only ${checked} views were checked`);
  assert.ok(withEvents > 0, 'no mid-game view had a pass event, so inference never ran');
});

test('sampleWorld leans away from deals where a passer held a beating single', () => {
  // Seat 0 led a 7 and seat 1 passed. The history is hand-built, not played.
  const seven = card(7, 'diamond');
  const history = [
    { action: 'play', seat: 0, combo: classify([seven]) },
    { action: 'pass', seat: 1 },
  ];
  const mine = makeHand([[3, 'diamond'], [3, 'club']]);
  // Seven hidden cards over seats 1..3 (2, 2, 3). The nine is the only one that beats the 7.
  const nine = card(9, 'club');
  const four = card(4, 'club');
  const filler = makeHand([[5, 'heart'], [5, 'spade'], [6, 'heart'], [6, 'spade'], [3, 'heart']]);
  const unseen = [nine, four, ...filler];
  const view = {
    seat: 0,
    history,
    you: { hand: mine },
    players: [{ cards: 2 }, { cards: 2 }, { cards: 2 }, { cards: 3 }],
  };
  const events = passEvents(view);
  assert.equal(events.length, 1, 'the pass on a single is an event');
  assert.equal(events[0].seat, 1);
  assert.deepEqual(events[0].later, [], 'seat 1 played nothing after passing');

  const rng = makeRng('pass-lean');
  let held = 0;
  const N = 400;
  for (let i = 0; i < N; i++) {
    const { hands } = sampleWorld(view, unseen, events, rng);
    if (hands[1].some((x) => x.id === nine.id)) held += 1;
  }
  // Uniformly seat 1 holds 2 of 7 unseen cards, so the nine 29% of the time.
  assert.ok(held / N < 0.2, `the passer held the beating nine in ${held} of ${N} sampled worlds`);
});

test('grandmaster chooseMove is deterministic for a fixed rng seed', () => {
  for (let i = 0; i < 6; i++) {
    const state = midHand(`gm-determinism:${i}`, 6 + i * 4);
    if (state.phase !== Phase.PLAYING) continue;
    const view = seatView(state, state.turn);
    const a = chooseMove(view, SKILLS.grandmaster, makeRng(`gm-determinism:${i}:rng`));
    const b = chooseMove(view, SKILLS.grandmaster, makeRng(`gm-determinism:${i}:rng`));
    assert.deepEqual(a, b);
    assert.deepEqual(bestMove(view, SKILLS.grandmaster), bestMove(view, SKILLS.grandmaster));
  }
});

test('grandmaster honours leadMustInclude on the opening play', () => {
  for (let i = 0; i < 10; i++) {
    const state = createGame({
      seed: `gm-opening:${i}`,
      players: Array.from({ length: SEATS }, (_, s) => ({ name: `g${s}`, isHuman: false, skill: SKILLS.grandmaster })),
    });
    const view = seatView(state, state.turn);
    assert.notEqual(view.leadMustInclude, null, 'the opening lead has a required card');
    const move = chooseMove(view, SKILLS.grandmaster, makeRng(`gm-opening:${i}:rng`));
    assert.equal(move.action, 'play');
    assert.ok(move.cards.some((x) => x.id === view.leadMustInclude), 'the opening play contains the required card');
    assert.equal(play(state, state.turn, move.cards).ok, true, 'and the engine accepts it');
  }
});

test('no illegal move across 30 full all-grandmaster hands', () => {
  for (let i = 0; i < 30; i++) {
    const { actions } = simulateGame({ seed: `gm-full:${i}`, skills: Array(SEATS).fill('grandmaster') });
    const bad = actions.filter((a) => a.kind === 'fallback');
    assert.equal(bad.length, 0, `seed gm-full:${i}: ${bad.length} illegal decision(s)`);
  }
});

// --- three seats ---------------------------------------------------------------

const THREE_MODES = [
  { label: '17 cards, leftover discarded', handSize: 17, leftover: 'discard' },
  { label: '17 cards, leftover to the 3 of diamonds', handSize: 17, leftover: 'diamond' },
  { label: '13 cards, one hand discarded', handSize: 13, leftover: 'discard' },
];
const ALL_MODES = [...THREE_MODES, { label: 'four seats', seats: 4, handSize: 13, leftover: 'discard' }];
const seatsOf = (n, skill = null) => Array.from({ length: n }, (_, i) => ({ name: `p${i}`, skill }));
const deal = (mode, seed, skill) => createGame({
  seed, players: seatsOf(mode.seats ?? 3, skill), handSize: mode.handSize, leftover: mode.leftover,
});
const is3 = (suit) => (x) => x.rank === 3 && x.suit === suit;
/** Every card id reachable anywhere inside a view. */
function idsIn(value, out = new Set()) {
  if (value && typeof value === 'object') {
    if (typeof value.id === 'number') out.add(value.id);
    for (const child of Object.values(value)) idsIn(child, out);
  }
  return out;
}

test('createGame rejects a seat count, hand size or leftover rule it cannot deal', () => {
  assert.throws(() => createGame({ seed: 'x', players: seatsOf(2) }));
  assert.throws(() => createGame({ seed: 'x', players: seatsOf(5) }));
  assert.throws(() => createGame({ seed: 'x', players: seatsOf(4), handSize: 17 }));
  assert.throws(() => createGame({ seed: 'x', players: seatsOf(3), handSize: 18 }));
  assert.throws(() => createGame({ seed: 'x', players: seatsOf(3), leftover: 'keep' }));
});

test('200 seeds per mode conserve 52 cards and the lead seat holds the lowest dealt card', () => {
  for (const mode of ALL_MODES) {
    for (let i = 0; i < 200; i++) {
      const state = deal(mode, `three-deal:${i}`);
      const dealt = state.hands.flat();
      assert.equal(new Set([...dealt, ...state.setAside].map((x) => x.id)).size, 52, mode.label);
      assert.equal(cardsInPlay(state), 52, mode.label);
      assert.ok(state.hands[state.turn].some((x) => x.id === state.leadMustInclude), mode.label);
      assert.equal(state.leadMustInclude, dealt.reduce((a, b) => (cardValue(b) < cardValue(a) ? b : a)).id);
      const sizes = state.hands.map((h) => h.length).sort((a, b) => a - b);
      if (mode.leftover === 'diamond') {
        assert.deepEqual(sizes, [17, 17, 18]);
        assert.equal(state.setAside.length, 0);
        assert.ok(state.hands.find((h) => h.length === 18).some(is3('diamond')), 'the 18-card hand holds the 3d');
      } else {
        assert.deepEqual(sizes, state.hands.map(() => mode.handSize));
      }
    }
  }
});

test('leftover 3 of diamonds goes to the 3 of clubs holder, who then leads with it', () => {
  let found = 0;
  for (let i = 0; i < 2000 && found < 3; i++) {
    const aside = deal(THREE_MODES[0], `odd-3d:${i}`);
    if (!is3('diamond')(aside.setAside[0])) continue;
    found += 1;
    const clubSeat = aside.hands.findIndex((h) => h.some(is3('club')));
    const given = deal(THREE_MODES[1], `odd-3d:${i}`);
    assert.equal(given.hands[clubSeat].length, 18);
    assert.ok(given.hands[clubSeat].some(is3('diamond')));
    assert.equal(given.turn, clubSeat);
    assert.equal(given.leadMustInclude, card(3, 'diamond').id);
  }
  assert.ok(found > 0, 'no seed set the 3d aside');
});

test('with the 3 of diamonds set aside the next lowest card opens, and the error names it', () => {
  let checked = 0;
  for (let i = 0; i < 400; i++) {
    const state = deal(THREE_MODES[2], `no-3d:${i}`);
    if (!state.setAside.some(is3('diamond')) || state.setAside.some(is3('club'))) continue;
    checked += 1;
    const lead = card(3, 'club');
    assert.equal(state.leadMustInclude, lead.id);
    const other = state.hands[state.turn].find((x) => x.id !== lead.id);
    assert.match(play(state, state.turn, [other]).error, /must include the 3 of clubs/);
    assert.equal(play(state, state.turn, [lead]).ok, true);
  }
  assert.ok(checked > 0);
});

test('two passes clear a three-seat trick', () => {
  const state = deal(THREE_MODES[2], 'three-clear');
  const leader = state.turn;
  assert.equal(play(state, leader, [state.leadMustInclude]).ok, true);
  assert.equal(pass(state, state.turn).ok, true);
  assert.notEqual(state.trick, null);
  assert.equal(pass(state, state.turn).ok, true);
  assert.equal(state.trick, null);
  assert.equal(state.turn, leader);
  assert.deepEqual(passEvents(seatView(state, leader)).map((e) => e.seat), [(leader + 1) % 3, (leader + 2) % 3]);
});

test('20 hands per three-seat mode finish, and no view ever shows a set-aside card', () => {
  const skills = ['grandmaster', 'expert', 'novice'];
  for (const mode of THREE_MODES) {
    for (let i = 0; i < 20; i++) {
      const state = deal(mode, `three-hand:${i}`);
      state.players.forEach((p, s) => { p.skill = SKILLS[skills[(s + i) % 3]]; });
      const hidden = new Set(state.setAside.map((x) => x.id));
      const check = () => {
        for (let s = 0; s < 3; s++) {
          const view = seatView(state, s);
          assert.equal(view.setAside, hidden.size);
          for (const id of idsIn(view)) assert.ok(!hidden.has(id), `${mode.label}: set-aside card ${id} in a view`);
        }
      };
      const rng = makeRng(`three-hand:${i}:play`);
      let guard = 0;
      check();
      while (state.phase !== Phase.FINISHED) {
        assert.ok(++guard < 2000, 'hand did not terminate');
        assert.notEqual(botTurn(state, rng).kind, 'fallback', mode.label);
        check();
      }
      assert.equal(cardsInPlay(state), 52);
      assert.equal(settle(state, 3).payouts.reduce((a, b) => a + b, 0), 0);
    }
  }
});

test('three-seat rollout deals give each opponent their own count and leave the set-aside share undealt', () => {
  for (const mode of THREE_MODES) {
    let checked = 0;
    for (let i = 0; i < 10; i++) {
      const state = deal(mode, `three-world:${i}`, SKILLS.expert);
      const rng = makeRng(`three-world:${i}:play`);
      for (let n = 0; n < 4 + i * 2 && state.phase === Phase.PLAYING; n++) botTurn(state, rng);
      if (state.phase !== Phase.PLAYING) continue;
      checked += 1;
      const view = seatView(state, state.turn);
      const unseen = unseenCards(view);
      const { hands } = sampleWorld(view, unseen, passEvents(view), rng);
      assert.equal(hands.length, 3);
      assert.equal(hands[view.seat], null);
      const others = hands.filter(Boolean).flat();
      assert.equal(new Set(others.map((x) => x.id)).size, others.length);
      for (let s = 0; s < 3; s++) if (s !== view.seat) assert.equal(hands[s].length, view.players[s].cards);
      assert.equal(unseen.length - others.length, view.setAside, mode.label);
    }
    assert.ok(checked >= 5, `${mode.label}: only ${checked} views`);
  }
});

test('the search still runs when cards are set aside', () => {
  // With the search bailing out, grandmaster would match its own heuristic on every position.
  const heuristic = { ...SKILLS.grandmaster, search: null };
  for (const mode of THREE_MODES) {
    let differs = 0;
    for (let i = 0; i < 40 && !differs; i++) {
      const state = deal(mode, `three-search:${i}`, SKILLS.expert);
      const rng = makeRng(`three-search:${i}:play`);
      for (let n = 0; n < i % 12 && state.phase === Phase.PLAYING; n++) botTurn(state, rng);
      if (state.phase !== Phase.PLAYING) continue;
      const view = seatView(state, state.turn);
      const a = bestMove(view, SKILLS.grandmaster);
      const b = bestMove(view, heuristic);
      if (JSON.stringify(a) !== JSON.stringify(b)) differs += 1;
    }
    assert.ok(differs > 0, `${mode.label}: the search never changed a decision`);
  }
});

test('grandmaster decision time with an 18-card hand stays under 700 ms', () => {
  let slowest = 0;
  for (let i = 0; i < 8; i++) {
    const state = deal(THREE_MODES[1], `three-time:${i}`, SKILLS.grandmaster);
    assert.equal(state.hands[state.turn].length, 18);
    const rng = makeRng(`three-time:${i}:play`);
    while (state.phase === Phase.PLAYING) {
      const start = performance.now();
      botTurn(state, rng);
      slowest = Math.max(slowest, performance.now() - start);
    }
  }
  console.log(`[big2] slowest three-seat grandmaster decision: ${slowest.toFixed(1)} ms`);
  assert.ok(slowest < 700, `${slowest.toFixed(1)} ms`);
});

test('runSeries counts one win column per seat in a three-seat series', () => {
  const { wins } = runSeries({ games: 6, skills: ['sharp', 'sharp', 'sharp'], handSize: 17, leftover: 'diamond' });
  assert.equal(wins.length, 3);
  assert.equal(wins.reduce((a, b) => a + b, 0), 6);
});

test('with cards set aside, only the seat on lead is told the required card', () => {
  for (const mode of THREE_MODES) {
    const state = deal(mode, 'lead-view', SKILLS.steady);
    for (let seat = 0; seat < 3; seat++) {
      const told = seat === state.turn || state.setAside.length === 0;
      assert.equal(seatView(state, seat).leadMustInclude, told ? state.leadMustInclude : null, `${mode.label} seat ${seat}`);
    }
  }
});
