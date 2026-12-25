/**
 * In Between bots. The whole decision is one number, the edge of the gate on
 * the table; skill decides how well it is known and how boldly it is backed.
 */

import { makeDeck52 } from '../../core/cards.js';
import { Phase, act, advance, gateRank, seatView } from './engine.js';

export const SKILLS = {
  casual: { name: 'Casual', counts: false, noise: 0.4, boldness: 0.35, wholePot: false },
  steady: { name: 'Steady', counts: false, noise: 0, boldness: 0.5, wholePot: false },
  sharp: { name: 'Sharp', counts: true, noise: 0, boldness: 0.75, wholePot: false },
  expert: { name: 'Expert', counts: true, noise: 0, boldness: 1, wholePot: true },
};

/** How likely the card must be to land inside before the whole pot goes on it. */
const WHOLE_POT_ODDS = 0.7;

export function skillByName(name) {
  return SKILLS[name] ?? SKILLS.steady;
}

const asSkill = (s) => (typeof s === 'string' ? skillByName(s) : s ?? SKILLS.steady);

/** Chances for the third card. Counting bots strike out every card already seen. */
export function odds(view, skill) {
  const gone = new Set((asSkill(skill).counts ? view.seen : view.gate).map((c) => c.id));
  const [low, high] = view.gate.map(gateRank);
  let inside = 0;
  let post = 0;
  let total = 0;
  for (const card of makeDeck52()) {
    if (gone.has(card.id)) continue;
    const rank = gateRank(card);
    total++;
    if (rank > low && rank < high) inside++;
    else if (rank === low || rank === high) post++;
  }
  return { in: inside / total, post: post / total, out: (total - inside - post) / total };
}

export function chooseAction(view, skill, rng) {
  const { legal } = view;
  if (!legal?.canBet) return { type: 'pass' };
  const s = asSkill(skill);
  const p = odds(view, s);
  const edge = p.in - p.out - 2 * p.post;
  const threshold = s.noise ? (rng() - 0.5) * s.noise : 0;
  if (edge <= threshold) return { type: 'pass' };

  if (s.wholePot && p.in >= WHOLE_POT_ODDS) return { type: 'bet', amount: legal.maxBet };
  // Everyone else leaves at least one coin, even if that rules out betting at all.
  const cap = Math.min(legal.maxBet, view.pot - 1);
  if (cap < legal.minBet) return { type: 'pass' };
  const strength = Math.min(1, Math.max(0, edge)) * s.boldness;
  return { type: 'bet', amount: legal.minBet + Math.floor((cap - legal.minBet) * strength) };
}

/**
 * One step a table can take by itself: move past a skip or a reveal (whoever's
 * turn it was), or play a bot's gate. Null when a human has to act, or at the end.
 */
export function botTurn(state, rng) {
  if (state.phase === Phase.FINISHED) return null;
  const seat = state.turn;
  if (state.phase !== Phase.GATE) return { seat, action: { type: 'advance' }, res: advance(state) };

  const player = state.players[seat];
  if (player.isHuman) return null;
  const action = chooseAction(seatView(state, seat), player.skill, rng);
  const res = act(state, seat, action);
  if (res.ok) return { seat, action, res };
  // A bot must never wedge the table.
  const safe = { type: 'pass' };
  return { seat, action: safe, res: act(state, seat, safe), fallback: res.error };
}
