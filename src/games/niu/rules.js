/**
 * Niu Niu 牛牛 hand evaluation. Pure: no DOM, no randomness.
 *
 * Five cards split into a three whose sum is a multiple of ten (the bull) and
 * a two. Every 3 and 6 may count as either, so the search runs over every
 * three and every swap setting and keeps the best hand.
 */

/** Low to high; the index is the first element of a hand's key. */
const CATEGORIES = ['none', 'bull', 'pair', 'niuniu', 'donggu', 'fiveDukes'];
const MULTIPLES = { none: 1, bull: 1, pair: 2, niuniu: 3, donggu: 5, fiveDukes: 7 };
const DIGITS = '一二三四五六七八九';
const SUIT_STRENGTH = { spade: 4, heart: 3, club: 2, diamond: 1 };

/** core/cards.js ranks A=14 and 2=15; here A is low and K high. */
function printedRank(card) {
  if (card.rank === 14) return 1;
  if (card.rank === 15) return 2;
  return card.rank;
}

function faceValue(card) {
  return Math.min(printedRank(card), 10);
}

function choices(card) {
  const v = faceValue(card);
  // The printed value comes first so that ties never introduce a swap.
  if (v === 3) return [3, 6];
  if (v === 6) return [6, 3];
  return [v];
}

/** Every way of valuing the cards, with the number of swaps each one costs. */
function valuations(cards) {
  let out = [{ values: [], swaps: 0 }];
  for (const card of cards) {
    out = out.flatMap((o) => choices(card).map((v) => ({
      values: [...o.values, v],
      swaps: o.swaps + (v === faceValue(card) ? 0 : 1),
    })));
  }
  return out;
}

const isDuke = (card) => printedRank(card) >= 11;
const isAceOfSpades = (card) => card.rank === 14 && card.suit === 'spade';

/** Sign of a - b over two key arrays. */
export function compare(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return Math.sign(a[i] - b[i]);
  }
  return 0;
}

function highCard(cards) {
  let best = [0, 0];
  for (const card of cards) {
    const k = [printedRank(card), SUIT_STRENGTH[card.suit]];
    if (compare(k, best) > 0) best = k;
  }
  return best;
}

function classify(cards, two, points) {
  if (cards.every(isDuke)) return 'fiveDukes';
  const [a, b] = two;
  if ((isAceOfSpades(a) && isDuke(b)) || (isAceOfSpades(b) && isDuke(a))) return 'donggu';
  if (points === 10) return 'niuniu';
  // Printed rank, so a 3 and a 6 are never a pair even though they swap.
  if (printedRank(a) === printedRank(b)) return 'pair';
  return 'bull';
}

function labels(category, points) {
  switch (category) {
    case 'bull': return [`Bull ${points}`, `牛${DIGITS[points - 1]}`];
    case 'pair': return ['Double', '对子'];
    case 'niuniu': return ['Niu Niu', '牛牛'];
    case 'donggu': return ['Dong Gu', '牛冬菇'];
    case 'fiveDukes': return ['Five Dukes', '五公'];
    default: return ['No bull', '没牛'];
  }
}

function result(category, points, bull, two, swaps, key) {
  const [en, zh] = labels(category, points);
  return {
    category,
    points,
    multiple: MULTIPLES[category],
    bull: bull.map((c) => c.id),
    pairIds: two.map((c) => c.id),
    swaps,
    label: `${en} ${zh}`,
    labelZh: zh,
    key,
  };
}

/**
 * The best hand five cards can make. `points` is the bull number (10 for a
 * full 牛, 0 without a bull); `pairIds` are the two cards beside the bull.
 */
export function evaluate(cards) {
  const [highRank, highSuit] = highCard(cards);
  const all = valuations(cards);
  let best = null;
  for (let i = 0; i < 3; i++) {
    for (let j = i + 1; j < 4; j++) {
      for (let k = j + 1; k < 5; k++) {
        const rest = [0, 1, 2, 3, 4].filter((n) => n !== i && n !== j && n !== k);
        const two = rest.map((n) => cards[n]);
        for (const { values, swaps } of all) {
          if ((values[i] + values[j] + values[k]) % 10 !== 0) continue;
          const points = (values[rest[0]] + values[rest[1]]) % 10 || 10;
          const category = classify(cards, two, points);
          const key = [
            CATEGORIES.indexOf(category),
            category === 'bull' ? points : 0,
            category === 'pair' ? printedRank(two[0]) : 0,
            highRank,
            highSuit,
          ];
          const order = best ? compare(key, best.key) : 1;
          if (order > 0 || (order === 0 && swaps < best.swaps)) {
            best = { key, category, points, values, swaps, three: [i, j, k], rest };
          }
        }
      }
    }
  }
  if (!best) return result('none', 0, [], [], [], [0, 0, 0, highRank, highSuit]);
  const swapped = cards
    .map((card, n) => (best.values[n] === faceValue(card) ? null : { id: card.id, as: best.values[n] }))
    .filter(Boolean);
  return result(
    best.category,
    best.points,
    best.three.map((n) => cards[n]),
    best.rest.map((n) => cards[n]),
    swapped,
    best.key,
  );
}

/** Whether three lifted cards are a bull, for the player's own picking. */
export function tripleReadout(cards3) {
  const all = valuations(cards3).sort((a, b) => a.swaps - b.swaps);
  const sumOf = (o) => o.values.reduce((s, v) => s + v, 0);
  const bull = all.find((o) => sumOf(o) % 10 === 0);
  return { isBull: !!bull, sum: sumOf(bull ?? all[0]) };
}
