/**
 * In Between 射龙门: two gate cards, and a bet that the third falls between them.
 *
 * DragonGateGame owns the solo round (engine state, bots, bankroll) and
 * DragonGateView draws nothing but what a seatView says, so a room client can
 * feed the same view. The one beat the view keeps for itself is the reveal: a
 * room sends a single 'shown' view holding the third card, the outcome and the
 * moved coins, so the view has to hold them back until the card lands.
 */

import { formatMoney } from '../core/currency.js';
import { formatChips } from '../core/economy.js';
import { makeRng, randomSeed } from '../core/rng.js';
import { recordBlackjackResult } from '../games/blackjack/stats.js';
import { botTurn } from '../games/dragongate/ai.js';
import { Phase, act, advance, createRound, gateRank, seatView } from '../games/dragongate/engine.js';
import { MAX_BUYIN_ANTES, buyIn, minBuyIn } from '../games/dragongate/tables.js';
import { cardElement, installCardDefs } from './cardart.js';
import { announce, clear, el, wait } from './dom.js';
import { enableTableFullscreen } from './fullscreen.js';
import { createTurnCue } from './turncue.js';

const REVEAL_MS = 500;
const HOLD_MS = 1600;
const SKIP_MS = 1600;
const RESULT_DELAY_MS = 900;
const CAPTION_MS = 2600;
/** A second tap inside this is the same press, not a second decision. */
const RESEND_MS = 600;
const BOT_NAMES = ['Mei', 'Chen', 'Lin', 'Bao', 'Fang', 'Hui', 'Qiao', 'Rong', 'Wen', 'Jun'];
const BOLD = { style: 'bold' };
const RANKS = ['', 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
// Clockwise from the viewer at the bottom, spread so a short table stays symmetric.
const SLOTS = {
  2: ['self', 'top'],
  3: ['self', 'tl', 'tr'],
  4: ['self', 'bl', 'top', 'br'],
  5: ['self', 'bl', 'tl', 'tr', 'br'],
  6: ['self', 'bl', 'tl', 'top', 'tr', 'br'],
};

/** The ranks that win on a gate, "5 to 10"; empty when no card can. */
function winningRanks(gate) {
  const low = gateRank(gate[0]) + 1;
  const high = gateRank(gate[1]) - 1;
  if (high < low) return '';
  return low === high ? RANKS[low] : `${RANKS[low]} to ${RANKS[high]}`;
}

export class DragonGateGame {
  /**
   * @param {object} app the app context from main.js
   * @param {{table: object}} options
   */
  constructor(app, { table }) {
    this.app = app;
    this.table = table;
    this.stopped = false;
    this.pumping = false;
    this.settled = true;
    this.state = null;
  }

  mount(root) {
    const profile = this.app.profile;
    if (profile.bankroll < minBuyIn(this.table)) {
      this.app.replace('lobby', { gameId: 'dragongate' });
      return;
    }
    this.tableRng = makeRng(`${randomSeed()}:table`);
    this.seats = [{ name: profile.name || 'You', isHuman: true, isBot: false, stack: buyIn(this.table, profile.bankroll) }];
    for (let i = 1; i < 5; i++) this.seats.push(this.newBot());

    this.view = new DragonGateView({
      root,
      meta: {
        tableName: this.table.name,
        ante: formatChips(this.table.ante, true),
        bankroll: profile.bankroll,
        animations: profile.settings?.animations !== false,
      },
      handlers: {
        onAction: (action) => this.onAction(action),
        onLeave: () => this.leave(),
      },
    });
    // A reload or a closed tab never reaches unmount(). A page kept for Back may
    // return, so only one that is really going settles here.
    this.onPageHide = (event) => { if (!event.persisted) this.forfeit(); };
    globalThis.addEventListener('pagehide', this.onPageHide);
    this.newRound();
  }

  unmount() {
    globalThis.removeEventListener('pagehide', this.onPageHide);
    this.forfeit();
    this.stopped = true;
    this.view?.destroy();
  }

  leave() {
    this.app.go('lobby', { gameId: 'dragongate' });
  }

  newBot() {
    const taken = new Set(this.seats.map((s) => s.name));
    const pool = BOT_NAMES.filter((name) => !taken.has(name));
    const name = pool[Math.floor(this.tableRng() * pool.length)];
    return { name, isHuman: false, isBot: true, skill: this.table.skill, stack: this.table.ante * MAX_BUYIN_ANTES };
  }

  newRound() {
    if (this.stopped || this.pumping || this.seats[0].stack < this.table.ante) return;
    const seated = [];
    for (let i = 1; i < this.seats.length; i++) {
      if (this.seats[i].stack >= minBuyIn(this.table)) continue;
      this.seats[i] = this.newBot();
      seated.push(this.seats[i].name);
    }
    const seed = randomSeed();
    this.rng = makeRng(`${seed}:bots`);
    this.state = createRound({ seed, players: this.seats, ante: this.table.ante });
    this.settled = false;
    this.view.newHand();
    if (seated.length) this.view.caption(`${seated.join(' and ')} ${seated.length === 1 ? 'sits' : 'sit'} down`);
    this.pump();
  }

  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      await this.loop();
    } finally {
      this.pumping = false;
    }
  }

  /** Let the bots and the house play, and stop on your gate or at the end of the round. */
  async loop() {
    const st = this.state;
    while (!this.stopped) {
      this.view.update(seatView(st, 0));
      if (st.phase === Phase.FINISHED) {
        await this.finishRound();
        return;
      }
      if (st.phase === Phase.GATE) {
        if (st.turn === 0) return;
        const animated = this.app.profile.settings?.animations !== false;
        await wait(animated ? 700 + this.rng() * 400 : 300);
      } else {
        // These are reading time, not motion, so they stay with animations off.
        await wait(st.phase === Phase.SKIP ? SKIP_MS : REVEAL_MS + HOLD_MS);
      }
      if (this.stopped) return;
      botTurn(st, this.rng);
    }
  }

  onAction(action) {
    if (this.stopped || this.pumping || this.state?.turn !== 0) return;
    const res = act(this.state, 0, action);
    if (!res.ok) {
      announce(res.error);
      this.view.flashError(res.error);
      return;
    }
    this.pump();
  }

  async finishRound() {
    const st = this.state;
    st.players.forEach((p, i) => { this.seats[i].stack = p.stack; });
    const net = st.result.net[0];
    this.settle(net);
    announce(net > 0 ? `You win ${formatChips(net)}` : net < 0 ? `You lose ${formatChips(-net)}` : 'You break even');
    await wait(RESULT_DELAY_MS);
    if (this.stopped) return;

    const profile = this.app.profile;
    let againLabel = 'Next round';
    let onAgain = () => this.newRound();
    if (this.seats[0].stack < this.table.ante) {
      if (profile.bankroll >= minBuyIn(this.table)) {
        againLabel = `Rebuy (${formatChips(buyIn(this.table, profile.bankroll))})`;
        onAgain = () => {
          this.seats[0].stack = buyIn(this.table, this.app.profile.bankroll);
          this.newRound();
        };
      } else {
        againLabel = 'Choose another table';
        onAgain = () => this.leave();
      }
    }
    this.view.showResult({ net, handText: this.view.endText(), againLabel, onAgain, onLeave: () => this.leave() });
  }

  /** Book the round once. */
  settle(net) {
    if (this.settled) return;
    this.settled = true;
    recordBlackjackResult(this.app.profile, 'dragongate', net);
    this.app.refreshChrome?.();
    if (!this.stopped) this.view?.setBankroll(this.app.profile.bankroll);
  }

  /** Leaving keeps a loss so far and gives up a gain so far. */
  forfeit() {
    const st = this.state;
    if (!st || this.settled) return;
    // A round with nothing left to decide is booked in full: only its last pause was cut short.
    const lastTurn = st.turnsTaken + 1 >= st.order.length * st.laps;
    if ((st.phase === Phase.SHOWN || st.phase === Phase.SKIP) && (st.pot === 0 || lastTurn)) advance(st);
    if (st.phase === Phase.FINISHED) {
      this.settle(st.result.net[0]);
      return;
    }
    const me = st.players[0];
    const loss = Math.min(0, me.stack - me.startStack);
    if (loss < 0) this.settle(loss);
    else this.settled = true;
  }
}

export class DragonGateView {
  /**
   * @param {{root: HTMLElement, meta: {online?: boolean, tableName: string, ante?: string,
   *   currency?: string, bankroll?: number, animations?: boolean, playerName?: string},
   *   handlers: {onAction: Function, onLeave: Function}}} options
   */
  constructor({ root, meta, handlers }) {
    installCardDefs();
    this.root = root;
    this.meta = meta;
    this.handlers = handlers;
    this.sv = null;
    this.seatNodes = [];
    this.turnKey = '';
    this.gateSig = '';
    this.revealKey = '';
    this.pending = false;
    this.legal = null;
    this.stake = 0;
    this.sentAt = 0;
    this.build();
  }

  fmt(value) {
    return this.meta.currency ? formatMoney(value, this.meta.currency) : formatChips(value);
  }

  fmtShort(value) {
    return this.meta.currency ? formatMoney(value, this.meta.currency, true) : formatChips(value, true);
  }

  build() {
    clear(this.root);
    const n = this.nodes = {};

    n.anteText = el('small', this.meta.ante ? `Ante ${this.meta.ante}` : '');
    n.lap = el('b', 'Lap 1 of 5');
    n.potHud = el('b', this.fmt(0));
    n.stackHud = el('b', this.fmt(0));
    const hud = el('div.he-hud',
      el('button.back-link', { type: 'button', 'aria-label': 'Leave table', title: 'Leave table', onclick: () => this.handlers.onLeave?.() }, '←'),
      el('span.he-hud__pill.he-hud__pill--table', el('b', this.meta.tableName), n.anteText),
      el('div.he-hud__spacer'),
      el('span.he-hud__pill', n.lap),
      el('span.he-hud__pill', el('small', 'Pot'), n.potHud),
      el('span.he-hud__pill', el('small', 'Stack'), n.stackHud),
    );

    n.slots = ['low', 'third', 'high'].map((name) => el(`div.he-slot.dg-slot--${name}`));
    n.tag = el('span.dg-tag', { hidden: true });
    n.slots[1].append(n.tag);
    n.pot = el('b', this.fmt(0));
    n.line = el('div.dg-line', { 'aria-live': 'polite' });
    n.center = el('div.dg-center',
      el('div.dg-gate', ...n.slots),
      el('div.dg-pot', el('small', 'Pot'), n.pot),
      n.line,
    );
    n.layer = el('div.he-seats');
    // lan.js writes its reconnect notices here.
    n.comboLabel = el('div.dg-caption', { role: 'status' });
    n.felt = el('div.he-felt', el('div.he-rail'), n.center, n.layer, n.comboLabel);
    this.cue = createTurnCue({ host: n.felt, online: !!this.meta.online });

    n.wins = el('b');
    n.passBtn = el('button.btn', { type: 'button', onclick: () => this.send({ type: 'pass' }) }, 'Pass');
    n.presetBtns = [['min', 'Min'], ['half', '½ pot'], ['pot', 'Pot']].map(([kind, label]) =>
      el('button.btn.dg-preset', { type: 'button', onclick: () => this.setStake(this.presetValue(kind)) }, label));
    n.slider = el('input.he-slider', { type: 'range', 'aria-label': 'Bet amount', min: '0', max: '0', step: '1', value: '0', oninput: () => this.onSlide(), onkeydown: (event) => this.onSliderKey(event) });
    n.amount = el('b', '0');
    n.postCost = el('small');
    n.stake = el('div.dg-stake', n.amount, n.postCost);
    n.betBtn = el('button.btn.btn--primary.dg-bet', { type: 'button', onclick: () => this.send({ type: 'bet', amount: this.stake }) }, 'Bet');
    n.reason = el('span.dg-reason');
    n.controls = el('div.dg-controls', { hidden: true },
      el('div.he-hand.dg-wins', el('small', 'Wins on '), n.wins),
      n.passBtn, ...n.presetBtns, n.slider, n.stake, n.betBtn, n.reason,
    );
    n.status = el('div.dg-status');
    n.result = el('div.he-result', { hidden: true });
    n.dock = el('div.he-dock.dg-dock', n.controls, n.status, n.result);

    n.table = el('div.he-table.dg-table', hud, n.felt, n.dock);
    n.table.addEventListener('scroll', () => { n.table.scrollTop = 0; n.table.scrollLeft = 0; });

    this.root.append(
      n.table,
      el('div.he-rotate-gate',
        el('div',
          el('div.he-rotate-gate__icon', '↻'),
          el('h2', 'Turn your device'),
          el('p', 'In Between is played around the table. Landscape gives the seats and the gate room to sit.'),
        ),
      ),
    );
    this.teardownFullscreen = enableTableFullscreen(n.table, hud);
  }

  animationsOn() {
    if (this.meta.animations === false) return false;
    return !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  }

  /** Clear everything that belongs to the last round. */
  newHand() {
    const n = this.nodes;
    clearTimeout(this.revealTimer);
    this.sv = null;
    this.turnKey = '';
    this.gateSig = '';
    this.revealKey = '';
    this.pending = false;
    for (const slot of n.slots) slot.querySelector('.card')?.remove();
    n.tag.hidden = true;
    n.line.textContent = '';
    n.status.textContent = '';
    n.controls.hidden = true;
    this.clearResult();
  }

  clearResult() {
    const n = this.nodes;
    n.result.hidden = true;
    n.status.hidden = false;
    clear(n.result);
  }

  caption(text, error = false) {
    const node = this.nodes.comboLabel;
    clearTimeout(this.captionTimer);
    node.textContent = text;
    node.classList.toggle('is-error', error);
    // Only our own line comes down: a reconnect notice written since stays up.
    this.captionTimer = setTimeout(() => {
      if (node.textContent === text) node.textContent = '';
    }, CAPTION_MS);
  }

  flashError(message) {
    this.sentAt = 0;
    this.caption(message, true);
  }

  setBankroll(value) {
    this.meta.bankroll = value;
    if (this.sv) this.renderHud();
  }

  /** Replace the displayed state with a seatView. */
  update(sv) {
    this.sv = sv;
    // A lap holds one turn per seat, and unlike turnsTaken neither number moves
    // when the last turn ends the round.
    const turnKey = `${sv.lap}:${sv.turn}`;
    if (turnKey !== this.turnKey) {
      this.turnKey = turnKey;
      this.stake = 0;
      this.sentAt = 0;
    }
    if (sv.phase !== Phase.FINISHED && !this.nodes.result.hidden) this.clearResult();
    this.holdReveal();
    this.render();
  }

  /** Start the beat before the third card, or drop it if the table has moved on. */
  holdReveal() {
    const { sv } = this;
    const key = sv.phase === Phase.SHOWN && sv.third ? `${this.turnKey}:${sv.third.id}` : '';
    if (key === this.revealKey) return;
    clearTimeout(this.revealTimer);
    this.revealKey = key;
    this.pending = !!key;
    if (!key) return;
    this.revealTimer = setTimeout(() => {
      this.pending = false;
      this.render();
    }, REVEAL_MS);
  }

  render() {
    this.ensureSeats();
    this.renderHud();
    this.renderSeats();
    this.renderGate();
    this.renderLine();
    this.renderDock();
  }

  /** What the turn's player has gained that the table has not yet shown. */
  held() {
    const { outcome } = this.sv;
    if (!this.pending) return 0;
    return outcome.kind === 'in' ? outcome.moved : -outcome.moved;
  }

  potNow() {
    return this.sv.pot + this.held();
  }

  stackNow(index) {
    return this.sv.players[index].stack - (index === this.sv.turn ? this.held() : 0);
  }

  /**
   * A room member resumed into a seat that a bot was dealt is only watching it.
   * A bot that merely stood in for them carries their name with " (bot)".
   */
  isMe(index) {
    if (index !== this.sv.seat) return false;
    const p = this.sv.players[index];
    return p.isHuman !== false || String(p.name).toLowerCase() === `${this.meta.playerName} (bot)`.toLowerCase();
  }

  nameOf(index) {
    return this.isMe(index) ? 'You' : this.sv.players[index].name;
  }

  /** "Mei took the pot", or how the laps ran out. */
  endText() {
    const { sv } = this;
    if (!sv?.result) return '';
    // Only a winning bet empties the pot, and the turn stays with whoever made it.
    return sv.result.reason === 'emptied'
      ? `${this.nameOf(sv.turn)} took the pot`
      : `${sv.laps} laps done, the pot is split`;
  }

  ensureSeats() {
    const { players, seat } = this.sv;
    if (this.seatNodes.length === players.length && this.seatYou === seat) return;
    const n = this.nodes;
    clear(n.layer);
    this.seatYou = seat;
    const count = players.length;
    const slots = SLOTS[count] ?? SLOTS[6];
    this.seatNodes = players.map((p, index) => {
      const slot = slots[(index - Math.max(0, seat) + count) % count];
      const avatar = el('span.he-seat__avatar', { dataset: { tone: String(index % 5) } });
      const name = el('span.he-seat__name');
      const stack = el('span.he-seat__stack');
      const plate = el('div.he-seat__plate', avatar, el('span.he-seat__text', name, stack));
      const betAmount = el('span');
      const bet = el('div.he-bet', { hidden: true }, el('span.he-coin'), betAmount);
      const bubble = el('span.he-bubble', { hidden: true });
      const wrap = el(`div.he-seat.he-seat--${slot}.dg-seat`, plate, bet, bubble);
      n.layer.append(wrap);
      return { wrap, avatar, name, stack, bet, betAmount, bubble };
    });
  }

  renderSeats() {
    const { sv } = this;
    const finished = sv.phase === Phase.FINISHED;
    sv.players.forEach((p, index) => {
      const seat = this.seatNodes[index];
      seat.wrap.hidden = p.empty === true;
      if (p.empty) return;
      seat.avatar.textContent = (p.name || '?').slice(0, 1).toUpperCase();
      seat.name.textContent = p.name;
      seat.stack.textContent = this.fmtShort(this.stackNow(index));
      const onTurn = !finished && sv.turn === index;
      seat.wrap.classList.toggle('is-folded', !!p.sittingOut);
      seat.wrap.classList.toggle('is-turn', onTurn);
      seat.wrap.classList.toggle('is-winner', finished && sv.result.reason === 'emptied' && sv.turn === index);

      let text = '';
      let thinking = false;
      const share = finished && sv.result.reason === 'laps' ? sv.result.shares[index] : 0;
      if (share > 0) text = `+${this.fmtShort(share)}`;
      else if (p.last?.type === 'pass') text = 'Pass';
      else if (p.last?.type === 'skip') text = 'Skipped';
      else if (onTurn && sv.phase === Phase.GATE && !this.isMe(index)) {
        text = 'Thinking…';
        thinking = true;
      }
      seat.bubble.textContent = text;
      seat.bubble.hidden = !text;
      seat.bubble.classList.toggle('is-thinking', thinking);

      const betting = sv.turn === index && p.last?.type === 'bet' && (finished || sv.phase === Phase.SHOWN);
      seat.betAmount.textContent = betting ? this.fmtShort(p.last.amount) : '';
      seat.bet.hidden = !betting;
    });
  }

  renderGate() {
    const { sv } = this;
    const n = this.nodes;
    const animate = this.animationsOn();
    const place = (slot, card, delay) => {
      const node = cardElement(card, BOLD);
      if (delay !== null) {
        node.classList.add('he-deal');
        node.style.setProperty('--he-delay', `${delay}ms`);
      }
      slot.append(node);
    };

    const sig = `${this.turnKey}:${sv.gate.map((c) => c.id).join(',')}`;
    if (sig !== this.gateSig) {
      this.gateSig = sig;
      for (const slot of n.slots) slot.querySelector('.card')?.remove();
      // Low on the left first, high 150 ms behind it.
      [n.slots[0], n.slots[2]].forEach((slot, i) => {
        if (sv.gate[i]) place(slot, sv.gate[i], animate ? i * 150 : null);
      });
    }

    const third = this.pending ? null : sv.third;
    const shown = n.slots[1].querySelector('.card');
    if (shown && Number(shown.dataset.cardId) !== third?.id) shown.remove();
    if (third && !n.slots[1].querySelector('.card')) {
      // Only the card that was being waited for lands; a table joined late just has it.
      place(n.slots[1], third, animate && this.revealKey ? 0 : null);
    }

    const { outcome } = sv;
    const tagged = third && outcome?.moved !== undefined;
    n.tag.hidden = !tagged;
    if (!tagged) return;
    const moved = this.fmt(outcome.moved);
    n.tag.textContent = outcome.kind === 'in' ? `In! +${moved}`
      : outcome.kind === 'post' ? `Hit the post 撞柱 −${moved}` : `Missed −${moved}`;
    n.tag.dataset.kind = outcome.kind;
  }

  renderLine() {
    const { sv } = this;
    const n = this.nodes;
    n.pot.textContent = this.fmt(this.potNow());
    let text = '';
    const me = this.isMe(sv.turn);
    const name = this.nameOf(sv.turn);
    if (sv.phase === Phase.FINISHED) text = this.endText();
    else if (sv.phase === Phase.SKIP) {
      const why = sv.outcome.kind === 'pair' ? 'Pair, no bet.' : 'No gap, nothing fits.';
      text = `${why} ${name} ${me ? 'are' : 'is'} skipped`;
    } else if (sv.phase === Phase.SHOWN) text = `${name} ${me ? 'bet' : 'bets'} ${this.fmt(sv.outcome.bet)}`;
    else text = me ? 'Your gate' : `${name}’s gate`;
    // Rewriting the same words would have a screen reader say them again.
    if (n.line.textContent !== text) n.line.textContent = text;
  }

  renderHud() {
    const { sv } = this;
    const n = this.nodes;
    const me = sv.players[sv.seat];
    n.anteText.textContent = `Ante ${this.fmtShort(sv.ante)}`;
    n.lap.textContent = `Lap ${sv.lap} of ${sv.laps}`;
    n.potHud.textContent = this.fmt(this.potNow());
    // An empty seat has no stack yet; what the player brought is still theirs.
    n.stackHud.textContent = this.fmt(!me || me.empty ? this.meta.bankroll ?? 0 : this.stackNow(sv.seat));
  }

  statusText() {
    const { sv } = this;
    const me = sv.players[sv.seat];
    // Nobody in the seat yet, or a bot was dealt it before you resumed.
    if (!me || me.empty || !this.isMe(sv.seat)) return 'You join from the next round';
    if (sv.phase === Phase.FINISHED) return '';
    if (me.sittingOut) return 'Not enough for the ante: you sit this round out';
    if (sv.phase === Phase.SKIP) return 'No bet on this gate, no coins move';
    const wins = `Wins on ${winningRanks(sv.gate)}`;
    return sv.phase === Phase.GATE ? `Waiting for ${this.nameOf(sv.turn)} · ${wins}` : wins;
  }

  renderDock() {
    const { sv } = this;
    const n = this.nodes;
    const myGate = sv.phase === Phase.GATE && this.isMe(sv.turn) && !!sv.legal;
    this.legal = myGate ? sv.legal : null;
    this.cue.set(myGate, 'Your gate');
    // The result bar owns the dock until the next round.
    if (!n.result.hidden) return;
    n.controls.hidden = !myGate;
    n.status.hidden = myGate;
    if (!myGate) {
      n.status.textContent = this.statusText();
      return;
    }

    const { legal } = sv;
    n.wins.textContent = winningRanks(sv.gate);
    for (const node of [...n.presetBtns, n.slider, n.stake, n.betBtn]) node.hidden = !legal.canBet;
    n.reason.hidden = legal.canBet;
    if (!legal.canBet) {
      const min = Math.min(sv.ante, sv.pot);
      n.reason.textContent = sv.players[sv.seat].stack === 0
        ? 'No coins left to bet'
        : `Too few coins: a post costs double, so betting ${this.fmt(min)} needs ${this.fmt(min * 2)}`;
      return;
    }
    n.slider.min = String(legal.minBet);
    n.slider.max = String(legal.maxBet);
    n.slider.disabled = legal.minBet >= legal.maxBet;
    this.setStake(this.stake || legal.minBet);
  }

  presetValue(kind) {
    const { legal, sv } = this;
    if (!legal) return 0;
    if (kind === 'min') return legal.minBet;
    return kind === 'half' ? Math.floor(sv.pot / 2) : sv.pot;
  }

  setStake(value) {
    const { legal } = this;
    if (!legal?.canBet) return;
    this.stake = Math.round(Math.min(legal.maxBet, Math.max(legal.minBet, value)));
    const n = this.nodes;
    n.slider.value = String(this.stake);
    n.amount.textContent = this.fmt(this.stake);
    n.postCost.textContent = `Post costs ${this.fmt(this.stake * 2)}`;
  }

  /** The slider moves in tenths of an ante. */
  slideUnit() {
    return Math.max(1, Math.round(this.sv.ante / 10));
  }

  /** The browser's own arrow step is 1, which onSlide() would round straight back. */
  onSliderKey(event) {
    const way = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
    if (!way || !this.legal) return;
    event.preventDefault();
    this.setStake(this.stake + way * this.slideUnit());
  }

  /** Drag in tenths of an ante, but never stop short of the maximum. */
  onSlide() {
    const { legal } = this;
    if (!legal) return;
    const unit = this.slideUnit();
    let value = Number(this.nodes.slider.value);
    value = legal.minBet + Math.round((value - legal.minBet) / unit) * unit;
    if (legal.maxBet - value <= unit / 2) value = legal.maxBet;
    this.setStake(value);
  }

  send(action) {
    if (!this.legal || Date.now() - this.sentAt < RESEND_MS) return;
    this.sentAt = Date.now();
    this.handlers.onAction?.(action);
  }

  /** A slim bar in the dock where the controls were, so the felt stays uncovered. */
  showResult({ net, handText, againLabel, onAgain, onLeave }) {
    const n = this.nodes;
    const tone = net > 0 ? 'is-win' : net < 0 ? 'is-loss' : 'is-even';
    const sign = net > 0 ? '+' : net < 0 ? '−' : '';
    const nextBtn = el('button.btn.btn--primary', { type: 'button', onclick: () => onAgain?.() }, againLabel);
    const leaveBtn = el('button.btn', { type: 'button', onclick: () => onLeave?.() }, 'Leave');
    clear(n.result);
    n.result.append(
      el('span', { class: `he-result__net ${tone}` }, `${sign}${this.fmt(Math.abs(net))}`),
      el('span.he-result__hand', handText),
      el('div.he-result__btns', nextBtn, leaveBtn),
    );
    n.controls.hidden = true;
    n.status.hidden = true;
    n.result.hidden = false;
    nextBtn.focus({ preventScroll: true });
  }

  destroy() {
    this.cue.destroy();
    clearTimeout(this.revealTimer);
    clearTimeout(this.captionTimer);
    this.teardownFullscreen?.();
    clear(this.root);
  }
}
