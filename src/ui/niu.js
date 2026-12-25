/**
 * Niu Niu 牛牛: the table (NiuView) and the solo game (NiuGame).
 *
 * The view paints nothing but engine.seatView() shapes, solo and rooms alike,
 * and borrows the HUD, felt and seat boxes from blackjack.css. Seat numbers are
 * table seats: 0 is the banker box, 1-4 the player seats.
 */

import { rankIndex } from '../core/cards.js';
import { currencyLabel, formatMoney } from '../core/currency.js';
import { RESCUE_EXIT, formatChips } from '../core/economy.js';
import { randomSeed } from '../core/rng.js';
import { recordBlackjackResult } from '../games/blackjack/stats.js';
import * as engine from '../games/niu/engine.js';
import { tripleReadout } from '../games/niu/rules.js';
import { TOP_MULTIPLE, canBank, chipDenominations, maxBet } from '../games/niu/tables.js';
import { createBetStepper } from './bjonline.js';
import { cardElement, installCardDefs } from './cardart.js';
import { announce, clear, el, wait } from './dom.js';
import { enableTableFullscreen } from './fullscreen.js';
import { createTurnCue } from './turncue.js';

// 25 cards at this step land in under 1.6 s. The duration is --dur-fast.
const DEAL_STEP_MS = 60;
const DEAL_CARD_MS = 120;
const FLIP_OUT_MS = 120;
const BOT_SHOW_MS = 700;
const BANKER_SHOW_MS = 900;
// Lets the banker's flip land before the dock reports on it.
const RESULT_DELAY_MS = 450;
const ERROR_MS = 4_000;
const NOTE_MS = 3_000;
// Buttons take each other's place in the dock, so the second half of a double
// tap lands on whatever appeared there.
const SAME_TAP_MS = 600;
const BOT_NAMES = ['Azman', 'Bee', 'Chandra', 'Farid'];

const seatData = (view, seat) => (seat === 0 ? view.banker : view.players[seat - 1]) ?? null;

/**
 * A room member only watches a seat a bot was dealt. A bot that merely stood in
 * for them carries their name with " (bot)", and that seat is still theirs.
 */
const dealtToBot = (data, playerName) => !!data.isBot
  && String(data.name).toLowerCase() !== `${playerName} (bot)`.toLowerCase();

const countedValue = (card) => {
  if (card.rank === 14) return 1;
  return card.rank === 15 ? 2 : Math.min(card.rank, 10);
};

/** "K + 4 + 3 (as 6) = 20, a bull": a swapped card says so, or the sum reads as wrong. */
function liftedReadout(cards) {
  const { isBull, sum } = tripleReadout(cards);
  if (!isBull) return `Not a bull (${sum})`;
  const printed = cards.reduce((total, c) => total + countedValue(c), 0);
  const swappable = cards.filter((c) => countedValue(c) === 3 || countedValue(c) === 6);
  let swapped = null;
  for (let mask = 0; mask < 1 << swappable.length; mask++) {
    const set = swappable.filter((_, i) => mask & (1 << i));
    const total = set.reduce((t, c) => t + (countedValue(c) === 3 ? 3 : -3), printed);
    if (total === sum && (!swapped || set.length < swapped.length)) swapped = set;
  }
  const terms = cards.map((c) => (swapped?.includes(c)
    ? `${rankIndex(c.rank)} (as ${countedValue(c) === 3 ? 6 : 3})`
    : rankIndex(c.rank)));
  return `${terms.join(' + ')} = ${sum}, a bull`;
}

/** The line under a shown hand. */
function handLine(hand) {
  const swaps = [...new Set(hand.swaps.map((s) => (s.as === 6 ? '3 as 6' : '6 as 3')))];
  return swaps.length ? `${hand.label} · ${swaps.join(', ')}` : hand.label;
}

/** The result line: the viewer's hand against the banker's, and what it paid. */
export function niuResultText(view) {
  const own = seatData(view, view.seat);
  if (!own?.hand) return '';
  if (view.seat === 0) {
    const others = view.players.filter(Boolean);
    const won = others.filter((p) => p.payout < 0).length;
    return `Your ${own.hand.label} banks at ${own.hand.multiple}× · beat ${won} of ${others.length}`;
  }
  const banker = view.banker.hand;
  const multiple = own.payout > 0 ? own.hand.multiple : banker.multiple;
  return `Your ${own.hand.label} against the banker’s ${banker.label} · ${multiple}×`;
}

function createBox(seat) {
  const name = el('span.bj-box__name');
  const bet = el('span.bj-box__bet');
  const cards = el('div.bj-box__cards');
  const total = el('span.bj-box__total');
  const result = el('div.bj-box__result');
  const box = el(seat === 0 ? 'div.bj-box.nn-banker' : 'div.bj-box', { dataset: { seat } },
    el('div.bj-box__row', name, bet), cards, total, result);
  return { box, name, bet, cards, total, result, sig: '', timer: null };
}

export class NiuView {
  /**
   * @param {{root: HTMLElement,
   *   meta: {online?: boolean, tableName: string, limits?: {min: number, max: number},
   *     currency?: string, bankroll: number, animations?: boolean, playerName?: string},
   *   handlers: {onShow: Function, onLeave: Function}}} options
   */
  constructor({ root, meta, handlers }) {
    installCardDefs();
    this.root = root;
    this.meta = { ...meta };
    this.handlers = handlers ?? {};
    this.view = null;
    this.mode = 'play';
    this.betting = null;
    this.resultText = '';
    this.againAction = null;
    this.leaveAction = null;
    this.shownBetting = null;
    this.lifted = new Set();
    this.note = '';
    this.sent = false;
    this.shownAt = 0;
    this.dealtAt = 0;
    this.written = '';
    this.dockSig = null;
    this.dealArmed = true;
    this.dealEnd = 0;
    this.dealTimer = null;
    this.flashTimer = null;
    this.flashing = false;
    this.nodes = {};
    this.build();
  }

  money(value, compact = false) {
    return this.meta.currency
      ? formatMoney(value, this.meta.currency, compact)
      : formatChips(value, compact);
  }

  signed(value) {
    const sign = value > 0 ? '+' : value < 0 ? '−' : '';
    return `${sign}${this.money(Math.abs(value))}`;
  }

  animationsOn() {
    if (this.meta.animations === false) return false;
    return !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  }

  build() {
    const n = this.nodes;
    clear(this.root);

    const leaveBtn = el('button.back-link', { type: 'button', 'aria-label': 'Leave table', onclick: () => this.handlers.onLeave?.() }, '←');
    n.limitsPill = el('span.bj-hud__pill', el('small', 'Bets'), el('b', '—'));
    n.bankPill = el('span.bj-hud__pill', el('small', this.meta.currency ? currencyLabel(this.meta.currency) : 'Chips'), el('b', this.money(this.meta.bankroll)));
    const hud = el('div.bj-hud',
      leaveBtn,
      el('span.bj-hud__title', `${this.meta.tableName} · Niu Niu`),
      el('div.bj-hud__spacer'),
      n.limitsPill, n.bankPill,
    );
    this.paintLimits(this.meta.limits);

    n.boxes = [0, 1, 2, 3, 4].map(createBox);
    n.felt = el('div.bj-felt',
      el('div.bj-mtable', n.boxes[0].box, el('div.bj-seatrow', ...n.boxes.slice(1).map((b) => b.box))),
    );

    n.hand = el('div.nn-hand');
    n.net = el('b.nn-net');
    // lan.js writes reconnect notices here, so it stays mounted in every state.
    n.comboLabel = el('span.bj-actions__label.nn-readout', { 'aria-live': 'polite' });
    n.findBtn = el('button.btn', { type: 'button', onclick: () => this.findBull() }, 'Find the bull');
    n.showBtn = el('button.btn.btn--primary', { type: 'button', onclick: () => this.show() }, 'Show hand');
    n.playRow = el('div.nn-play', n.findBtn, n.showBtn);
    n.bet = el('div.nn-bet');
    const settled = (action) => { if (Date.now() - this.shownAt >= SAME_TAP_MS) action?.(); };
    n.againBtn = el('button.btn.btn--primary', { type: 'button', onclick: () => settled(this.againAction) });
    n.leaveBtn = el('button.btn', { type: 'button', onclick: () => settled(this.leaveAction ?? this.handlers.onLeave) }, 'Leave');
    n.again = el('div.nn-again', n.againBtn, n.leaveBtn);
    n.dock = el('div.nn-dock',
      n.hand,
      el('div.nn-mid', n.net, n.comboLabel),
      el('div.nn-side', n.playRow, n.bet, n.again),
    );

    n.table = el('div.bj-table.nn-table', hud, n.felt, n.dock);
    this.root.append(
      n.table,
      el('div.bj-rotate-gate',
        el('div',
          el('div.bj-rotate-gate__icon', '↻'),
          el('h2', 'Turn your device'),
          el('p', 'The table is dealt across. Landscape gives every seat room to breathe.'),
        ),
      ),
    );
    this.teardownFullscreen = enableTableFullscreen(n.table, hud);
    this.cue = createTurnCue({ host: n.felt, online: !!this.meta.online });
    this.paintDockCards(null);
    this.paintControls();
  }

  paintLimits(limits) {
    if (!limits) return;
    this.nodes.limitsPill.querySelector('b').textContent = `${this.money(limits.min, true)}–${this.money(limits.max, true)}`;
  }

  setBankroll(value) {
    this.meta.bankroll = value;
    this.nodes.bankPill.querySelector('b').textContent = this.money(value);
  }

  // ---- painting --------------------------------------------------------------

  /** Clear the felt for the next deal. */
  newHand() {
    this.view = null;
    this.mode = 'play';
    this.betting = null;
    this.againAction = null;
    this.resetFelt();
    this.dealArmed = true;
    this.dealtAt = Date.now();
    this.paintControls();
  }

  resetFelt() {
    for (const box of this.nodes.boxes) {
      clearTimeout(box.timer);
      box.sig = '';
      clear(box.cards);
      box.total.textContent = '';
      box.result.textContent = '';
      box.box.classList.remove('is-mine', 'is-active');
    }
    this.dockSig = null;
    this.lifted.clear();
    this.note = '';
  }

  /** Paint a seatView. Safe to repeat: only what changed is rebuilt, so a running deal or flip is left alone. */
  update(view) {
    const nextHand = this.view?.phase === 'settled' && view.phase === 'players';
    if (nextHand) this.resetFelt();
    const untouched = view.phase === 'players' && ![view.banker, ...view.players].some((p) => p?.shown);
    const deal = (this.dealArmed || nextHand) && untouched && this.animationsOn();
    this.dealArmed = false;
    this.view = view;
    this.sent = false;
    if (view.phase !== 'settled') {
      this.mode = 'play';
      this.betting = null;
      this.againAction = null;
    }
    if (!view.you?.canShow) {
      this.lifted.clear();
      this.note = '';
    }

    this.paintLimits(view.limits);
    this.nodes.table.classList.toggle('is-still', !this.animationsOn());
    this.nodes.boxes.forEach((box, seat) => this.paintBox(box, seat, seatData(view, seat)));
    const own = seatData(view, view.seat);
    this.paintDockCards(own);
    if (deal) this.startDeal(view, own);
    this.paintControls();
  }

  paintBox(box, seat, data) {
    const mine = !!data && seat === this.view.seat && !dealtToBot(data, this.meta.playerName);
    const settled = this.view.phase === 'settled';
    box.box.classList.toggle('bj-box--empty', !data);
    box.box.classList.toggle('bj-box--you', mine);
    box.box.classList.toggle('is-mine', mine && !!this.view.you?.canShow);
    box.box.classList.toggle('is-active', seat === 0 && this.view.phase === 'banker');

    let name = seat === 0 ? 'Banker' : `Seat ${seat}`;
    if (mine) name = 'You';
    else if (data?.name) name = String(data.name);
    box.name.textContent = name;
    if (seat === 0) box.bet.textContent = name === 'Banker' ? '' : 'Banker';
    else box.bet.textContent = data ? this.money(data.bet, true) : '';

    // Your own cards arrive unmasked, so face up follows `shown`, not the data.
    let sig = '';
    if (data) sig = data.shown ? `up:${data.cards.map((c) => c.id).join(',')}` : `down:${data.cards.length}`;
    if (sig !== box.sig) {
      const flip = !!data?.shown && box.sig.startsWith('down') && this.animationsOn();
      box.sig = sig;
      clearTimeout(box.timer);
      if (flip) {
        box.total.textContent = '';
        for (const node of box.cards.children) {
          node.classList.remove('nn-deal');
          node.classList.add('nn-flip-out');
        }
        box.timer = setTimeout(() => this.fillBox(box, data, true), FLIP_OUT_MS);
      } else {
        this.fillBox(box, data, false);
      }
    }

    box.result.className = 'bj-box__result';
    box.result.textContent = '';
    if (settled && data) {
      // Off the payout: the engine calls a banker who broke even a winner.
      const paid = data.payout;
      box.result.classList.add(paid > 0 ? 'is-win' : paid < 0 ? 'is-lose' : 'is-push');
      box.result.textContent = paid === 0 ? 'Even' : `${paid > 0 ? 'Win' : 'Lose'} ${this.signed(paid)}`;
    }
  }

  fillBox(box, data, flipIn) {
    clear(box.cards);
    box.total.textContent = data?.shown ? handLine(data.hand) : '';
    if (!data) return;
    if (!data.shown) {
      for (let i = 0; i < data.cards.length; i++) box.cards.append(cardElement(null));
      return;
    }
    // Three that make the bull, a gap, the two that give the number.
    const { bull, pairIds } = data.hand;
    const byId = new Map(data.cards.map((c) => [c.id, c]));
    const order = bull.length ? [...bull, ...pairIds].map((id) => byId.get(id)) : data.cards;
    order.forEach((card, i) => {
      const node = cardElement(card);
      if (bull.length && i === bull.length) node.classList.add('nn-gap');
      if (flipIn) node.classList.add('nn-flip-in');
      box.cards.append(node);
    });
  }

  paintDockCards(own) {
    // A member watching a seat that was dealt to a bot gets no hand of their own.
    const cards = own && !dealtToBot(own, this.meta.playerName) && own.cards.every(Boolean) ? own.cards : [];
    const sig = cards.map((c) => c.id).join(',');
    if (sig === this.dockSig) return;
    this.dockSig = sig;
    this.lifted.clear();
    const hand = this.nodes.hand;
    clear(hand);
    if (!cards.length) {
      for (let i = 0; i < 5; i++) hand.append(el('span.nn-slot', { 'aria-hidden': 'true' }));
      return;
    }
    for (const card of cards) {
      const node = cardElement(card, { selectable: true });
      node.addEventListener('click', () => this.toggleCard(card.id));
      hand.append(node);
    }
  }

  /** Cards land one at a time round the table: the players in seat order, then the banker. */
  startDeal(view, own) {
    const order = [1, 2, 3, 4, 0].filter((seat) => seatData(view, seat));
    let last = 0;
    const land = (node, seat, round) => {
      const delay = (round * order.length + order.indexOf(seat)) * DEAL_STEP_MS;
      last = Math.max(last, delay);
      node.classList.add('nn-deal');
      node.style.setProperty('--nn-d', `${delay}ms`);
    };
    for (const seat of order) {
      [...this.nodes.boxes[seat].cards.children].forEach((node, i) => land(node, seat, i));
    }
    if (own) this.nodes.hand.querySelectorAll('.card').forEach((node, i) => land(node, view.seat, i));
    const total = last + DEAL_CARD_MS;
    this.dealEnd = performance.now() + total;
    clearTimeout(this.dealTimer);
    this.dealTimer = setTimeout(() => this.paintCue(), total);
  }

  /** Milliseconds until the last dealt card is down. */
  dealRemaining() {
    return Math.max(0, Math.ceil(this.dealEnd - performance.now()));
  }

  // ---- your hand -------------------------------------------------------------

  lift(ids) {
    this.lifted = new Set(ids);
    this.paintControls();
  }

  toggleCard(id) {
    if (this.mode !== 'play' || !this.view?.you?.canShow) return;
    const next = new Set(this.lifted);
    if (next.has(id)) next.delete(id);
    else if (next.size < 3) next.add(id);
    else return;
    this.note = '';
    this.lift(next);
  }

  findBull() {
    const bull = this.view?.you?.hand?.bull ?? [];
    this.note = bull.length ? '' : 'No bull here';
    this.lift(bull);
  }

  show() {
    // "Show hand" comes up where "Deal" was.
    if (this.sent || Date.now() - this.dealtAt < SAME_TAP_MS) return;
    this.shownAt = Date.now();
    // Held until the next view or refusal, so a double tap sends one Show.
    this.sent = true;
    this.paintControls();
    this.handlers.onShow?.();
  }

  // ---- dock ------------------------------------------------------------------

  status() {
    if (this.mode === 'result') return this.resultText;
    if (this.mode === 'betting') {
      if (this.betting.closed) return this.betting.closed;
      return this.betting.banking ? 'You bank: four bots bet against you' : 'Place your bet, then deal';
    }
    const view = this.view;
    if (!view) return '';
    const own = seatData(view, view.seat);
    if (!own || dealtToBot(own, this.meta.playerName)) return this.meta.bankroll < 1 ? 'Out of coins' : 'You join from the next hand';
    if (view.phase === 'settled') return this.meta.online ? 'Waiting for the next deal' : '';
    if (view.you.canShow) {
      if (this.note) return this.note;
      const picked = own.cards.filter((c) => this.lifted.has(c.id));
      return picked.length < 3 ? `${3 - picked.length} more to pick` : liftedReadout(picked);
    }
    if (view.seat === 0) return 'The players show first';
    const waiting = view.phase === 'banker' ? 'The banker shows last' : 'Waiting for the other hands';
    return own.hand ? `${own.hand.label}. ${waiting}` : waiting;
  }

  paintControls() {
    const n = this.nodes;
    const playing = this.mode === 'play' && !!this.view?.you?.canShow;
    n.playRow.hidden = !playing;
    n.showBtn.disabled = this.sent;
    n.hand.classList.toggle('is-live', playing);
    for (const node of n.hand.querySelectorAll('.card')) {
      const up = this.lifted.has(Number(node.dataset.cardId));
      node.classList.toggle('is-lifted', up);
      node.setAttribute('aria-pressed', String(up));
    }
    n.net.hidden = this.mode !== 'result';
    n.again.hidden = this.mode === 'play';
    n.leaveBtn.hidden = this.mode !== 'result';
    this.renderBet();
    if (!this.flashing) this.writeStatus();
    this.paintCue();
  }

  /** Write the readout, unless someone else has the label: lan.js puts its reconnect notices there. */
  writeStatus() {
    const label = this.nodes.comboLabel;
    if (label.textContent && label.textContent !== this.written) return;
    this.written = this.status();
    label.textContent = this.written;
  }

  renderBet() {
    const n = this.nodes;
    const b = this.betting;
    // Rebuilt only for new options, so stepping the bet keeps the pressed button.
    if (b === this.shownBetting) return;
    this.shownBetting = b;
    clear(n.bet);
    n.bet.hidden = !b || !!b.closed;
    if (n.bet.hidden) return;
    if (!b.banking) {
      n.bet.append(createBetStepper({
        min: b.steps[0],
        max: b.steps[b.steps.length - 1],
        steps: b.steps,
        value: b.value,
        money: (v) => this.money(v),
        onChange: b.onBet,
      }));
    }
    n.bet.append(el('button.btn.nn-bank', {
      type: 'button',
      'aria-pressed': String(b.banking),
      disabled: !!b.bankReason,
      onclick: () => { if (Date.now() - this.shownAt >= SAME_TAP_MS) b.onBank(!b.banking); },
    }, el('span', b.banking ? '✓ Bank this hand' : 'Bank this hand'), b.bankReason ? el('small', b.bankReason) : null));
  }

  paintCue() {
    const n = this.nodes;
    const mine = this.mode === 'play' && !!this.view?.you?.canShow && this.dealRemaining() === 0;
    if (!this.cue.set(mine, 'Show your hand')) return;
    // Over the banker's box: while you can show, it only holds card backs.
    const banker = n.boxes[0].box.getBoundingClientRect();
    const middle = (banker.top + banker.bottom) / 2 - n.felt.getBoundingClientRect().top;
    n.felt.style.setProperty('--turncue-top', `${middle}px`);
  }

  /**
   * The solo dock between hands, before anything has been dealt.
   * `betting` is {closed} or {steps, value, banking, bankReason, onBet, onBank, onDeal}.
   */
  showBetting(betting) {
    this.mode = 'betting';
    this.setBetting(betting);
  }

  /** New betting options, under a result or before the first hand. */
  setBetting(betting) {
    this.betting = betting;
    if (this.mode === 'betting') {
      this.nodes.againBtn.textContent = betting.closed ? 'Choose another table' : 'Deal';
      this.againAction = betting.closed ? () => this.handlers.onLeave?.() : betting.onDeal;
      if (!this.view) this.paintIdleBoxes(!!betting.banking);
    }
    this.paintControls();
  }

  /** Who sits where before the first solo deal. */
  paintIdleBoxes(banking) {
    this.nodes.boxes.forEach((box, seat) => {
      let name = seat ? BOT_NAMES[seat - 1] : 'Banker';
      if (seat === (banking ? 0 : 1)) name = 'You';
      box.name.textContent = name;
      box.bet.textContent = seat === 0 && banking ? 'Banker' : '';
      box.box.classList.toggle('bj-box--you', name === 'You');
    });
  }

  /** A bar in the dock, so the hands stay uncovered. */
  showResult({ net, handText, againLabel, onAgain, onLeave, betting = null }) {
    const n = this.nodes;
    this.mode = 'result';
    this.betting = betting;
    this.resultText = handText;
    this.flashing = false;
    clearTimeout(this.flashTimer);
    n.comboLabel.classList.remove('is-error');
    n.net.textContent = this.signed(net);
    n.net.className = `nn-net ${net > 0 ? 'is-win' : net < 0 ? 'is-loss' : 'is-even'}`;
    n.againBtn.textContent = againLabel;
    this.againAction = onAgain;
    this.leaveAction = onLeave;
    this.paintControls();
    n.againBtn.focus({ preventScroll: true });
  }

  flash(text, ms, isError) {
    clearTimeout(this.flashTimer);
    const label = this.nodes.comboLabel;
    this.flashing = !!text;
    label.classList.toggle('is-error', this.flashing && isError);
    if (!text) {
      this.writeStatus();
      return;
    }
    this.written = text;
    label.textContent = text;
    this.flashTimer = setTimeout(() => this.flash('', 0, false), ms);
  }

  flashError(text) {
    this.sent = false;
    this.paintControls();
    this.flash(String(text ?? ''), ERROR_MS, true);
  }

  /** Table-wide notice (a player left or came back). */
  caption(text) {
    const line = String(text ?? '');
    this.flash(line, NOTE_MS, false);
    if (line) announce(line);
  }

  toast(message) {
    const node = el('div.bj-toast', message);
    this.root.append(node);
    requestAnimationFrame(() => node.classList.add('is-on'));
    setTimeout(() => {
      node.classList.remove('is-on');
      setTimeout(() => node.remove(), 300);
    }, 1600);
  }

  destroy() {
    clearTimeout(this.dealTimer);
    clearTimeout(this.flashTimer);
    for (const box of this.nodes.boxes) clearTimeout(box.timer);
    this.teardownFullscreen?.();
    this.cue.destroy();
    clear(this.root);
  }
}

export class NiuGame {
  /**
   * @param {object} app the app context from main.js
   * @param {{table: object}} options
   */
  constructor(app, { table }) {
    this.app = app;
    this.table = table;
    this.bet = table.min;
    this.banking = false;
    this.round = null;
    this.viewer = 1;
    this.booked = true;
    this.pumping = false;
    this.stopped = false;
    this.view = null;
  }

  mount(root) {
    const { min, max, name } = this.table;
    this.view = new NiuView({
      root,
      meta: {
        online: false,
        tableName: name,
        limits: { min, max },
        bankroll: this.app.profile.bankroll,
        animations: this.app.profile.settings?.animations !== false,
      },
      handlers: { onShow: () => this.show(), onLeave: () => this.leave() },
    });
    this.view.showBetting(this.options());
    // A reload or a closed tab never reaches unmount(). A page kept for Back may
    // return, so only one that is really going settles here.
    this.onPageHide = (event) => { if (!event.persisted) this.forfeit(); };
    globalThis.addEventListener('pagehide', this.onPageHide);
  }

  unmount() {
    this.stopped = true;
    globalThis.removeEventListener('pagehide', this.onPageHide);
    this.forfeit();
    this.view?.destroy();
  }

  leave() {
    this.app.go('lobby', { gameId: 'niu' });
  }

  /**
   * What the dock may offer right now. Recomputed for every paint, so a bankroll
   * that dropped pulls the bet and the bank toggle down with it.
   */
  options() {
    const { table } = this;
    const { bankroll, rescueMode } = this.app.profile;
    if (table.rescue && !rescueMode) return { closed: `Back over ${formatChips(RESCUE_EXIT)}: the rescue table is closed` };
    const cap = maxBet(table, bankroll, rescueMode);
    const steps = chipDenominations(table).filter((v) => v <= cap);
    if (!steps.length) return { closed: 'Not enough chips for this table' };
    this.bet = Math.min(Math.max(this.bet, steps[0]), steps[steps.length - 1]);
    const bankable = canBank(table, bankroll, engine.SEAT_COUNT);
    if (!bankable) this.banking = false;
    return {
      steps,
      value: this.bet,
      banking: this.banking,
      bankReason: bankable ? '' : `Needs ${formatChips(table.max * TOP_MULTIPLE * engine.SEAT_COUNT, true)} to bank`,
      onBet: (value) => { this.bet = value; },
      onBank: (on) => {
        this.banking = on;
        this.view.setBetting(this.options());
      },
      onDeal: () => this.deal(),
    };
  }

  deal() {
    if (this.stopped || !this.booked) return;
    const options = this.options();
    if (options.closed) {
      this.view.showBetting(options);
      return;
    }
    const { min, max } = this.table;
    this.viewer = this.banking ? 0 : 1;
    const seats = BOT_NAMES.map((name, i) => (i + 1 === this.viewer
      ? { name: 'You', isHuman: true, bet: this.bet }
      : { name, isHuman: false }));
    this.round = engine.startRound({
      seed: randomSeed(), limits: { min, max }, seats, bankerIsHuman: this.viewer === 0,
    });
    this.booked = false;
    this.view.newHand();
    this.view.update(this.snapshot());
    this.pump();
  }

  /** The engine's view, with the seat and names a room's frame would carry. */
  snapshot() {
    const view = engine.seatView(this.round, this.viewer);
    const named = (p, seat, botName) => p && {
      ...p, name: seat === this.viewer ? 'You' : botName, isBot: seat !== this.viewer,
    };
    return {
      ...view,
      game: 'niu',
      seat: this.viewer,
      banker: named(view.banker, 0, 'Banker'),
      players: view.players.map((p, i) => named(p, i + 1, BOT_NAMES[i])),
    };
  }

  show() {
    const { round } = this;
    if (!round || this.stopped) return;
    const res = this.viewer === 0 ? engine.showBanker(round) : engine.showSeat(round, this.viewer - 1);
    if (!res.ok) {
      this.view.flashError(res.error);
      return;
    }
    this.view.update(this.snapshot());
    this.pump();
  }

  pause(ms) {
    return wait(this.app.profile.settings?.animations === false ? 60 : ms);
  }

  /**
   * Show the bot hands one at a time, then a bot banker. The player may show at
   * any point; show() changes the round and this loop reads it on its next turn.
   */
  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    const { round } = this;
    const live = () => !this.stopped && this.round === round;
    while (live() && round.phase !== 'settled') {
      const dealing = this.view.dealRemaining();
      if (dealing > 0) {
        await wait(dealing);
        continue;
      }
      const botDue = round.phase === 'players' && round.players.some((p, i) => p && !p.shown && i + 1 !== this.viewer);
      if (botDue) await this.pause(BOT_SHOW_MS);
      else if (round.phase === 'banker' && this.viewer !== 0) await this.pause(BANKER_SHOW_MS);
      else break;
      if (!live()) break;
      engine.botStep(round, (seat) => seat !== this.viewer, this.viewer !== 0);
      this.view.update(this.snapshot());
    }
    this.pumping = false;
    if (live() && round.phase === 'settled') this.finish(round);
  }

  async finish(round) {
    const net = this.book(engine.roundNet(round, this.viewer));
    let handText = niuResultText(this.snapshot());
    announce(net > 0 ? `You win ${formatChips(net)}` : net < 0 ? `You lose ${formatChips(-net)}` : 'You break even');
    await this.pause(RESULT_DELAY_MS);
    if (this.stopped || this.round !== round) return;
    const options = this.options();
    if (options.closed) handText = `${handText}. ${options.closed}`;
    this.view.showResult({
      net,
      handText,
      againLabel: options.closed ? 'Choose another table' : 'Deal',
      onAgain: options.closed ? () => this.leave() : () => this.deal(),
      onLeave: () => this.leave(),
      betting: options.closed ? null : options,
    });
  }

  /** Book the hand once. Returns what moved: a rescue loss stops at zero. */
  book(net) {
    if (this.booked) return 0;
    this.booked = true;
    const { bankrollChange, applied } = recordBlackjackResult(this.app.profile, 'niu', net);
    this.app.refreshChrome?.();
    if (!this.stopped) {
      this.view.setBankroll(this.app.profile.bankroll);
      if (bankrollChange.wentBankrupt) this.view.toast(`Under ${formatChips(RESCUE_EXIT)} chips: the rescue table is open`);
      if (bankrollChange.leftRescue) this.view.toast(`Back over ${formatChips(RESCUE_EXIT)}: off rescue chips`);
    }
    return applied;
  }

  /** The cards are out, so leaving settles the hand as it would have played. */
  forfeit() {
    const { round } = this;
    if (!round || this.booked) return;
    for (let i = 0; i < engine.SEAT_COUNT; i++) engine.showSeat(round, i);
    engine.showBanker(round);
    this.book(engine.roundNet(round, this.viewer));
  }
}
