import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BIG2_MIN_STACK, C2S, SEATS_BY_GAME, STACK_PRESETS, SUGGESTED_STACK, TEXAS_MIN_STACK,
  dealProblem, defaultSettings, fillsBots, minStackFor, potForStack, sanitiseSettings, seatsFor,
} from '../src/net/protocol.js';

const GAMES = Object.keys(SEATS_BY_GAME);

test('every game carries the table options with their defaults', () => {
  for (const game of GAMES) {
    for (const settings of [defaultSettings(game), sanitiseSettings({ game })]) {
      assert.equal(settings.big2Table, 'four13');
      assert.equal(settings.big2Leftover, 'discard');
      assert.equal(settings.fillBots, true);
      assert.equal('humanSeats' in settings, false);
    }
  }
});

test('the options survive a game switch, and junk falls back', () => {
  const chosen = sanitiseSettings({ game: 'blackjack', big2Table: 'three13', big2Leftover: 'diamond', fillBots: false });
  const switched = sanitiseSettings({ ...chosen, game: 'big2' });
  assert.equal(switched.big2Table, 'three13');
  assert.equal(switched.big2Leftover, 'diamond');
  assert.equal(switched.fillBots, false);
  const junk = sanitiseSettings({ big2Table: 'five', big2Leftover: 7, fillBots: 0 });
  assert.equal(junk.big2Table, 'four13');
  assert.equal(junk.big2Leftover, 'discard');
  assert.equal(junk.fillBots, true);
  assert.equal(sanitiseSettings({ fillBots: 'false' }).fillBots, true);
});

test('an old client is understood and its seat count ignored', () => {
  const settings = sanitiseSettings({ game: 'big2', humanSeats: 3, pot: 100, startingChips: 1_000 });
  assert.equal('humanSeats' in settings, false);
  assert.equal(settings.big2Table, 'four13');
  assert.equal('SEAT_FILL' in C2S, false);
});

test('one suggested stack works for every game', () => {
  assert.equal(SUGGESTED_STACK, 1_000);
  assert.deepEqual(STACK_PRESETS, [500, 1_000, 2_000, 5_000]);
  const pots = { doudizhu: 20, big2: 100, blackjack: 20, texas: 10 };
  for (const game of GAMES) {
    assert.equal(defaultSettings(game).startingChips, SUGGESTED_STACK);
    assert.equal(defaultSettings(game).pot, pots[game]);
    assert.equal(potForStack(game, SUGGESTED_STACK), pots[game]);
  }
  assert.equal(potForStack('big2', 149), 10);
  assert.equal(minStackFor('big2'), BIG2_MIN_STACK);
  assert.equal(minStackFor('texas'), TEXAS_MIN_STACK);
  assert.equal(minStackFor('doudizhu'), 50);
  assert.equal(minStackFor('blackjack'), 50);
});

test('a missing pot or stack is derived from the other', () => {
  const perPot = { doudizhu: 50, big2: 10, blackjack: 50, texas: 100 };
  for (const game of GAMES) {
    assert.equal(sanitiseSettings({ game, startingChips: 2_000 }).pot, potForStack(game, 2_000));
    assert.equal(sanitiseSettings({ game, pot: 20 }).startingChips, 20 * perPot[game]);
    assert.equal(sanitiseSettings({ game, pot: 7, startingChips: 999 }).pot, 7);
  }
});

test('a bad stack never produces an unusable room', () => {
  // NaN arrives as null over the wire, so null and its Number()-is-0 cousins count as missing.
  for (const bad of [NaN, 'lots', null, '', ' ', [], false, true]) {
    assert.equal(sanitiseSettings({ startingChips: bad }).startingChips, SUGGESTED_STACK);
    assert.equal(sanitiseSettings({ startingChips: bad, pot: 5 }).startingChips, 250);
  }
  for (const bad of [0, -5]) {
    const out = sanitiseSettings({ startingChips: bad });
    assert.equal(out.startingChips, 1);
    assert.equal(out.pot, 1);
  }
  assert.equal(sanitiseSettings({ startingChips: '500' }).startingChips, 500);
});

test('only the three-handed Big Two tables change the seat count', () => {
  for (const game of GAMES) assert.equal(seatsFor(defaultSettings(game)), SEATS_BY_GAME[game]);
  for (const big2Table of ['three17', 'three13']) {
    assert.equal(seatsFor(sanitiseSettings({ game: 'big2', big2Table })), 3);
    assert.equal(seatsFor(sanitiseSettings({ game: 'texas', big2Table })), 6);
  }
});

test('bots are only optional in Ban Luck and Hold’em', () => {
  for (const game of GAMES) {
    const optional = game === 'blackjack' || game === 'texas';
    assert.equal(fillsBots(sanitiseSettings({ game, fillBots: false })), !optional);
    assert.equal(fillsBots(sanitiseSettings({ game })), true);
  }
});

const sat = (chips = 1_000) => ({ taken: true, connected: true, chips });
const away = { taken: true, connected: false, chips: 1_000 };
const empty = { taken: false, connected: false, chips: 0 };
const table = (game, fillBots) => sanitiseSettings({ game, fillBots });

test('nothing is dealt to an unattended table', () => {
  for (const game of GAMES) {
    assert.equal(dealProblem(table(game), [empty, away, empty]), 'nobody is sitting at the table');
  }
  assert.equal(dealProblem(table('doudizhu'), [sat(), empty, empty]), null);
});

test('Ban Luck without bots needs a funded player against the banker', () => {
  const problem = 'Ban Luck needs someone in a player seat';
  const settings = table('blackjack', false);
  assert.equal(dealProblem(settings, [sat(), empty, empty, empty, empty]), problem);
  assert.equal(dealProblem(settings, [sat(), sat(0), away, empty, empty]), problem);
  assert.equal(dealProblem(settings, [empty, empty, empty, empty, sat(1)]), null);
  assert.equal(dealProblem(table('blackjack'), [sat(), empty, empty, empty, empty]), null);
});

test('Hold’em needs two funded seats, counting bots only when they fill', () => {
  const problem = 'Hold’em needs two players with coins';
  const off = table('texas', false);
  assert.equal(dealProblem(off, [sat(), empty, away, empty, empty, empty]), problem);
  assert.equal(dealProblem(off, [sat(), sat(0), empty, empty, empty, empty]), problem);
  assert.equal(dealProblem(off, [sat(), sat(1), empty, empty, empty, empty]), null);
  assert.equal(dealProblem(table('texas'), [sat(), empty, empty, empty, empty, empty]), null);
  assert.equal(dealProblem(table('texas'), [sat(0), sat(0), sat(0), sat(0), sat(0), sat(0)]), problem);
});
