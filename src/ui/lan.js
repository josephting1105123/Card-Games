/**
 * Multiplayer screens: choose, create, join, room lobby, and the table.
 *
 * Two modes share every screen. 'online' talks to the public host (or, on an
 * http page, to the server that served the page) and hands out invite links.
 * 'lan' is the original local-network play: it needs the page itself to be
 * served over http by the bundled host (node server/server.js), because an
 * HTTPS page is not allowed to open a plain ws:// socket to a private address.
 * The lan screens say so rather than failing mysteriously.
 */

import { DEFAULT_ROOM_CURRENCY, formatMoney } from '../core/currency.js';
import { classify } from '../games/big2/rules.js';
import { LanClient } from '../net/client.js';
import { healthUrlFor, onlineSocketUrl } from '../net/config.js';
import { SEATS_BY_GAME, S2C, betLimits, defaultSettings } from '../net/protocol.js';
import { normaliseCode, parseCode, socketUrlFor } from '../net/roomcode.js';
import { Big2View } from './big2.js';
import { BjOnlineView } from './bjonline.js';
import { DragonGateView } from './dragongate.js';
import { HoldemView } from './holdem.js';
import { NiuView, niuResultText } from './niu.js';
import { createRoomPage } from './roompage.js';
import { createSettingsPanel, holdemBlinds } from './roomsettings.js';
import { TableView } from './tableview.js';
import { wordmark } from './screens.js';
import { announce, button, clear, el, field, wait } from './dom.js';

const NAME_KEY = 'card-games.lan-name';
// sessionStorage, not localStorage: the token is one seat in one room for this
// tab, and a second tab on the same device must not inherit it.
const RESUME_KEY = 'card-games.lan-resume';

const BACKOFF_MS = [500, 1_000, 2_000, 4_000];
const RECONNECT_BUDGET_MS = 45_000;
// A reload or a killed tab is usually a quick trip; if the host is gone there
// is no reason to keep the player on a spinner for most of a minute.
const COLD_START_BUDGET_MS = 10_000;
const CONNECT_TIMEOUT_MS = 5_000;
// The public host sleeps when idle and takes about a minute to wake.
const ONLINE_RECONNECT_TIMEOUT_MS = 20_000;
const ONLINE_FIRST_CONNECT_MS = 75_000;
const WAKE_NOTICE_AFTER_MS = 1_500;
const WAKE_NOTICE = 'Waking the game server — the first game after a quiet spell can take up to a minute.';
const FIRST_CONNECT_RETRY_MS = 2_000;
// Render sleeps a free service after about 15 minutes without traffic.
const KEEP_ALIVE_MS = 4 * 60_000;
const RESUME_REPLY_MS = 6_000;
// Close code the host uses when a second socket resumes the same seat.
const REPLACED_CLOSE_CODE = 4000;
// How long a refusal stays in the room page's bar.
const NOTICE_MS = 5_000;

function storedName() {
  try {
    return globalThis.localStorage?.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

function rememberName(name) {
  try {
    globalThis.localStorage?.setItem(NAME_KEY, name);
  } catch { /* private window: not worth mentioning */ }
}

function readResume() {
  try {
    const raw = globalThis.sessionStorage?.getItem(RESUME_KEY);
    if (!raw) return null;
    const record = JSON.parse(raw);
    const ok = record && typeof record.code === 'string' && typeof record.token === 'string' && typeof record.url === 'string';
    return ok ? record : null;
  } catch {
    return null;
  }
}

function saveResume(record) {
  try {
    globalThis.sessionStorage?.setItem(RESUME_KEY, JSON.stringify(record));
  } catch { /* storage blocked: the room works, it just cannot be rejoined */ }
}

function clearResume() {
  try {
    globalThis.sessionStorage?.removeItem(RESUME_KEY);
  } catch { /* nothing stored */ }
}

/** True when this page can open a ws:// socket to a private address. */
function lanReachable() {
  return location.protocol !== 'https:';
}

/** Player names reach the result card through innerHTML, so they are escaped first. */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

/** One result row with every field forced to its expected type, whatever the wire sent. */
function cleanRow(row) {
  return {
    seat: row.seat,
    name: String(row.name ?? ''),
    isBot: Boolean(row.isBot),
    cardsLeft: Number(row.cardsLeft),
    delta: Number(row.delta),
    chips: Number(row.chips),
    capped: Boolean(row.capped),
    won: Boolean(row.won),
  };
}

function cleanBjRow(row) {
  return {
    seat: row.seat,
    name: String(row.name ?? ''),
    isBot: Boolean(row.isBot),
    isBanker: Boolean(row.isBanker),
    delta: Number(row.delta),
    chips: Number(row.chips),
    capped: Boolean(row.capped),
    won: Boolean(row.won),
    result: row.result == null ? null : String(row.result),
  };
}

/** Any game the host knows by id; an unknown one plays as Dou Di Zhu. */
function knownGame(id) {
  return Object.hasOwn(SEATS_BY_GAME, id) ? id : 'doudizhu';
}

export function renderLan(app, root, params = {}) {
  const session = app.lanSession ?? (app.lanSession = { client: null, room: null, view: null });
  new LanScreens(app, root, session, params).start();
}

export class LanScreens {
  constructor(app, root, session, params) {
    this.app = app;
    this.root = root;
    this.session = session;
    // Only a hint until a room exists; room.settings.game decides after that.
    this.gameId = knownGame(params.gameId);
    this.mode = params.mode ?? (location.protocol === 'http:' ? 'lan' : 'online');
    this.online = this.mode === 'online';
    this.joinCode = params.joinCode ?? null;
    this.areaName = this.online ? 'online play' : 'local multiplayer';
    this.name = storedName();
    this.client = null;
    this.url = null;
    this.room = null;
    this.you = null;
    this.table = null;
    this.tableGame = null;
    this.view = null;
    this.dealKey = null;
    // Set on every new socket so the first VIEW after (re)connecting redraws the
    // standing play, which the trick display cannot recover from the VIEW alone.
    this.needSync = false;
    this.resultOverlay = null;
    // The hand whose result sheet is up, and the one closed with "Back to
    // room": frames for either must not redraw the felt. The second survives a
    // reload through the resume record.
    this.sheetHand = null;
    this.dismissedHand = null;
    // Stands in for RESULT.hand against a server that does not send it.
    this.viewHand = null;
    this.roomPage = null;
    this.createPanel = null;
    this.noticeTimer = null;
    this.onResize = null;
    this.keepAlive = null;
    this.left = false;
    this.unmounted = false;
    // Bumped to abandon a reconnect loop, so a late result from an old attempt
    // can tell it is no longer the current one.
    this.runId = 0;
    // Bumped by every form screen and every submit, so a connect loop left over
    // from Back or a double tap can tell it is no longer the live attempt.
    this.formRun = 0;
    // Set by a submit while it is in flight; puts its button back on a failure.
    this.reenable = null;
    this.reconnecting = false;
    this.cold = false;
    this.wake = null;
    this.onWake = () => {
      if (this.unmounted || globalThis.document?.visibilityState === 'hidden') return;
      if (this.client?.connected || !readResume()) return;
      if (this.reconnecting) this.wake?.();
      else this.reconnect();
    };
  }

  /** The table's game: the room's once there is one, else the screen it was opened from. */
  get game() {
    return knownGame(this.room?.settings?.game ?? this.gameId);
  }

  reachable() {
    return this.online || lanReachable();
  }

  socketUrl(parsed) {
    return this.online ? onlineSocketUrl(location) : socketUrlFor(parsed, location);
  }

  start() {
    // main.js calls app.controller.unmount() on every route change.
    this.app.controller = { unmount: () => this.unmount() };
    globalThis.document?.addEventListener('visibilitychange', this.onWake);
    globalThis.addEventListener('online', this.onWake);
    const record = readResume();
    // An invite link for a different room beats a stale seat from an earlier one.
    if (record && this.joinCode && record.code !== normaliseCode(this.joinCode)) clearResume();
    // A reload or a killed tab leaves the record behind; use it.
    if (readResume() && this.reachable()) this.reconnect({ cold: true });
    else if (this.joinCode) this.renderJoin({ code: normaliseCode(this.joinCode), fromInvite: true });
    else this.renderChoice();
  }

  /** Amounts in the room's currency; falls back to the default before a join. */
  money(value, compact = false) {
    return formatMoney(Number(value), this.room?.settings?.currency ?? DEFAULT_ROOM_CURRENCY, compact);
  }

  shell(...children) {
    // Every full screen replaces both the table and the room page.
    this.dropRoomPage();
    this.dropTable();
    this.createPanel?.destroy();
    this.createPanel = null;
    clear(this.root);
    this.root.append(
      el('header.topbar',
        wordmark(),
      ),
      el('main.page', ...children),
    );
  }

  backLink(label, onclick) {
    return el('button.back-link', { type: 'button', onclick }, `← ${label}`);
  }

  /** Label for the back link that returns to this mode's choice screen. */
  get modeName() {
    return this.online ? 'Play online' : 'Local network';
  }

  notReachable() {
    return el('div.notice.notice--warn',
      el('b', 'This page cannot reach a host on your network. '),
      'It was served over HTTPS, and browsers refuse a plain connection from an HTTPS page to a private address. ',
      'Run ', el('code', 'node server/server.js'), ' on one machine and open the address it prints — everything on the network loads from there, and local multiplayer works.',
    );
  }

  renderChoice() {
    this.formRun += 1;
    this.reenable = null;
    this.stopKeepAlive();
    this.shell(
      this.backLink('All games', () => this.app.go('menu')),
      el('div.page__head',
        el('h1.page__title', this.online ? 'Play online' : 'Play on this network'),
        el('p.page__sub', this.online
          ? 'Make a room, send the link, and friends join from anywhere.'
          : 'One device hosts the table and everyone else joins with a five-character code. No accounts, no internet — the cards never leave your network.'),
      ),
      this.reachable() ? null : this.notReachable(),
      el('div.tiles',
        el('button.tile', { type: 'button', onclick: () => this.renderCreate() },
          el('h2.tile__name', 'Create a room'),
          el('p.tile__tag', 'You are the host'),
          el('p.tile__desc', this.online
            ? 'Pick the game and the starting coins, then share the invite link.'
            : 'Pick the game and the starting coins, then read out the code.'),
        ),
        el('button.tile', { type: 'button', onclick: () => this.renderJoin() },
          el('h2.tile__name', 'Join a room'),
          el('p.tile__tag', 'You have a code'),
          el('p.tile__desc', this.online
            ? 'Type the five characters the host sent, or open the invite link.'
            : 'Type the five characters the host read out. Add @address if you opened this page from somewhere else.'),
        ),
      ),
      this.online ? null : el('div.rule'),
      this.online ? null : el('div.card-panel',
        el('h2.panel__title', 'Hosting, in three steps'),
        el('ol.panel__list',
          el('li', 'On the host machine: ', el('code', 'node server/server.js')),
          el('li', 'Everyone opens the http://… address it prints, on the same Wi-Fi'),
          el('li', 'Host creates a room, reads out the code, the rest join'),
        ),
      ),
    );
  }

  renderJoin({ code = '', fromInvite = false } = {}) {
    this.formRun += 1;
    this.reenable = null;
    const codeInput = el('input.input.input--code', {
      id: 'join-code', placeholder: 'ABCDE', maxlength: 32, autocapitalize: 'characters', spellcheck: 'false', value: code,
    });
    const nameInput = el('input.input', { id: 'join-name', value: this.name, maxlength: 18, placeholder: 'Your name' });
    const status = el('p.footnote', '');
    const submit = el('button.btn.btn--primary.btn--big', { type: 'button', onclick: () => go() }, 'Join');
    const go = async () => {
      if (submit.disabled) return;
      const parsed = parseCode(codeInput.value);
      if (!parsed.valid) {
        status.textContent = 'That does not look like a room code. Five characters, e.g. KRM7Q.';
        return;
      }
      const attempt = ++this.formRun;
      submit.disabled = true;
      this.reenable = () => { submit.disabled = false; };
      this.name = nameInput.value.trim() || 'Player';
      rememberName(this.name);
      status.textContent = 'Connecting…';
      this.dropTable();
      this.room = null;
      this.dismissedHand = null;
      try {
        const client = await this.connectFresh(this.socketUrl(parsed), status, attempt);
        if (!client) return;
        if (attempt !== this.formRun) {
          this.abandonAttempt(client);
          return;
        }
        status.textContent = 'Joining the room…';
        client.joinRoom(parsed.code, this.name);
      } catch (error) {
        if (attempt !== this.formRun) return;
        status.textContent = String(error?.message ?? error);
        submit.disabled = false;
      }
    };

    this.shell(
      this.backLink(this.modeName, () => this.renderChoice()),
      el('div.page__head', el('h1.page__title', 'Join a room')),
      this.reachable() ? null : this.notReachable(),
      el('div.card-panel',
        el('div.form-grid',
          field('Room code', codeInput, this.online ? 'The five characters the host sent' : 'The five characters the host read out'),
          field('Your name', nameInput, 'Shown at the table'),
        ),
        el('div.btn-row.btn-row--spaced',
          submit,
        ),
        status,
      ),
    );
    codeInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') go();
    });
    if (fromInvite && code) {
      // A remembered name means nothing is left to ask.
      if (this.name) go();
      else nameInput.focus();
    } else codeInput.focus();
  }

  renderCreate() {
    this.formRun += 1;
    this.reenable = null;
    const nameInput = el('input.input', { value: this.name, maxlength: 18, placeholder: 'Your name' });
    const status = el('p.footnote', '');
    // The panel swaps games by itself, so the typed name is never rebuilt.
    const panel = createSettingsPanel({
      mode: 'create',
      settings: { ...defaultSettings(this.gameId), game: this.gameId, currency: DEFAULT_ROOM_CURRENCY },
      money: (value, compact = false) => formatMoney(Number(value), DEFAULT_ROOM_CURRENCY, compact),
      onChange: () => {},
      onGame: (id) => { this.gameId = knownGame(id); },
    });

    const submit = el('button.btn.btn--primary.btn--big', { type: 'button', onclick: () => go() }, 'Open the room');
    const go = async () => {
      if (submit.disabled) return;
      const attempt = ++this.formRun;
      submit.disabled = true;
      this.reenable = () => { submit.disabled = false; };
      this.name = nameInput.value.trim() || 'Host';
      rememberName(this.name);
      status.textContent = 'Starting the room…';
      this.dropTable();
      this.room = null;
      this.dismissedHand = null;
      try {
        const client = await this.connectFresh(this.socketUrl({ host: null }), status, attempt);
        if (!client) return;
        if (attempt !== this.formRun) {
          this.abandonAttempt(client);
          return;
        }
        status.textContent = 'Opening the room…';
        const settings = { currency: DEFAULT_ROOM_CURRENCY, ...panel.value() };
        this.gameId = knownGame(settings.game);
        client.createRoom(this.name, settings);
      } catch (error) {
        if (attempt !== this.formRun) return;
        status.textContent = String(error?.message ?? error);
        submit.disabled = false;
      }
    };

    this.shell(
      this.backLink(this.modeName, () => this.renderChoice()),
      el('div.page__head',
        el('h1.page__title', 'Create a room'),
        el('p.page__sub', 'Pick the game, the table and how many coins everyone starts with, then send the invite link. You can change them between hands.'),
      ),
      this.reachable() ? null : this.notReachable(),
      el('div.card-panel',
        el('div.form-grid',
          field('Your name', nameInput),
        ),
        el('div.btn-row--spaced', panel.node),
        el('div.btn-row.btn-row--spaced',
          submit,
        ),
        status,
      ),
    );
    this.createPanel = panel;
  }

  async connect(url, timeoutMs) {
    if (!this.reachable()) throw new Error('This page was served over HTTPS and cannot reach a host on your network.');
    // close() clears the old client's handlers, so its late 'close' cannot
    // start a reconnect behind the new socket's back.
    this.client?.close();
    const client = new LanClient();
    this.client = client;
    this.url = url;
    this.needSync = true;
    this.session.client = client;
    client.on(S2C.ERROR, (message) => {
      if (message.code === 'resume_failed') this.onResumeFailed();
      else this.toast(String(message.message ?? ''));
    });
    client.on(S2C.ROOM, (message) => this.onRoom(message));
    client.on(S2C.VIEW, (message) => this.onView(message));
    client.on(S2C.EVENT, (message) => this.onEvent(message));
    client.on(S2C.RESULT, (message) => this.onResult(message));
    client.on('close', (info) => this.onDisconnect(client, info));
    await client.connect(url, timeoutMs);
    return client;
  }

  /**
   * First connection from the create/join form. The public host may be asleep:
   * wait for it (retrying quick refusals while it boots) and say why it is slow.
   * Resolves null when the screen was left in the meantime.
   */
  async connectFresh(url, status, attempt) {
    // connect() closes this.client, so a superseded loop must not reach it:
    // that socket may already be the one sitting in a room.
    const stale = () => this.unmounted || attempt !== this.formRun;
    if (!this.online) {
      if (stale()) return null;
      const client = await this.connect(url);
      if (stale()) {
        this.abandonAttempt(client);
        return null;
      }
      return client;
    }
    const notice = setTimeout(() => { if (!stale()) status.textContent = WAKE_NOTICE; }, WAKE_NOTICE_AFTER_MS);
    const deadline = Date.now() + ONLINE_FIRST_CONNECT_MS;
    try {
      for (;;) {
        if (stale()) return null;
        try {
          const client = await this.connect(url, Math.max(1_000, deadline - Date.now()));
          if (stale()) {
            this.abandonAttempt(client);
            return null;
          }
          return client;
        } catch (error) {
          if (stale()) return null;
          if (Date.now() + FIRST_CONNECT_RETRY_MS >= deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, FIRST_CONNECT_RETRY_MS));
        }
      }
    } finally {
      clearTimeout(notice);
    }
  }

  /** Close the socket a superseded form attempt opened, unless it has since joined a room. */
  abandonAttempt(client) {
    if (this.unmounted || (client === this.client && !this.room)) client.close();
  }

  startKeepAlive() {
    if (!this.online || this.keepAlive || !this.url) return;
    let target;
    try {
      target = healthUrlFor(this.url);
    } catch {
      return;
    }
    // no-cors: the answer is never read, the request only has to reach the host.
    this.keepAlive = setInterval(() => {
      fetch(target, { mode: 'no-cors', cache: 'no-store' }).catch(() => {});
    }, KEEP_ALIVE_MS);
  }

  stopKeepAlive() {
    clearInterval(this.keepAlive);
    this.keepAlive = null;
  }

  /**
   * The small caption in the table's controls row, or the room page's bar;
   * false when neither is showing.
   */
  setCaption(text) {
    const node = this.table?.nodes?.comboLabel;
    if (!node) {
      if (this.table || !this.roomPage) return false;
      this.setNotice(text);
    } else node.textContent = text;
    if (text) announce(text);
    return true;
  }

  /** The room page's bar; `ms` takes the line down again on its own. */
  setNotice(text, ms = 0) {
    clearTimeout(this.noticeTimer);
    this.roomPage?.setNotice(text);
    if (text && ms) this.noticeTimer = setTimeout(() => this.roomPage?.setNotice(''), ms);
  }

  toast(text) {
    text = String(text ?? '');
    // The table screen has no .footnote, so a refused play was silent.
    if (this.table) {
      if (['big2', 'blackjack', 'texas', 'niu', 'dragongate'].includes(this.tableGame)) {
        this.table.flashError(text);
        announce(text);
      } else this.setCaption(text);
      return;
    }
    if (this.roomPage) {
      this.setNotice(text, NOTICE_MS);
      return;
    }
    const node = this.root.querySelector('.footnote');
    if (node) node.textContent = text;
    // A refusal before any room exists (bad code, full room) frees the form.
    this.reenable?.();
  }

  /**
   * An invite link opens on the default game; the room says what is really
   * being played. Keep the address bar and app params honest without
   * re-rendering or adding a history entry.
   */
  syncRoute() {
    const game = this.game;
    const params = this.app.params ?? {};
    if (params.gameId === game && !params.joinCode) return;
    const { joinCode, ...rest } = params;
    this.gameId = game;
    this.app.params = { ...rest, gameId: game, mode: this.mode };
    history.replaceState({ route: 'lan', params: this.app.params }, '', `#/lan/${game}/${this.mode}`);
  }

  onRoom(message) {
    // A table prints the stake it was built with, and one can outlive a coin
    // change under an open result sheet.
    if (this.table && message.room.settings?.pot !== this.room?.settings?.pot) this.tableStale = true;
    this.room = message.room;
    this.you = message.you;
    this.session.room = message.room;
    this.reenable = null;
    this.syncRoute();
    if (message.token) saveResume({ code: message.room.code, token: message.token, url: this.url, dismissedHand: this.dismissedHand });
    this.startKeepAlive();
    this.endReconnect();
    const playing = this.room.phase === 'playing';
    // A result sheet stays until its reader closes it or the next hand is
    // dealt, whatever happens to the room underneath.
    if (this.sheetHand !== null && !playing) this.updateTableMeta();
    // Someone can join between hands, so 'finished' may arrive before this
    // device has ever been dealt a view.
    else if (this.room.phase === 'lobby' || !this.seated() || (!playing && !this.view)) this.showRoomPage();
    else if (!this.table) this.renderTable();
    else this.updateTableMeta();
  }

  seated() {
    return !!this.room?.seats.some((s) => s.id === this.you);
  }

  /** Put the room page up (or patch it in place), dropping any table. */
  showRoomPage() {
    this.dropTable();
    if (!this.roomPage) {
      const page = createRoomPage({
        online: this.online,
        inviteUrl: this.inviteUrl(this.room.code),
        hostInfo: this.client?.hostInfo,
        money: (value, compact) => this.money(value, compact),
        handlers: this.roomHandlers(),
      });
      this.shell(page.node);
      this.roomPage = page;
    }
    this.roomPage.update({ room: this.room, you: this.you, hostInfo: this.client?.hostInfo });
  }

  roomHandlers() {
    // Mid-reconnect the new socket has not resumed yet, so nothing is sent.
    const act = (send) => (...args) => {
      if (this.guardReconnecting()) return;
      // Saying why also releases the Deal button the page holds after a click.
      if (!this.client?.connected) {
        this.setNotice('Not connected to the room.', NOTICE_MS);
        return;
      }
      this.setNotice('');
      send(...args);
    };
    return {
      onLeave: () => this.leave(),
      onShare: (url, shareButton, urlInput) => this.shareInvite(url, shareButton, urlInput),
      onDeal: act(() => this.client.start()),
      onSit: act((seat) => this.client.sit(seat)),
      onStand: act((id) => this.client.stand(id)),
      onBet: act((amount) => this.client.bjBet(amount)),
      onSettings: act((patch) => this.client.updateSettings(patch)),
      onGame: act((id) => this.client.setGame(id)),
    };
  }

  dropRoomPage() {
    clearTimeout(this.noticeTimer);
    this.roomPage?.destroy();
    this.roomPage = null;
  }

  clearResult() {
    this.resultOverlay?.remove();
    this.resultOverlay = null;
    this.sheetHand = null;
    for (const node of this.root.querySelectorAll(':scope > .overlay, :scope > .b2-overlay')) node.remove();
  }

  /** Close the result of `hand` for good and go back to the room page. Nothing is sent. */
  backToRoom(hand) {
    this.dismissedHand = hand;
    const record = readResume();
    if (record) saveResume({ ...record, dismissedHand: hand });
    this.showRoomPage();
    this.guardReconnecting();
  }

  onView(message) {
    const hand = message.hand ?? null;
    this.viewHand = hand;
    // A closed result stays closed, and a redraw under an open one would wipe
    // Hold'em's showdown.
    if (hand !== null && (hand === this.dismissedHand || hand === this.sheetHand)) return;
    if (this.room?.phase === 'playing' && !this.seated()) return;
    // The last hand's table may still be up after the host switched games or stakes.
    if (this.table && (this.tableGame !== this.game || this.tableStale)) this.dropTable();
    const isBig2 = this.game === 'big2';
    const isBj = this.game === 'blackjack';
    // These three are cleared by newHand() and then only ever told the view.
    const isDealtClean = ['texas', 'niu', 'dragongate'].includes(this.game);
    // view.deal restarts at 0 every hand; the room's hand counter is what tells
    // one hand from the next. Only Dou Di Zhu's view has a deal counter, so the
    // other games key on the hand alone.
    const key = isBig2 || isBj || isDealtClean ? `${message.hand ?? ''}` : `${message.hand ?? ''}:${message.view.deal}`;
    const firstOfDeal = key !== this.dealKey;
    this.dealKey = key;
    const resync = this.needSync;
    this.needSync = false;
    if (firstOfDeal) this.clearResult();
    this.view = message.view;
    if (!this.table) this.renderTable();
    if (isDealtClean) {
      // A new hand wipes the last cards and result bar; the chips the room holds
      // for this seat are its stack going in.
      if (firstOfDeal) {
        this.table.newHand();
        const mine = this.room?.seats.find((s) => s.id === this.you);
        if (mine) this.table.setBankroll(mine.chips);
      }
      this.table.update(message.view);
      return;
    }
    if (isBig2) {
      this.onBig2View(message.view, firstOfDeal, resync);
      return;
    }
    if (isBj) {
      this.table.update(message.view);
      return;
    }
    this.table.update(message.view);
    // The host drives the hand, so the flourish runs alongside rather than
    // holding anything up. Only at the bidding stage: rejoining mid-play should
    // not replay a deal over a hand that is half played.
    if (firstOfDeal && message.view.phase === 'bidding') this.table.dealIn();
  }

  onBig2View(view, firstOfDeal, resync) {
    const table = this.table;
    // The play/pass EVENTs that led here were applied as they arrived. A new
    // hand or a fresh socket starts the felt clean instead.
    if (firstOfDeal || resync) table.resetTrick();
    table.update(view);
    // A (re)connect mid-hand missed the events, so show the play now standing.
    if (resync && view.trick) table.recordPlay(view.trick.seat, view.trick.combo, true);
    if (firstOfDeal && view.you?.hand?.length && !view.trick && !view.history?.length) table.dealIn();
  }

  onEvent(message) {
    const note = (seat, text) => {
      if (this.table?.say) this.table.say(seat, text);
      else if (this.table?.caption) this.table.caption(text);
      else announce(text);
    };
    if (message.kind === 'say') this.table?.say?.(message.seat, message.text);
    if (message.kind === 'left') note(message.seat, `${String(message.name ?? '')} left`);
    if (message.kind === 'back') note(message.seat, `${String(message.name ?? '')} is back`);
    // Without a view the table cannot place a seat on the felt yet; the first
    // VIEW redraws the standing play itself.
    if (this.tableGame !== 'big2' || !this.table || !this.view) return;
    if (message.kind === 'play') {
      const combo = classify(message.cards ?? []);
      if (combo) this.table.recordPlay(message.seat, combo, !!message.leading);
    } else if (message.kind === 'pass') {
      this.table.recordPass(message.seat, !!message.resolved);
    }
  }

  onResult(message) {
    const hand = message.hand ?? this.viewHand ?? 0;
    // No table: this viewer is already on the room page.
    if (hand === this.dismissedHand || !this.table) return;
    // The room may have switched games since; the sheet belongs to the open table.
    const game = message.game ?? this.tableGame;
    if (game === 'big2') this.onBig2Result(message, hand);
    else if (game === 'blackjack') this.onBjResult(message, hand);
    else if (game === 'texas') this.onHoldemResult(message, hand);
    else if (game === 'niu') this.onNiuResult(message, hand);
    else if (game === 'dragongate') this.onGateResult(message, hand);
    else this.onDdzResult(message, hand);
  }

  /**
   * The viewer's result row, or null when they had nothing in the hand. A seat
   * a bot was dealt is only watched; a row a bot finished is theirs only when
   * it was standing in for them.
   */
  ownRow(message) {
    const row = message.rows?.find((r) => r.seat === this.view?.seat);
    const name = this.room?.seats.find((s) => s.id === this.you)?.name;
    const stoodIn = String(row?.name).toLowerCase() === `${name} (bot)`.toLowerCase();
    return row && (!row.isBot || stoodIn) ? row : null;
  }

  onNiuResult(message, hand) {
    if (this.tableGame !== 'niu') return;
    const mine = this.ownRow(message);
    if (!mine) {
      this.backToRoom(hand);
      return;
    }
    // The finished view always lands first.
    if (this.view.phase !== 'settled') return;
    let handText = mine.result === 'out' ? 'Sat this hand out' : niuResultText(this.view);
    // The boxes show what the cards are worth; a short purse moves less.
    if (mine.capped) handText = `${handText} · capped at the coins held`;
    this.showDockResult(mine, hand, handText);
  }

  onGateResult(message, hand) {
    if (this.tableGame !== 'dragongate') return;
    const mine = this.ownRow(message);
    if (!mine) {
      this.backToRoom(hand);
      return;
    }
    const view = this.view;
    if (view.phase !== 'finished') return;
    this.showDockResult(mine, hand, view.players[view.seat].sittingOut ? 'Sat this round out' : this.table.endText());
  }

  /** Niu Niu and In Between report in a bar in their own dock. */
  showDockResult(row, hand, handText) {
    const net = Number(row.delta);
    this.table.setBankroll(Number(row.chips));
    announce(net > 0 ? `You win ${this.money(net)}` : net < 0 ? `You lose ${this.money(-net)}` : 'You break even');
    this.sheetHand = hand;
    this.table.showResult({
      net,
      handText,
      againLabel: 'Back to room',
      onAgain: () => this.backToRoom(hand),
      onLeave: () => this.leave(),
    });
  }

  onHoldemResult(message, hand) {
    if (this.tableGame !== 'texas') return;
    const view = this.view;
    const mine = message.rows?.find((row) => row.seat === view?.seat);
    // Nothing to settle for this viewer.
    if (!mine) {
      this.backToRoom(hand);
      return;
    }
    // The finished view always lands first.
    if (view.phase !== 'finished' || !view.result) return;
    const net = Number(mine.delta);
    const me = view.players[view.seat];
    this.table.setBankroll(Number(mine.chips));
    this.table.update(view, { reveal: true, controls: false });
    announce(net > 0 ? `You win ${this.money(net)}` : net < 0 ? `You lose ${this.money(-net)}` : 'You break even');
    let handText = '';
    if (me?.sittingOut) handText = 'Sat this hand out';
    else if (me?.folded) handText = 'You folded';
    else if (view.result.uncontested) handText = 'Everyone else folded';
    else handText = view.result.hands?.[view.seat]?.name ?? '';
    this.sheetHand = hand;
    this.table.showResult({
      net,
      handText,
      againLabel: 'Back to room',
      onAgain: () => this.backToRoom(hand),
      onLeave: () => this.leave(),
    });
  }

  onBjResult(message, hand) {
    if (this.tableGame !== 'blackjack') return;
    const clean = message.rows.map(cleanBjRow);
    const mySeat = this.view?.seat;
    const mine = clean.find((row) => row.seat === mySeat);
    if (!mine) {
      this.backToRoom(hand);
      return;
    }
    // Sat the hand out with no chips: no win, no loss.
    const out = mine.result === 'out';
    const replacing = !!this.resultOverlay?.isConnected;
    this.resultOverlay?.remove();
    const signed = (delta) => `${delta > 0 ? '+' : delta < 0 ? '−' : ''}${this.money(Math.abs(delta))}`;
    const rows = clean.map((row) => ({
      name: row.seat === mySeat ? `${row.name} (you)` : row.name,
      isBanker: row.isBanker,
      result: row.result,
      delta: row.delta,
      isMine: row.seat === mySeat,
    }));
    // Lines go through innerHTML, so every server value is coerced or escaped here.
    const lines = [];
    const banker = clean.find((row) => row.isBanker);
    if (banker && mySeat !== banker.seat) lines.push(`Banker: <span>${escapeHtml(banker.name)}</span>`);
    lines.push(`Stack: <span>${this.money(mine.chips)}</span>`);
    const capped = clean.filter((row) => row.capped).map((row) => escapeHtml(row.name));
    if (capped.length) lines.push(`Paid only what they had: <span>${capped.join(', ')}</span>`);
    this.sheetHand = hand;
    this.resultOverlay = this.table.showResult({
      title: out ? 'Sat out' : mine.delta > 0 ? 'You win' : mine.delta < 0 ? 'You lose' : 'Push',
      win: out ? null : mine.delta > 0,
      deltaText: out ? '' : signed(mine.delta),
      rows,
      lines,
      againLabel: 'Back to room',
      onAgain: () => this.backToRoom(hand),
      onLeave: () => this.leave(),
      immediate: replacing,
    });
  }

  onDdzResult(message, hand) {
    const rows = message.rows.map(cleanRow);
    const mine = rows.find((row) => row.seat === this.view?.seat);
    if (!mine) {
      this.backToRoom(hand);
      return;
    }
    // A resume replays the last result; never stack two cards. A sheet already
    // on screen being rebuilt shouldn't vanish for the reveal delay.
    const replacing = !!this.resultOverlay?.isConnected;
    this.resultOverlay?.remove();
    // Lines go through innerHTML, so every server value is coerced or escaped here.
    const lines = rows.map((row) =>
      `${row.seat === this.view.seat ? 'You' : escapeHtml(row.name)}: <span>${row.delta >= 0 ? '+' : '−'}${this.money(Math.abs(row.delta))}</span> → ${this.money(row.chips)}${row.capped ? ' (capped)' : ''}`);
    lines.unshift(`Winner: <span>${message.result?.landlordWon ? 'Landlord' : 'Farmers'}</span> at <span>×${Number(message.multiplier)}</span>`);
    this.sheetHand = hand;
    this.resultOverlay = this.table.showResult({
      title: mine.won ? 'You win' : 'You lose',
      win: mine.won,
      deltaText: `${mine.delta >= 0 ? '+' : '−'}${this.money(Math.abs(mine.delta))}`,
      lines,
      againLabel: 'Back to room',
      onAgain: () => this.backToRoom(hand),
      leaveLabel: 'Leave',
      onLeave: () => this.leave(),
      immediate: replacing,
    });
  }

  onBig2Result(message, hand) {
    if (this.tableGame !== 'big2') return;
    const clean = message.rows.map(cleanRow);
    const mine = clean.find((row) => row.seat === this.view?.seat);
    if (!mine) {
      this.backToRoom(hand);
      return;
    }
    const replacing = !!this.resultOverlay?.isConnected;
    this.resultOverlay?.remove();
    const rows = clean.map((row) => ({
      name: row.seat === mine.seat ? `${row.name} (you)` : row.name,
      cardsLeft: row.cardsLeft,
      delta: row.delta,
      isWinner: row.seat === message.winner,
    }));
    const winner = clean.find((row) => row.seat === message.winner);
    // Lines go through innerHTML, so every server value is coerced or escaped here.
    const lines = [
      `Winner: <span>${escapeHtml(winner?.name ?? '—')}</span>${message.winner === mine.seat ? ' — you went out first' : ''}`,
      `Rate: <span>${this.money(Number(message.rate))}</span> per card left`,
      `Stack: <span>${this.money(mine.chips)}</span>`,
    ];
    const capped = clean.filter((row) => row.capped).map((row) => escapeHtml(row.name));
    if (capped.length) lines.splice(2, 0, `Paid only what they had: <span>${capped.join(', ')}</span>`);
    this.sheetHand = hand;
    this.resultOverlay = this.table.showResult({
      title: mine.won ? 'You win' : 'You lose',
      win: mine.won,
      deltaText: `${mine.delta >= 0 ? '+' : '−'}${this.money(Math.abs(mine.delta))}`,
      rows,
      lines,
      againLabel: 'Back to room',
      onAgain: () => this.backToRoom(hand),
      onLeave: () => this.leave(),
      immediate: replacing,
    });
  }

  onDisconnect(client, info) {
    if (client !== this.client || this.left || this.unmounted) return;
    // The loop is already driving; a failed attempt closes its own socket.
    if (this.reconnecting) return;
    // Another tab resumed this token and the server closed us with 4000. Rejoining
    // would close that tab in turn, and the two would trade the seat forever.
    if (info?.code === REPLACED_CLOSE_CODE) {
      this.renderReplaced();
      return;
    }
    if (readResume()) {
      this.reconnect();
      return;
    }
    // Never got into a room: the join/create form already reports the failure.
    if (!this.room) {
      this.reenable?.();
      return;
    }
    this.renderGaveUp();
  }

  /**
   * Walk back into the seat the server is holding. One loop at a time: every
   * await below re-checks runId, so an abandoned attempt cannot touch the
   * screen or the client once a newer one (or a success) has taken over.
   */
  reconnect({ cold = false } = {}) {
    const record = readResume();
    if (!record || this.unmounted) return;
    if (this.reconnecting) {
      this.wake?.();
      return;
    }
    this.dismissedHand = record.dismissedHand ?? null;
    const run = ++this.runId;
    this.reconnecting = true;
    this.cold = cold;
    this.showReconnecting(record.code, cold);
    this.reconnectLoop(run, record, cold ? COLD_START_BUDGET_MS : RECONNECT_BUDGET_MS);
  }

  isCurrent(run) {
    return run === this.runId && !this.unmounted;
  }

  showReconnecting(code, cold) {
    const text = cold ? `Rejoining room ${code}…` : `Reconnecting to room ${code}…`;
    if (this.setCaption(text)) return;
    this.shell(
      el('div.page__head',
        el('h1.page__title', text),
        el('p.page__sub', 'Finding your seat again.'),
      ),
      el('div.btn-row', button('Leave room', () => this.leave())),
    );
    announce(text);
  }

  async reconnectLoop(run, record, budgetMs) {
    const deadline = Date.now() + budgetMs;
    const attemptTimeout = this.online ? ONLINE_RECONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS;
    for (let attempt = 0; ; attempt += 1) {
      if (!this.isCurrent(run)) return;
      let outcome;
      try {
        const client = await this.connect(record.url, attemptTimeout);
        if (!this.isCurrent(run)) {
          if (this.unmounted) client.close();
          return;
        }
        client.resume(record.code, record.token);
        outcome = await this.awaitResume(client);
      } catch {
        outcome = 'unreachable';
      }
      // A ROOM frame (success) or resume_failed has already bumped runId.
      if (!this.isCurrent(run)) return;
      if (outcome === 'replaced') {
        this.renderReplaced();
        return;
      }
      this.client?.close();
      const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
      if (Date.now() + delay >= deadline) {
        this.giveUp();
        return;
      }
      await this.sleep(delay);
    }
  }

  /** Settles on the first ROOM, resume_failed, close or timeout from this client. */
  awaitResume(client) {
    return new Promise((resolve) => {
      const offs = [];
      let timer;
      const done = (outcome) => {
        clearTimeout(timer);
        offs.forEach((off) => off());
        resolve(outcome);
      };
      timer = setTimeout(() => done('timeout'), RESUME_REPLY_MS);
      offs.push(
        client.on(S2C.ROOM, () => done('ok')),
        client.on(S2C.ERROR, (message) => { if (message.code === 'resume_failed') done('failed'); }),
        client.on('close', (info) => done(info?.code === REPLACED_CLOSE_CODE ? 'replaced' : 'closed')),
      );
    });
  }

  /** Backoff pause that visibilitychange / online can cut short. */
  sleep(ms) {
    return new Promise((resolve) => {
      let timer;
      const done = () => {
        clearTimeout(timer);
        if (this.wake === done) this.wake = null;
        resolve();
      };
      timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  /** A ROOM frame arrived: whatever loop was running has won. */
  endReconnect() {
    if (!this.reconnecting) return;
    this.runId += 1;
    this.reconnecting = false;
    this.cold = false;
    this.wake?.();
    this.setCaption('');
  }

  onResumeFailed() {
    const cold = this.cold;
    this.runId += 1;
    this.reconnecting = false;
    this.cold = false;
    this.wake?.();
    clearResume();
    this.stopKeepAlive();
    this.client?.close();
    this.dropTable();
    if (cold) this.renderChoice();
    else this.renderClosed();
  }

  giveUp() {
    const cold = this.cold;
    this.runId += 1;
    this.reconnecting = false;
    this.cold = false;
    this.client?.close();
    if (cold) {
      clearResume();
      this.renderChoice();
    } else {
      this.renderGaveUp();
    }
  }

  /** Walking away from a dead room: nothing should try to rejoin it later. */
  abandon() {
    clearResume();
    this.client?.close();
    this.renderChoice();
  }

  renderGaveUp() {
    this.stopKeepAlive();
    this.dropTable();
    this.shell(
      el('div.page__head',
        el('h1.page__title', this.online ? 'Can\'t reach the server' : 'Can\'t reach the host'),
        el('p.page__sub', 'The connection to the room dropped and could not be restored.'),
      ),
      el('div.btn-row',
        readResume() ? button('Try again', () => this.reconnect(), { class: 'btn--primary' }) : null,
        button(`Back to ${this.areaName}`, () => this.abandon()),
        button('Main menu', () => this.app.go('menu')),
      ),
    );
  }

  /**
   * The seat now belongs to another tab. Stop any loop, forget the token in
   * this tab (so a reload here does not fight for it again) and dead-end.
   */
  renderReplaced() {
    this.runId += 1;
    this.reconnecting = false;
    this.cold = false;
    this.wake?.();
    clearResume();
    this.stopKeepAlive();
    this.client?.close();
    this.dropTable();
    this.shell(
      el('div.page__head',
        el('h1.page__title', 'Opened in another tab'),
        el('p.page__sub', 'This seat is now being played from another tab or window.'),
      ),
      el('div.btn-row',
        button(`Back to ${this.areaName}`, () => this.renderChoice(), { class: 'btn--primary' }),
        button('Main menu', () => this.app.go('menu')),
      ),
    );
  }

  renderClosed() {
    this.stopKeepAlive();
    this.shell(
      el('div.page__head',
        el('h1.page__title', 'That room has closed'),
        el('p.page__sub', 'The host closed the room, or your seat was given up while you were away.'),
      ),
      el('div.btn-row',
        button(`Back to ${this.areaName}`, () => this.renderChoice(), { class: 'btn--primary' }),
        button('Main menu', () => this.app.go('menu')),
      ),
    );
  }

  dropTable() {
    this.table?.destroy();
    this.table = null;
    this.tableGame = null;
    this.tableStale = false;
    if (this.onResize) globalThis.removeEventListener('resize', this.onResize);
    this.onResize = null;
    this.view = null;
    this.dealKey = null;
    this.resultOverlay = null;
    this.sheetHand = null;
  }

  leave() {
    this.unmount();
    this.app.go('menu');
  }

  /**
   * Registered as app.controller. leave() reaches it directly and again through
   * app.go() -> teardown(), so it must be safe to run twice.
   */
  unmount() {
    if (this.unmounted) return;
    this.unmounted = true;
    this.left = true;
    this.runId += 1;
    this.reconnecting = false;
    this.wake?.();
    this.stopKeepAlive();
    globalThis.document?.removeEventListener('visibilitychange', this.onWake);
    globalThis.removeEventListener('online', this.onWake);
    // Best effort: a seat left without a LEAVE frame is held for up to ten
    // minutes, then freed by the host's sweep.
    if (this.client?.connected) this.client.leave();
    this.client?.close();
    clearResume();
    this.dismissedHand = null;
    this.dropRoomPage();
    this.createPanel?.destroy();
    this.createPanel = null;
    this.dropTable();
  }

  /** Where friends open the page to land on the join screen with the code filled in. */
  inviteUrl(code) {
    return `${location.origin}${location.pathname}#/join/${code}`;
  }

  /** Native share sheet when there is one, else the clipboard, else select the text. */
  async shareInvite(url, shareButton, urlInput) {
    try {
      if (navigator.share) {
        try {
          await navigator.share({ title: 'Card Games', text: 'Join my table', url });
          return;
        } catch (error) {
          // The player closing the sheet is an answer, not a failure.
          if (error?.name === 'AbortError') return;
        }
      }
      await navigator.clipboard.writeText(url);
      shareButton.textContent = 'Link copied';
      setTimeout(() => { shareButton.textContent = 'Share link'; }, 2_000);
    } catch {
      urlInput.focus();
      urlInput.select();
    }
  }

  renderTable() {
    // A second table (or a second resize listener) would keep painting after
    // the first one left the screen.
    if (this.onResize) globalThis.removeEventListener('resize', this.onResize);
    this.table?.destroy();
    this.dropRoomPage();
    clear(this.root);
    const settings = this.room?.settings ?? defaultSettings(this.gameId);
    const mine = this.room?.seats.find((s) => s.id === this.you);
    // Mid-reconnect the new socket has not resumed yet, so a move would reach
    // the server as "not in a room" and overwrite the caption. Drop it.
    const guarded = (send) => (...args) => { if (!this.guardReconnecting()) send(...args); };
    if (this.game === 'big2') {
      this.tableGame = 'big2';
      this.table = new Big2View({
        root: this.root,
        meta: {
          online: true,
          lobbyName: `Room ${this.room?.code ?? ''}`,
          rateLabel: `Per card ${formatMoney(settings.pot / 10, settings.currency, true)}`,
          rate: settings.pot / 10,
          bankroll: mine?.chips ?? settings.startingChips,
          currency: settings.currency,
          animations: true,
        },
        handlers: {
          onPlay: guarded((cards) => this.client.play(cards)),
          onPass: guarded(() => this.client.pass()),
          onLeave: () => this.leave(),
        },
      });
    } else if (this.game === 'texas') {
      this.tableGame = 'texas';
      const blinds = holdemBlinds(settings.pot);
      this.table = new HoldemView({
        root: this.root,
        meta: {
          online: true,
          tableName: `Room ${this.room?.code ?? ''}`,
          blinds: `${formatMoney(blinds.small, settings.currency, true)}/${formatMoney(blinds.big, settings.currency, true)}`,
          currency: settings.currency,
          bankroll: mine?.chips ?? settings.startingChips,
          animations: true,
        },
        handlers: {
          onAction: guarded((action) => this.client.holdemAct(action)),
          onLeave: () => this.leave(),
        },
      });
    } else if (this.game === 'blackjack') {
      this.tableGame = 'blackjack';
      this.table = new BjOnlineView({
        root: this.root,
        meta: {
          online: true,
          lobbyName: `Room ${this.room?.code ?? ''}`,
          currency: settings.currency,
          bankroll: mine?.chips ?? settings.startingChips,
        },
        handlers: {
          onRun: guarded(() => this.client.bjRun()),
          onHit: guarded(() => this.client.bjHit()),
          onStand: guarded(() => this.client.bjStand()),
          onOpen: guarded((seat) => this.client.bjOpen(seat)),
          onLeave: () => this.leave(),
        },
      });
    } else if (this.game === 'niu') {
      this.tableGame = 'niu';
      this.table = new NiuView({
        root: this.root,
        meta: {
          online: true,
          tableName: `Room ${this.room?.code ?? ''}`,
          limits: betLimits(settings),
          currency: settings.currency,
          bankroll: mine?.chips ?? settings.startingChips,
          animations: true,
          playerName: mine?.name,
        },
        handlers: {
          onShow: guarded(() => this.client.niuShow()),
          onLeave: () => this.leave(),
        },
      });
    } else if (this.game === 'dragongate') {
      this.tableGame = 'dragongate';
      this.table = new DragonGateView({
        root: this.root,
        meta: {
          online: true,
          tableName: `Room ${this.room?.code ?? ''}`,
          ante: formatMoney(settings.pot, settings.currency, true),
          currency: settings.currency,
          bankroll: mine?.chips ?? settings.startingChips,
          animations: true,
          playerName: mine?.name,
        },
        handlers: {
          onAction: guarded((action) => this.client.gateAct(action)),
          onLeave: () => this.leave(),
        },
      });
    } else {
      this.tableGame = 'doudizhu';
      this.table = new TableView({
        root: this.root,
        meta: {
          online: true,
          lobbyName: `Room ${this.room?.code ?? ''}`,
          potLabel: formatMoney(settings.pot, settings.currency, true),
          bankroll: mine?.chips ?? settings.startingChips,
          baseMultiplier: settings.baseMultiplier,
          pot: settings.pot,
          capFactor: settings.capFactor,
          // The chips change between hands, so the table asks when it draws.
          stacksFor: (view) => {
            if (view.landlord < 0) return null;
            const stackOf = (seat) => this.room?.seats.find((s) => s.seat === seat)?.chips ?? settings.startingChips;
            const others = [0, 1, 2].filter((seat) => seat !== view.landlord);
            return { landlord: stackOf(view.landlord), farmers: others.map(stackOf) };
          },
          currency: settings.currency,
        },
        handlers: {
          onBid: guarded((value) => this.client.bid(value)),
          onPlay: guarded((cards) => this.client.play(cards)),
          onPass: guarded(() => this.client.pass()),
          onLeave: () => this.leave(),
        },
      });
    }
    // Niu Niu and In Between want newHand() before a hand's first update, so onView paints them.
    if (this.view && this.tableGame !== 'niu' && this.tableGame !== 'dragongate') this.table.update(this.view);
    // The Ban Luck table has no hand fan to re-fit.
    this.onResize = () => { if (this.view) this.table?.renderHand?.(); };
    globalThis.addEventListener('resize', this.onResize);
  }

  /** True (and the caption refreshed) while a reconnect is in flight. */
  guardReconnecting() {
    if (!this.reconnecting) return false;
    const code = readResume()?.code ?? this.room?.code;
    if (code) this.setCaption(this.cold ? `Rejoining room ${code}…` : `Reconnecting to room ${code}…`);
    return true;
  }

  updateTableMeta() {
    const mine = this.room?.seats.find((s) => s.id === this.you);
    if (mine && this.table) this.table.setBankroll(mine.chips);
  }
}

export { wait };
