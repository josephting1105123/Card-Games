/**
 * The multiplayer room before the deal: the code strip, who is sitting where,
 * the settings panel and the bar with Deal. A ROOM frame arrives every time
 * anybody does anything, so update() patches the nodes it already has; a
 * rebuild would drop focus, scroll and whatever the host was typing.
 */

import { chipDenominations as niuSteps } from '../games/niu/tables.js';
import { gameById } from '../games/registry.js';
import { BANKER_GAMES, SEATS_BY_GAME, betLimits } from '../net/protocol.js';
import { formatCode } from '../net/roomcode.js';
import { createBetStepper } from './bjonline.js';
import { createSettingsPanel, skillLabel } from './roomsettings.js';
import { clear, el } from './dom.js';

const knownGame = (id) => (Object.hasOwn(SEATS_BY_GAME, id) ? id : 'doudizhu');
const gameTitle = (id) => (id === 'blackjack' ? 'Ban Luck' : gameById(id).onlineName ?? gameById(id).name);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };

/** A seat or watcher card. The nodes live as long as the row does. */
function personRow(withAction) {
  const row = {
    avatar: el('span.rp-av', { 'aria-hidden': 'true' }),
    name: el('b'),
    tag: el('span.rp-tag', 'Host'),
    you: el('span.rp-tag', 'You'),
    sub: el('small'),
    button: withAction ? el('button.btn.rp-act', { type: 'button' }) : null,
    action: null,
  };
  row.button?.addEventListener('click', () => row.action?.());
  row.node = el('li.rp-seat', row.avatar,
    el('div.rp-who', el('span.rp-name', row.name, row.tag, row.you), row.sub), row.button);
  return row;
}

export function createRoomPage({ online, inviteUrl, hostInfo, money, handlers, openRow = null }) {
  let host = hostInfo;
  let room = null;
  let you = null;
  let panel = null;
  let stepper = null;
  let stepperKey = '';
  let dealSent = false;
  let gone = false;
  const seatRows = [];
  const watchRows = new Map();

  const back = el('button.back-link', { type: 'button', onclick: () => handlers.onLeave() }, '← Leave room');

  const code = el('span.rp-code__value');
  const url = online
    ? el('input.rp-link', { readonly: true, 'aria-label': 'Invite link', onfocus: (event) => event.target.select() })
    : null;
  const share = online ? el('button.btn', { type: 'button' }, 'Share link') : null;
  share?.addEventListener('click', () => handlers.onShare(url.value, share, url));
  const address = online ? null : el('p.rp-address');
  const top = el('div.rp-card.rp-top',
    el('div.rp-code', el('small', 'Room code'), code), url, share, address);

  const count = el('span');
  const seatList = el('ul.rp-list');
  const betBox = el('div.bj-lobby-bet');
  const watchList = el('ul.rp-list');
  const watching = el('div', el('h2.rp-head.rp-head--more', 'Watching'), watchList);
  const players = el('section.rp-card.rp-panel', { 'aria-label': 'Players' },
    el('h2.rp-head', 'Players', count), betBox, seatList, watching);

  const settingsBox = el('section.rp-card.rp-panel', { 'aria-label': 'Settings' },
    el('h2.rp-head', 'Settings'));

  const title = el('b');
  const fill = el('small');
  const notice = el('p.rp-notice', { role: 'status' });
  const blocked = el('p.rp-blocked');
  const waiting = el('p.rp-waiting');
  const deal = el('button.btn.btn--primary.btn--big', { type: 'button' }, 'Deal');
  deal.addEventListener('click', () => {
    if (deal.disabled) return;
    // Held until the server answers, so a double click deals once.
    dealSent = true;
    deal.disabled = true;
    handlers.onDeal();
  });
  const bar = el('div.rp-card.rp-bar',
    el('div.rp-bar__what', title, fill), notice, blocked, waiting, deal);

  const node = el('div.rp', back, top, el('div.rp-grid', players, settingsBox), bar);

  function paintTop() {
    setText(code, String(room.code));
    if (online) {
      const link = typeof inviteUrl === 'function' ? inviteUrl(room.code) : String(inviteUrl ?? '');
      if (url.value !== link) url.value = link;
      return;
    }
    // Only a LAN host has an address worth reading out; a public one never does.
    const showAddress = !host?.public && !!host?.host;
    setText(address, showAddress
      ? `Everyone opens http://${host.host}:${host.port} on this network, then joins with ${room.code}. From another page, the full code is ${formatCode(room.code, host.host, host.port)}.`
      : `Others join with ${room.code}`);
  }

  function paintSeats(game, playing) {
    const banked = BANKER_GAMES.includes(game);
    const isHost = room.hostId === you;
    const mine = room.seats.find((s) => s.id === you);
    while (seatRows.length < room.seats.length) {
      const row = personRow(true);
      seatRows.push(row);
      seatList.append(row.node);
    }
    while (seatRows.length > room.seats.length) seatRows.pop().node.remove();

    room.seats.forEach((seat, index) => {
      const row = seatRows[index];
      const banker = banked && seat.seat === 0;
      const label = banked ? (seat.seat === 0 ? 'Banker' : `Seat ${seat.seat}`) : `Seat ${seat.seat + 1}`;
      const free = !seat.id;
      const away = !free && seat.connected === false;
      const name = free ? label : `${String(seat.name)}${away ? ' (away)' : ''}`;
      const parts = [];
      if (free) {
        if (banker) parts.push('House bot');
        else if (seat.filler === 'empty') parts.push('Empty');
        // An older server sends no filler and seats a bot everywhere.
        else parts.push(banked || seat.filler === undefined ? 'Bot' : `Bot, ${skillLabel(game, room.settings.botSkill)}`);
      } else {
        if (banked) parts.push(label);
        parts.push(money(seat.chips));
        if (banked && typeof seat.bet === 'number') parts.push(`Bet ${money(seat.bet)}`);
        if (away) parts.push(seat.filler === 'empty' ? 'sitting out' : 'a bot is playing this seat');
      }
      setText(row.avatar, free ? (banker ? 'B' : label.replace('Seat ', '')) : [...String(seat.name)][0]?.toUpperCase() ?? '?');
      setText(row.name, name);
      setText(row.sub, parts.join(' · '));
      row.tag.hidden = free || !seat.isHost;
      row.you.hidden = free || seat.id !== you;
      row.node.classList.toggle('is-free', free);
      row.node.classList.toggle('is-you', seat.id === you);

      let text = '';
      row.action = null;
      if (!playing) {
        if (free && mine?.seat !== seat.seat) {
          text = banker ? 'Bank here' : 'Sit here';
          row.action = () => handlers.onSit(seat.seat);
        } else if (seat.id === you) {
          text = 'Watch';
          row.action = () => handlers.onStand();
        } else if (seat.id && isHost) {
          text = 'To watchers';
          row.action = () => handlers.onStand(seat.id);
        }
      }
      setText(row.button, text);
      row.button.hidden = !text;
      // Six "Sit here" buttons need telling apart by ear.
      if (text) row.button.setAttribute('aria-label', `${text}: ${free ? label : String(seat.name)}`);
    });

    setText(count, `${room.seats.filter((s) => s.id).length} of ${room.seats.length} seats`);
  }

  function paintBet(game, playing) {
    const mine = room.seats.find((s) => s.id === you);
    const limits = BANKER_GAMES.includes(game) && mine && mine.seat >= 1 && !playing ? betLimits(room.settings) : null;
    const key = limits ? `${game}:${mine.seat}:${limits.min}:${limits.max}` : '';
    const bet = typeof mine?.bet === 'number' ? mine.bet : limits?.min;
    if (key !== stepperKey) {
      stepperKey = key;
      clear(betBox);
      stepper = limits
        // Niu Niu's 5x range has only two rungs on the chip ladder, so it steps by the minimum.
        ? createBetStepper({ min: limits.min, max: limits.max, value: bet, money: (v) => money(v), onChange: (v) => handlers.onBet(v), steps: game === 'niu' ? niuSteps(limits) : undefined })
        : null;
      if (stepper) betBox.append(stepper);
    } else {
      stepper?.setValue(bet);
    }
    betBox.hidden = !stepper;
  }

  function paintWatchers() {
    const people = room.spectators ?? [];
    watching.hidden = people.length === 0;
    for (const [id, row] of watchRows) {
      if (!people.some((p) => p.id === id)) {
        row.node.remove();
        watchRows.delete(id);
      }
    }
    people.forEach((person, index) => {
      let row = watchRows.get(person.id);
      if (!row) {
        row = personRow(false);
        watchRows.set(person.id, row);
      }
      setText(row.avatar, [...String(person.name)][0]?.toUpperCase() ?? '?');
      setText(row.name, `${String(person.name)}${person.connected === false ? ' (away)' : ''}`);
      setText(row.sub, money(person.chips));
      row.tag.hidden = !person.isHost;
      row.you.hidden = person.id !== you;
      row.node.classList.toggle('is-you', person.id === you);
      if (watchList.children[index] !== row.node) watchList.insertBefore(row.node, watchList.children[index] ?? null);
    });
  }

  function paintSettings(playing) {
    const isHost = room.hostId === you;
    const next = {
      mode: isHost ? 'host' : 'guest',
      settings: room.settings,
      disabled: playing,
      pursesDiffer: [...room.seats.filter((s) => s.id), ...(room.spectators ?? [])]
        .some((p) => typeof p.chips === 'number' && p.chips !== room.settings.startingChips),
      notes: { noBotSeats: room.seats.every((s) => s.id && s.connected !== false) },
    };
    if (panel) {
      panel.update(next);
      return;
    }
    panel = createSettingsPanel({
      ...next,
      money,
      openRow,
      onChange: (patch) => handlers.onSettings(patch),
      onGame: (id) => handlers.onGame(id),
    });
    settingsBox.append(panel.node);
  }

  function paintBar(game, playing) {
    const isHost = room.hostId === you;
    const seated = room.seats.some((s) => s.id === you);
    const free = room.seats.filter((s) => !s.id);
    const empties = free.filter((s) => s.filler === 'empty').length;
    const bots = free.length - empties;
    // A seat count is only the truth when every seat will be played.
    const counted = ['big2', 'doudizhu', 'texas', 'dragongate'].includes(game) && !empties;
    setText(title, counted ? `${gameTitle(game)}, ${room.seats.length} players` : gameTitle(game));
    const fills = [];
    if (bots) fills.push(plural(bots, 'bot fills the empty seat', 'bots fill the empty seats'));
    if (empties) fills.push(plural(empties, 'seat stays empty', 'seats stay empty'));
    setText(fill, fills.join(', '));

    const why = !playing && isHost && room.blocked ? String(room.blocked) : '';
    setText(blocked, why ? why[0].toUpperCase() + why.slice(1) : '');
    blocked.hidden = !why;
    deal.hidden = playing || !isHost;
    deal.disabled = dealSent || Boolean(room.blocked);
    let wait = '';
    if (playing) wait = seated ? 'A hand is being played.' : 'A hand is being played. You can take a free seat when it ends.';
    else if (!isHost) wait = 'The host will deal when everyone is in.';
    setText(waiting, wait);
    waiting.hidden = !wait;
  }

  return {
    node,
    update(frame) {
      if (gone) return;
      room = frame.room;
      you = frame.you;
      host = frame.hostInfo ?? host;
      dealSent = false;
      const game = knownGame(room.settings.game);
      const playing = room.phase === 'playing';
      paintTop();
      paintSeats(game, playing);
      paintBet(game, playing);
      paintWatchers();
      paintSettings(playing);
      paintBar(game, playing);
    },
    setNotice(text) {
      setText(notice, String(text ?? ''));
      // A refusal comes with no ROOM frame, so it has to release Deal itself.
      if (text && dealSent) {
        dealSent = false;
        deal.disabled = Boolean(room?.blocked);
      }
    },
    destroy() {
      gone = true;
      panel?.destroy();
      panel = null;
      node.remove();
    },
  };
}
