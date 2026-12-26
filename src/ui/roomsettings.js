/**
 * The room page's settings panel: controls for the host, a summary for guests.
 * It builds its controls once and patches them in place afterwards: a ROOM
 * frame arrives whenever anyone does anything, and it must not steal focus or
 * wipe an amount somebody is half way through.
 */

import { SKILLS as BIG2_SKILLS } from '../games/big2/ai.js';
import { SKILLS as DDZ_SKILLS } from '../games/doudizhu/ai.js';
import { SKILLS as GATE_SKILLS } from '../games/dragongate/ai.js';
import { SKILLS as HOLDEM_SKILLS } from '../games/holdem/ai.js';
import { GAMES } from '../games/registry.js';
import {
  SEATS_BY_GAME, SETTING_LIMITS, STACK_PRESETS, SUGGESTED_STACK,
  BANKER_GAMES, betLimits, defaultSettings, fillsBots, minStackFor, potForStack, BOTS_OPTIONAL,
} from '../net/protocol.js';
import { clear, el } from './dom.js';

export function skillsFor(game) {
  if (game === 'texas') return HOLDEM_SKILLS;
  if (game === 'dragongate') return GATE_SKILLS;
  return game === 'big2' ? BIG2_SKILLS : DDZ_SKILLS;
}

/** A Hold'em room's blinds: the pot is the big blind, the small blind is half of it (at least 1). */
export function holdemBlinds(pot) {
  return { small: Math.max(1, Math.floor(pot / 2)), big: pot };
}

/** The games a room can be made for, in the order the registry lists them. */
export function onlineGames() {
  return GAMES.filter((g) => g.online);
}

/** A skill the game lacks is played as Steady by the server, so it is called that. */
export function skillLabel(game, id) {
  const skills = skillsFor(game);
  return (Object.hasOwn(skills, id) ? skills[id] : skills.steady).name;
}

const TABLES = [
  ['four13', '4 players', '13 cards each'],
  ['three17', '3 players, 17 cards each', '1 card left over'],
  ['three13', '3 players, 13 cards each', 'one hand of 13 is set aside'],
];
const LEFTOVERS = [['discard', 'Discard it'], ['diamond', 'To the 3♦ holder']];
const FILLS = [[true, 'Fill with bots'], [false, 'Leave empty']];

const knownGame = (id) => (Object.hasOwn(SEATS_BY_GAME, id) ? id : 'doudizhu');
const titleOf = (def) => (def.id === 'blackjack' ? 'Ban Luck' : def.onlineName ?? def.name);
const amount = (n) => n.toLocaleString('en-US');

function pick(settings) {
  const game = knownGame(settings?.game);
  const d = defaultSettings(game);
  const s = { ...d, ...settings };
  return {
    game,
    big2Table: s.big2Table,
    big2Leftover: s.big2Leftover,
    fillBots: s.fillBots !== false,
    botSkill: s.botSkill,
    startingChips: Number(s.startingChips) || d.startingChips,
  };
}

/** A pressed/unpressed choice. The label is a second line only where it says something. */
function choice(label, sub, onclick) {
  return el('button.rs-btn', { type: 'button', 'aria-pressed': 'false', onclick },
    el('span', label), sub ? el('small', sub) : null);
}

const press = (node, on) => node.setAttribute('aria-pressed', on ? 'true' : 'false');

let panels = 0; // keeps row ids apart when two panels are on the page

/** One setting: a header that says the current value, and its controls, shown on demand. */
function group(uid, label, onToggle, ...children) {
  const head = el('button.rs-row', {
    type: 'button', id: `${uid}-head`, 'aria-expanded': 'false', 'aria-controls': `${uid}-body`, onclick: onToggle,
  });
  const shown = el('span.rs-value');
  head.append(el('span.rs-label', label), shown, el('span.rs-chev', { 'aria-hidden': 'true' }));
  const body = el('div.rs-body', { id: `${uid}-body`, role: 'group', 'aria-label': label }, ...children);
  body.hidden = true;
  return { field: el('div.rs-field', head, body), head, body, shown };
}

export function createSettingsPanel({
  mode, settings, money, onChange, onGame, disabled = false, pursesDiffer = false, notes, openRow = null,
}) {
  let state = { mode, disabled, pursesDiffer, notes };
  let value = pick(settings);
  let typing = false; // the Other box holds something not yet committed
  let pending = null; // an amount waiting for "Reset everyone to N?"
  let ui = null;
  let open = openRow; // the one row showing its controls, or null
  const uid = `rs${++panels}`;
  const node = el('div.rs');

  const editable = () => state.mode !== 'guest' && !state.disabled;

  /** Applies a host's change locally and, in a live room, reports just that field. */
  function change(patch) {
    if (!editable()) return;
    Object.assign(value, patch);
    render();
    if (state.mode === 'host') onChange?.(patch);
  }

  function chooseGame(id) {
    if (!editable() || id === value.game) return;
    value.game = id;
    value.startingChips = Math.max(minStackFor(id), value.startingChips);
    pending = null;
    render();
    if (state.mode === 'host') onGame?.(id);
  }

  const clampStack = (n) => Math.min(SETTING_LIMITS.startingChips.max, Math.max(minStackFor(value.game), Math.round(n)));

  /** The amount in the Other box, or null when it holds nothing usable. */
  function typedStack() {
    const raw = ui?.other.value.trim();
    const n = Number(raw);
    return raw && Number.isFinite(n) ? clampStack(n) : null;
  }

  function chooseStack(n, ask = 'keep') {
    if (!editable()) return;
    typing = false;
    // Enter and the blur after it both land here; the second must do nothing.
    if (n === pending) return;
    if (n === value.startingChips) {
      pending = null;
      render();
      return;
    }
    if (state.mode === 'host' && state.pursesDiffer) {
      pending = n;
      render();
      if (ask === 'keep') ui.keep.focus();
      return;
    }
    pending = null;
    change({ startingChips: n });
  }

  function commitOther(ask) {
    // A removed or disabled box still fires change in some browsers.
    if (!editable() || !typing) return;
    const n = typedStack();
    if (n === null) {
      typing = false;
      render();
      return;
    }
    chooseStack(n, ask);
  }

  function toggle(id) {
    if (!editable()) return;
    // A press need not move focus, so the Other box may not have committed yet.
    commitOther('stay');
    // The reset question has to be answered before anything covers it.
    if (pending !== null) {
      open = 'coins';
      render();
      ui.keep.focus();
      return;
    }
    open = open === id ? null : id;
    render();
  }

  function buildControls() {
    const u = { rows: {} };
    const row = (id, label, ...children) => {
      u.rows[id] = group(`${uid}-${id}`, label, () => toggle(id), ...children);
      return u.rows[id].field;
    };
    u.games = onlineGames().map((def) => {
      const btn = choice(titleOf(def), def.onlineSeatsLabel ?? `${SEATS_BY_GAME[def.id]} players`, () => chooseGame(def.id));
      return [def.id, btn];
    });
    u.tables = TABLES.map(([id, label, sub]) => [id, choice(label, sub, () => {
      if (value.big2Table !== id) change({ big2Table: id });
    })]);
    u.leftovers = LEFTOVERS.map(([id, label]) => [id, choice(label, null, () => {
      if (value.big2Leftover !== id) change({ big2Leftover: id });
    })]);
    u.leftover = el('div.rs-sub.rs-grid.rs-grid--2', { role: 'group', 'aria-label': 'Card left over' },
      u.leftovers.map(([, b]) => b));
    u.tableField = row('table', 'Table', el('div.rs-grid', u.tables[0][1], u.tables[1][1], u.leftover, u.tables[2][1]));

    u.fills = FILLS.map(([id, label]) => [id, choice(label, null, () => {
      if (value.fillBots !== id) change({ fillBots: id });
    })]);
    u.fillField = row('fill', 'Empty seats', el('div.rs-grid.rs-grid--2', u.fills.map(([, b]) => b)));

    u.skill = el('select.input.rs-select', { 'aria-label': 'Bot strength' });
    u.skill.addEventListener('change', () => change({ botSkill: u.skill.value }));
    u.skillKey = '';
    u.skillField = row('skill', 'Bot strength', u.skill);

    u.presets = STACK_PRESETS.map((n) => [n, choice(amount(n), n === SUGGESTED_STACK ? 'suggested' : null, () => chooseStack(n))]);
    u.other = el('input.input.rs-other', {
      type: 'number', inputmode: 'numeric', step: 1, max: SETTING_LIMITS.startingChips.max,
      placeholder: 'Other amount', 'aria-label': 'Other amount',
    });
    u.other.addEventListener('input', () => {
      typing = true;
      pending = null;
      render();
    });
    u.other.addEventListener('change', () => commitOther('stay'));
    // Typing and then emptying the box fires no change, which would leave no preset pressed.
    u.other.addEventListener('blur', () => { if (typing && typedStack() === null) commitOther('stay'); });
    u.other.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      commitOther('keep');
    });
    u.hint = el('p.rs-hint');
    u.askText = el('span');
    u.keep = el('button.btn', { type: 'button', onclick: () => { pending = null; typing = false; render(); } }, 'Keep');
    u.reset = el('button.btn.btn--primary', {
      type: 'button',
      onclick: () => {
        const n = pending;
        pending = null;
        if (n !== null) change({ startingChips: n });
      },
    }, 'Reset');
    u.ask = el('div.rs-ask', { role: 'alert' }, u.askText, u.reset, u.keep);
    u.resetAll = el('button.btn.rs-resetall', {
      type: 'button',
      // Sends the stack the room already has: the point is the reset itself.
      onclick: () => { if (editable()) onChange?.({ startingChips: value.startingChips }); },
    }, 'Reset everyone\'s coins');
    u.coinField = row('coins', 'Starting coins',
      el('div.rs-grid.rs-grid--4', u.presets.map(([, b]) => b)), u.other, u.hint, u.ask, u.resetAll);

    u.root = el('fieldset.rs-controls',
      row('game', 'Game', el('div.rs-grid.rs-grid--2', u.games.map(([, b]) => b))),
      u.tableField, u.fillField, u.skillField, u.coinField);
    return u;
  }

  /** What the stack means in this game. */
  function meaning(stack) {
    const pot = potForStack(value.game, stack);
    if (value.game === 'big2') return `Each card left in hand pays ${money(pot / 10)}`;
    if (BANKER_GAMES.includes(value.game)) {
      const { min, max } = betLimits({ game: value.game, pot });
      return `Bets ${money(min)} to ${money(max)}`;
    }
    if (value.game === 'dragongate') return `Ante ${money(pot)}`;
    if (value.game === 'texas') {
      const { small, big } = holdemBlinds(pot);
      return `Blinds ${money(small, true)}/${money(big, true)}`;
    }
    return `Base stake ${money(pot)}`;
  }

  function skillShown() {
    // The banker games' bots have one fixed policy.
    if (BANKER_GAMES.includes(value.game)) return false;
    if ((value.game === 'texas' || value.game === 'dragongate') && !fillsBots(value)) return false;
    return !(state.mode === 'host' && state.notes?.noBotSeats);
  }

  /** Big Two's table choice in words; three13's own label already counts the cards. */
  function tableText() {
    const [id, label, sub] = TABLES.find(([t]) => t === value.big2Table) ?? TABLES[0];
    return id === 'four13' ? `${label}, ${sub}` : label;
  }

  function renderRows() {
    const u = ui;
    const def = onlineGames().find((g) => g.id === value.game);
    const coins = money(value.startingChips);
    const texts = {
      game: def ? titleOf(def) : value.game,
      table: tableText(),
      fill: value.fillBots ? 'Filled with bots' : 'Left empty',
      skill: skillLabel(value.game, value.botSkill),
      coins: state.mode === 'host' && state.pursesDiffer ? `${coins}, players now differ` : `${coins}`,
    };
    // A row that has stopped applying, or a hand being played, counts as closed for good.
    if (state.disabled || (open !== null && (!u.rows[open] || u.rows[open].field.hidden))) open = null;
    for (const [id, r] of Object.entries(u.rows)) {
      if (r.shown.textContent !== texts[id]) r.shown.textContent = texts[id];
      const expanded = id === open;
      const gone = r.field.hidden;
      const held = gone ? r.field.contains(document.activeElement)
        : !expanded && !r.body.hidden && r.body.contains(document.activeElement);
      r.head.setAttribute('aria-expanded', String(expanded));
      r.body.hidden = !expanded;
      // A row that has gone cannot take focus back; Game always applies.
      if (held) (gone ? u.rows.game : r).head.focus();
    }
  }

  function renderControls() {
    const u = ui;
    u.root.disabled = state.disabled;
    for (const [id, b] of u.games) press(b, id === value.game);

    u.tableField.hidden = value.game !== 'big2';
    for (const [id, b] of u.tables) press(b, id === value.big2Table);
    u.leftover.hidden = value.big2Table !== 'three17';
    for (const [id, b] of u.leftovers) press(b, id === value.big2Leftover);

    u.fillField.hidden = !BOTS_OPTIONAL.includes(value.game);
    for (const [id, b] of u.fills) press(b, id === value.fillBots);

    u.skillField.hidden = !skillShown();
    const skills = Object.entries(skillsFor(value.game));
    const key = skills.map(([id]) => id).join();
    if (key !== u.skillKey) {
      u.skillKey = key;
      clear(u.skill).append(...skills.map(([id, def]) => el('option', { value: id }, def.name)));
    }
    const skill = skills.some(([id]) => id === value.botSkill) ? value.botSkill : 'steady';
    if (u.skill.value !== skill) u.skill.value = skill;

    const min = minStackFor(value.game);
    const shown = pending ?? value.startingChips;
    for (const [n, b] of u.presets) {
      b.hidden = n < min;
      press(b, !typing && n === shown);
    }
    u.other.min = String(min);
    if (!typing) {
      const text = STACK_PRESETS.includes(shown) ? '' : String(shown);
      if (u.other.value !== text) u.other.value = text;
    }
    const live = (typing ? typedStack() : null) ?? shown;
    u.hint.textContent = `${meaning(live)}.${state.mode === 'host' ? ' Changing this resets everyone\'s coins.' : ''}`;
    u.ask.hidden = pending === null;
    if (pending !== null) u.askText.textContent = `Reset everyone to ${amount(pending)}?`;
    u.resetAll.hidden = !(state.mode === 'host' && state.pursesDiffer && pending === null);
    renderRows();
  }

  function summary() {
    const def = onlineGames().find((g) => g.id === value.game);
    const rows = [['Game', def ? titleOf(def) : value.game]];
    if (value.game === 'big2') {
      const [, label] = TABLES.find(([id]) => id === value.big2Table) ?? TABLES[0];
      rows.push(['Table', value.big2Table === 'three17'
        ? `${label}; ${value.big2Leftover === 'diamond' ? 'the spare card goes to the 3♦ holder' : 'the spare card is discarded'}`
        : label]);
    }
    if (BOTS_OPTIONAL.includes(value.game)) rows.push(['Empty seats', value.fillBots ? 'Filled with bots' : 'Left empty']);
    if (skillShown()) rows.push(['Bot strength', skillLabel(value.game, value.botSkill)]);
    rows.push(['Starting coins', `${money(value.startingChips)}. ${meaning(value.startingChips)}.`]);
    return el('dl.rs-summary', rows.map(([k, v]) => el('div', el('dt', k), el('dd', v))));
  }

  function render() {
    if (state.mode === 'guest') {
      ui = null;
      typing = false;
      pending = null;
      open = null;
      clear(node).append(summary());
      return;
    }
    if (!ui) {
      ui = buildControls();
      clear(node).append(ui.root);
    }
    renderControls();
  }

  render();

  return {
    node,
    value: () => ({ ...value }),
    update(next = {}) {
      const before = value.game;
      state = {
        mode: next.mode ?? state.mode,
        disabled: next.disabled ?? state.disabled,
        pursesDiffer: next.pursesDiffer ?? state.pursesDiffer,
        notes: next.notes ?? state.notes,
      };
      if (next.settings) value = pick(next.settings);
      // The question only stands while there is still something to lose.
      if (pending !== null && (state.mode !== 'host' || state.disabled || !state.pursesDiffer
        || value.game !== before || pending === value.startingChips)) pending = null;
      if (state.disabled) typing = false;
      render();
    },
    destroy() {
      ui = null;
      typing = false;
      pending = null;
      clear(node);
      node.remove();
    },
  };
}
