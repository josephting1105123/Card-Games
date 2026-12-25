/**
 * The games this app knows about, in menu order.
 *
 * `status` is one of 'ready' | 'planned'. A planned game keeps its tile in the
 * menu but the tile does not open a table.
 *
 * `online: true` marks a game with a room adapter on the host (server/games.js).
 * The online create form lists exactly the games with this flag, so a planned
 * game gets it when its adapter exists, not before. `onlineName` and
 * `onlineSeatsLabel` override the tile's name and seat count in that form where
 * the table is not a plain N-player one.
 */

export const GAMES = [
  {
    id: 'doudizhu',
    name: 'Dou Di Zhu',
    nameZh: '斗地主',
    tagline: 'Fight the Landlord',
    players: 3,
    status: 'ready',
    online: true,
    accent: '#c8362f',
    description:
      'Two farmers against one landlord over 54 cards. Call points to take the landlord’s seat and the three face-down cards, then be first to empty your hand. Bombs double the stake.',
    ruleNotes: [
      '3 < 4 < … < K < A < 2 < small joker < big joker',
      'Chains may not pass the ace; 2s and jokers never join a chain',
      'Bid 1–3 points; a call of 3 ends the bidding at once',
      'Each bomb or rocket doubles the stake, as does a spring',
    ],
  },
  {
    id: 'big2',
    name: 'Big Two',
    nameZh: '锄大地',
    tagline: 'Deuces / Choi Dai Di',
    players: 4,
    status: 'ready',
    online: true,
    onlineSeatsLabel: '3 or 4 players',
    accent: '#2f6fc8',
    description:
      'Four players, 13 cards each, and suits rank too: ♦ < ♣ < ♥ < ♠. Whoever holds the 3♦ leads; empty your hand first and every other seat pays you by the card.',
    ruleNotes: [
      '3 < 4 < … < K < A < 2, and ♦ < ♣ < ♥ < ♠ breaks a tie in rank',
      'Singles, pairs, triples and five-card hands only — no four-card plays',
      'Five-card order: straight < flush < full house < four of a kind < straight flush',
      'The 3♦ holder leads the first trick and must play it; three passes in a row clears the trick back to whoever played last',
      'Each loser pays cards left × rate to the winner — no multipliers',
    ],
  },
  {
    id: 'blackjack',
    name: 'Blackjack',
    tagline: 'American and Malaysian',
    players: 1,
    status: 'ready',
    online: true,
    onlineName: 'Blackjack · Ban Luck',
    onlineSeatsLabel: 'Banker + 4 seats',
    accent: '#1f7a4d',
    noElo: true,
    description: 'Two rule sets in one table: the American game, and the Malaysian house game with its own payouts and five-card rules.',
  },
  {
    id: 'niu',
    name: 'Niu Niu',
    nameZh: '牛牛',
    tagline: 'Bull / Nine-Nine',
    players: 5,
    status: 'ready',
    online: true,
    onlineSeatsLabel: 'Banker + 4 seats',
    accent: '#a9701f',
    noElo: true,
    description: 'Five cards, split three and two, chase the bull. Fast betting rounds against the banker.',
    ruleNotes: [
      'Five cards each from one deck, shuffled for every hand. An ace counts 1; 10, J, Q and K count 10.',
      'A bull is any three cards adding to a multiple of ten. The other two, added, give your number by their last digit; a zero is Niu Niu 牛牛.',
      'A 3 may count as 6 and a 6 as 3, in the three or in the two. Your hand always scores at its best.',
      'Low to high, with what it pays: no bull 1×, Bull 1 to 9 1×, pair 2×, Niu Niu 3×, Dong Gu 牛冬菇 5×, Five Dukes 五公 7×.',
      'Beside a bull, a pair is two cards of the same printed rank (a 3 and a 6 are not one), and Dong Gu is the ace of spades with a J, Q or K. Five Dukes is all five cards J, Q or K. A 10 counts for neither.',
      'The winner is paid at the winner’s multiple: you win your bet times yours, or lose your bet times the banker’s.',
      'Level hands: when both are pairs, the higher paired rank wins. After that the highest single card decides (K high, ace low), then its suit, ♠ > ♥ > ♣ > ♦.',
    ],
  },
  {
    id: 'dragongate',
    name: 'In Between',
    nameZh: '射龙门',
    tagline: 'Shoot the dragon gate',
    players: 5,
    status: 'ready',
    online: true,
    onlineSeatsLabel: '2 to 6 players',
    accent: '#1f6f78',
    noElo: true,
    description: 'Two cards make a gate. Bet that the third lands between them, and watch the posts: hitting one costs double.',
    ruleNotes: [
      'Everyone pays the ante into one pot. An ace is low, a king is high, and suits never matter.',
      'The first seat is picked at random and play goes round in seat order, five laps to a round.',
      'On your turn two gate cards are turned up. Pass for free, or bet that the third card falls strictly between them.',
      'A pair, or two cards with no gap between them, cannot be bet on: the turn is skipped and no coins move.',
      'Bet from the ante (or the whole pot, if that is smaller) up to the pot, but never more than half your stack.',
      'Between the gate, you win your bet from the pot. Outside it, your bet goes in. Matching either gate card is hitting the post 撞柱: twice your bet goes in.',
      'The round ends when the pot is emptied, or after five laps, when the pot is split evenly between everyone who anted; leftover coins go one each from the first seat.',
      'Used cards stay out. All 52 are shuffled again when fewer than three are left.',
    ],
  },
  {
    id: 'texas',
    name: "Texas Hold’em",
    tagline: 'No-limit poker',
    players: 6,
    status: 'ready',
    accent: '#5b3fa8',
    noElo: true,
    online: true,
    onlineSeatsLabel: '2 to 6 players',
    description: 'You and five bots, two hole cards each, five on the board. Buy in for up to 100 big blinds and bet it all if you dare.',
    ruleNotes: [
      'Best five-card hand wins, high to low: straight flush, four of a kind, full house, flush, straight, three of a kind, two pair, pair, high card.',
      'No limit: bet or raise any amount from the minimum up to your whole stack. A raise must be at least as big as the last bet or raise on that street, and the minimum opening bet is the big blind.',
      'Chips that other players cannot match go into side pots. Each pot is won only by the players who put chips into it.',
      'The dealer button moves one seat every hand. The two seats after it post the small and big blinds; heads-up, the button posts the small blind.',
      'Leaving mid-hand forfeits the chips you have already put in.',
    ],
  },
];

export function gameById(id) {
  return GAMES.find((g) => g.id === id) ?? null;
}

export const READY_GAMES = GAMES.filter((g) => g.status === 'ready');
