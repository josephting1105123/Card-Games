// The Niu Niu and In Between tables, built on a stand-in document: enough DOM to
// construct a view and press its buttons.
import test from 'node:test';
import assert from 'node:assert/strict';

class FakeNode {
  constructor() {
    this.childNodes = [];
    this.listeners = {};
    this.dataset = {};
    this.style = { cssText: '', setProperty() {} };
    this.textContent = '';
    this.className = '';
    const classes = new Set();
    this.classList = {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
    };
  }
  get children() { return this.childNodes; }
  get firstChild() { return this.childNodes[0] ?? null; }
  append(...nodes) { this.childNodes.push(...nodes); }
  appendChild(node) { this.append(node); }
  removeChild(node) { this.childNodes.splice(this.childNodes.indexOf(node), 1); }
  remove() {}
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener() {}
  setAttribute() {}
  querySelector(selector) {
    this.found ??= {};
    return (this.found[selector] ??= new FakeNode());
  }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { top: 0, bottom: 0 }; }
  focus() {}
  click() { for (const fn of this.listeners.click ?? []) fn({}); }
}

globalThis.Node = FakeNode;
globalThis.document = {
  createElement: () => new FakeNode(),
  createTextNode: (text) => Object.assign(new FakeNode(), { textContent: text }),
  getElementById: () => new FakeNode(),
  addEventListener() {},
  removeEventListener() {},
};

const { NiuView } = await import('../src/ui/niu.js');
const { DragonGateGame, DragonGateView } = await import('../src/ui/dragongate.js');
const { tableById } = await import('../src/games/dragongate/tables.js');

function niuTable(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const sent = { shows: 0, left: 0, again: 0 };
  const view = new NiuView({
    root: new FakeNode(),
    meta: { tableName: 'Low', bankroll: 1000, animations: false },
    handlers: { onShow: () => { sent.shows += 1; }, onLeave: () => { sent.left += 1; } },
  });
  const result = () => view.showResult({
    net: 10, handText: 'done', againLabel: 'Deal', onAgain: () => { sent.again += 1; },
  });
  return { view, sent, result };
}

test('a double tap on Show hand does not press the button that replaces it', (t) => {
  const { view, sent, result } = niuTable(t);
  view.nodes.showBtn.click();
  result();
  t.mock.timers.tick(180);
  view.nodes.leaveBtn.click();
  view.nodes.againBtn.click();
  assert.deepEqual(sent, { shows: 1, left: 0, again: 0 });
  t.mock.timers.tick(600);
  view.nodes.leaveBtn.click();
  view.nodes.againBtn.click();
  assert.deepEqual(sent, { shows: 1, left: 1, again: 1 });
});

test('a double tap on Deal does not show the hand', (t) => {
  const { view, sent } = niuTable(t);
  view.newHand();
  t.mock.timers.tick(180);
  view.nodes.showBtn.click();
  assert.equal(sent.shows, 0);
  t.mock.timers.tick(600);
  view.nodes.showBtn.click();
  assert.equal(sent.shows, 1);
});

test('the Niu readout leaves a reconnect notice up', (t) => {
  const { view } = niuTable(t);
  const label = view.nodes.comboLabel;
  view.showBetting({ closed: 'Closed' });
  assert.equal(label.textContent, 'Closed');
  label.textContent = 'Reconnecting to room ABCDE…';
  view.lift([]);
  view.caption('Ann left');
  t.mock.timers.tick(5000);
  label.textContent = 'Reconnecting to room ABCDE…';
  view.lift([]);
  view.flash('', 0, false);
  assert.equal(label.textContent, 'Reconnecting to room ABCDE…');
  label.textContent = '';
  view.lift([]);
  assert.equal(label.textContent, 'Closed');
});

test('a reload mid-round books the loss so far in In Between', (t) => {
  const pagehide = [];
  globalThis.addEventListener = (type, fn) => { if (type === 'pagehide') pagehide.push(fn); };
  globalThis.removeEventListener = () => {};
  t.after(() => { delete globalThis.addEventListener; delete globalThis.removeEventListener; });
  for (const method of ['build', 'newHand', 'update', 'caption']) {
    t.mock.method(DragonGateView.prototype, method, () => {});
  }
  t.mock.method(DragonGateGame.prototype, 'pump', () => {});
  const table = tableById('low');
  const profile = { name: 'Ann', bankroll: 25_000, settings: {}, stats: {} };
  const game = new DragonGateGame({ profile }, { table });
  const booked = [];
  t.mock.method(game, 'settle', (net) => booked.push(net));
  game.mount(new FakeNode());
  game.state.players[0].stack -= 800;
  const before = game.state.players[0].stack - game.state.players[0].startStack;
  for (const fn of pagehide) fn({ persisted: false });
  assert.deepEqual(booked, [before]);
});

test('an arrow key moves the bet by the slider’s own step', () => {
  const amounts = [];
  const view = {
    stake: 1000,
    sv: { ante: 100 },
    legal: { canBet: true, minBet: 100, maxBet: 5000 },
    nodes: { slider: {}, amount: {}, postCost: {} },
    fmt: (v) => String(v),
    setStake(v) { DragonGateView.prototype.setStake.call(this, v); amounts.push(this.stake); },
    slideUnit: DragonGateView.prototype.slideUnit,
  };
  const press = (key) => DragonGateView.prototype.onSliderKey?.call(view, { key, preventDefault() {} });
  press('ArrowRight');
  press('ArrowLeft');
  assert.deepEqual(amounts, [1010, 1000]);
});
