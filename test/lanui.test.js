// The DOM-free parts of the online screens: methods run against a stand-in `this`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BjOnlineView } from '../src/ui/bjonline.js';
import { LanScreens } from '../src/ui/lan.js';

function guestOnResultSheet(game) {
  const settings = { game, pot: 100, startingChips: 1000 };
  let destroyed = 0;
  let built = 0;
  const table = () => ({ destroy: () => { destroyed += 1; }, setBankroll() {}, update() {}, newHand() {} });
  const screens = Object.assign(Object.create(LanScreens.prototype), {
    session: {},
    room: { code: 'ABCDE', phase: 'finished', settings, seats: [{ id: 'me', seat: 0, chips: 1000 }] },
    you: 'me',
    table: table(),
    tableGame: game,
    sheetHand: 1,
    dismissedHand: null,
    syncRoute() {},
    startKeepAlive() {},
    endReconnect() {},
    clearResult() { this.sheetHand = null; },
    renderTable() { built += 1; this.tableGame = game; this.table = table(); },
    onBig2View() {},
  });
  const room = (patch) => screens.onRoom({ you: 'me', room: { ...screens.room, settings: { ...settings, ...patch } } });
  const deal = () => {
    screens.room = { ...screens.room, phase: 'playing' };
    screens.onView({ hand: 2, view: { deal: 0 } });
  };
  return { room, deal, counts: () => ({ destroyed, built }) };
}

test('a stake changed under an open result sheet rebuilds the table for the next hand', () => {
  for (const game of ['big2', 'texas', 'doudizhu']) {
    const guest = guestOnResultSheet(game);
    guest.room({ pot: 500, startingChips: 5000 });
    assert.deepEqual(guest.counts(), { destroyed: 0, built: 0 }, `${game}: the sheet stays up`);
    guest.deal();
    assert.deepEqual(guest.counts(), { destroyed: 1, built: 1 }, game);
  }
});

test('an unchanged stake keeps the table', () => {
  const guest = guestOnResultSheet('big2');
  guest.room({});
  guest.deal();
  assert.deepEqual(guest.counts(), { destroyed: 0, built: 0 });
});

function banLuckStatus(view, bankroll) {
  const label = { textContent: '', classList: { remove() {} } };
  BjOnlineView.prototype.paintStatus.call({ view, meta: { bankroll }, nodes: { comboLabel: label } });
  return label.textContent;
}

test('Ban Luck tells an unseated-for-this-hand player when they join', () => {
  const view = { phase: 'players', seat: 2, activeSeat: 1, seats: [{ name: 'Ann' }, null, null, null] };
  assert.equal(banLuckStatus(view, 1000), 'You join from the next hand');
  assert.equal(banLuckStatus(view, 0), 'Out of coins');
  const dealtIn = { ...view, seat: 1, activeSeat: 2, seats: [{ name: 'Me' }, { name: 'Ann' }, null, null] };
  assert.equal(banLuckStatus(dealtIn, 1000), 'Ann is playing');
});
