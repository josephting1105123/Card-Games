// The create form and settings panel, run against just enough of a DOM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defaultSettings } from '../src/net/protocol.js';
import { LanScreens } from '../src/ui/lan.js';
import { createSettingsPanel } from '../src/ui/roomsettings.js';

class FakeNode {
  constructor(tag) {
    this.tag = tag;
    this.childNodes = [];
    this.parent = null;
    this.attrs = {};
    this.listeners = {};
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.textContent = '';
    this.classList = { add() {}, remove() {} };
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  append(...nodes) { for (const n of nodes) { n.parent = this; this.childNodes.push(n); } }
  removeChild(n) { this.childNodes.splice(this.childNodes.indexOf(n), 1); n.parent = null; }
  remove() { this.parent?.removeChild(this); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  fire(type) { for (const fn of this.listeners[type] ?? []) fn({ preventDefault() {} }); }
  contains(n) { for (; n; n = n.parent) if (n === this) return true; return false; }
  // Like a browser, nothing hidden or disabled takes focus.
  focus() {
    for (let n = this; n; n = n.parent) if (n.hidden || n.disabled) return;
    document.activeElement = this;
  }
  find(match) {
    if (match(this)) return this;
    for (const c of this.childNodes) {
      const hit = c.find(match);
      if (hit) return hit;
    }
    return null;
  }
}

globalThis.Node = FakeNode;
globalThis.document = {
  activeElement: null,
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => Object.assign(new FakeNode('#text'), { textContent: text }),
};

const tagged = (root, tag) => root.find((n) => n.tag === tag);
const head = (panel, id) => panel.node.find((n) => n.tag === 'button' && n.attrs.id?.endsWith(`-${id}-head`));

function createForm() {
  const form = new FakeNode('div');
  const sent = [];
  const screens = Object.assign(Object.create(LanScreens.prototype), {
    formRun: 0,
    online: true,
    name: 'Ann',
    session: {},
    reachable: () => true,
    socketUrl: () => 'ws://test',
    dropTable() {},
    shell(...children) { form.append(...children.filter(Boolean)); return { classList: { add() {} } }; },
    // The first socket is refused: its close arrives while the retry loop carries on.
    async connectFresh() {
      const client = { createRoom: (name, settings) => sent.push({ settings, open: this.openGameRow }) };
      this.client = client;
      this.onDisconnect(client, {});
      return client;
    },
  });
  screens.renderCreate();
  const submit = async () => {
    form.find((n) => n.tag === 'button' && n.childNodes[0]?.textContent === 'Open the room').fire('click');
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { screens, sent, submit };
}

test('a refused first connection still opens the Game row in the new room', async () => {
  const { screens, sent, submit } = createForm();
  await submit();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].open, true);
  // The server turning the room down still drops it.
  screens.reenable();
  assert.equal(screens.openGameRow, false);
});

function hostPanel(game, extra = {}) {
  const sent = [];
  const panel = createSettingsPanel({
    mode: 'host',
    settings: defaultSettings(game),
    money: String,
    onChange: (patch) => sent.push(patch),
    ...extra,
  });
  return { panel, sent };
}

test('focus moves to the Game row when the row holding it disappears', () => {
  for (const onHeader of [false, true]) {
    const { panel } = hostPanel('big2');
    head(panel, 'skill').fire('click');
    (onHeader ? head(panel, 'skill') : tagged(panel.node, 'select')).focus();
    panel.update({ notes: { noBotSeats: true } });
    assert.equal(document.activeElement, head(panel, 'game'));
  }
});

test('a header pressed over a half-typed amount never hides the reset question', () => {
  const { panel, sent } = hostPanel('big2', { pursesDiffer: true });
  head(panel, 'coins').fire('click');
  const other = tagged(panel.node, 'input');
  other.value = '778';
  other.fire('input');
  // Pressed without moving focus, so the box never blurred.
  head(panel, 'game').fire('click');
  assert.equal(head(panel, 'coins').getAttribute('aria-expanded'), 'true');
  assert.equal(head(panel, 'game').getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement.childNodes[0].textContent, 'Keep');
  assert.deepEqual(sent, []);
});

test('focusing the invite link does not add a row that shifts the page', () => {
  const css = readFileSync(new URL('../styles/app.css', import.meta.url), 'utf8');
  const rules = [...css.matchAll(/\.rp-link:focus\s*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(rules.length > 0);
  assert.equal(rules.some((body) => body.includes('100%') && !body.includes('absolute')), false);
});
