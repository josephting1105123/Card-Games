/**
 * In Between's stake ladder. A table is priced by its ante: you sit down with
 * up to 50 of them and need 10 to get in.
 */

import { formatChips } from '../../core/economy.js';

export const MAX_BUYIN_ANTES = 50;
export const MIN_BUYIN_ANTES = 10;

export const TABLES = [
  { id: 'micro', name: 'Micro Stakes', ante: 50, skill: 'casual', blurb: 'Small antes and bots that bet on a hunch. A good place to learn the gate.' },
  { id: 'low', name: 'Low Stakes', ante: 200, skill: 'steady', blurb: 'Bots that only bet when the gate is wide enough.' },
  { id: 'club', name: 'Club Game', ante: 1_000, skill: 'sharp', blurb: 'Sharper bots that remember which cards have gone.' },
  { id: 'high', name: 'High Stakes', ante: 5_000, skill: 'expert', blurb: 'Expert bots that will take the whole pot when the deck favours them.' },
  { id: 'vip', name: 'VIP Room', ante: 20_000, skill: 'expert', blurb: 'The biggest pots in the house, against the toughest bots.' },
];

export function tableById(id) {
  return TABLES.find((t) => t.id === id) ?? null;
}

export function minBuyIn(table) {
  return table.ante * MIN_BUYIN_ANTES;
}

/** What you sit down with: 50 antes, or the whole bankroll if that is less. */
export function buyIn(table, bankroll) {
  return Math.min(bankroll, table.ante * MAX_BUYIN_ANTES);
}

export function tableAccess(bankroll) {
  return TABLES.map((table) => {
    const locked = bankroll < minBuyIn(table);
    return { table, locked, reason: locked ? `Needs ${formatChips(minBuyIn(table))} to sit down` : '' };
  });
}
