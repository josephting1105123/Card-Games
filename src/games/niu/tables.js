/**
 * Niu Niu's stake ladder. The same shape as Blackjack's, with a narrower
 * spread because a hand can pay seven times the bet.
 */

import { RESCUE_EXIT, formatChips } from '../../core/economy.js';

export const ENTRY_MULTIPLE = 10;
/** The largest multiple any hand pays (五公). */
export const TOP_MULTIPLE = 7;

export const TABLES = [
  { id: 'rescue', name: 'Rescue Table', min: 100, max: 400, rescue: true },
  { id: 'low', name: 'Low Roller', min: 100, max: 500 },
  { id: 'club', name: 'Club Table', min: 1_000, max: 5_000 },
  { id: 'high', name: 'High Roller', min: 10_000, max: 50_000 },
  { id: 'vip', name: 'VIP Room', min: 100_000, max: 500_000 },
];

export function tableById(id) {
  return TABLES.find((t) => t.id === id) ?? null;
}

export function tableEntry(table) {
  return table.rescue ? 0 : table.min * ENTRY_MULTIPLE;
}

export function tableAccess(bankroll, rescueMode = false) {
  return TABLES.map((table) => {
    if (table.rescue) {
      return { table, locked: !rescueMode, reason: rescueMode ? '' : `Opens below ${formatChips(RESCUE_EXIT)}` };
    }
    const entry = tableEntry(table);
    const locked = bankroll < entry;
    return { table, locked, reason: locked ? `Needs ${formatChips(entry)} to sit down` : '' };
  });
}

/** Every multiple of the minimum: with a 5x spread a chip ladder offers only two bets. */
export function chipDenominations(table) {
  const chips = [];
  for (let v = table.min; v <= table.max; v += table.min) chips.push(v);
  return chips;
}

/**
 * The biggest bet this bankroll may place: it has to survive losing seven
 * times over, except at the rescue table, where losses floor at zero.
 */
export function maxBet(table, bankroll, rescueMode = false) {
  if (table.rescue) return rescueMode ? table.max : 0;
  return Math.min(table.max, Math.floor(bankroll / TOP_MULTIPLE));
}

/** Banking means covering every filled seat's worst case at once. */
export function canBank(table, bankroll, filled) {
  if (filled < 1) return false;
  return bankroll >= table.max * TOP_MULTIPLE * filled;
}
