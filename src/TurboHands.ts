import { Card } from "./Card";

// Hand evaluation for "turbo" games only (games in the Turbo Poker channel).
// Standard games never touch this module.
//
// Turbo games add extra hand types on top of normal poker hands. Every hand
// type is ranked by how rare it is in 7 cards (5M-hand simulation):
//   Turbo Straight Flush 1 in 2.6M  7 in a row, one suit (may wrap past A)
//   Turbo House        1 in 214,000 four of a kind + three of a kind
//   Mega Straight Flush 1 in 57,000 6 in a row, one suit (may wrap past A)
//   Turbo Flush        1 in 19,000  all 7 cards one suit
//   Straight Flush     1 in 3,300
//   Mega House         1 in 1,400   two trips (999-555) or quads + a pair
//   Turbo Straight     1 in 630     7 ranks in a row (may wrap past A)
//   Four of a Kind     1 in 600
//   Mega Flush         1 in 485     6 cards one suit
//   Evens Straight     1 in 171     2-4-6-8-10
//   Odds Straight      1 in 171     A-3-5-7-9
//   Megastraight       1 in 77      6 ranks in a row (may wrap past A)
//   Three Pair         1 in 51      three different pairs in your 7 cards
//   Full House         1 in 39
//   ...then Flush, Straight, Three of a Kind
//   Small Straight     1 in 4.7     4 ranks in a row (may wrap past A)
//   ...then Two Pair, One Pair, High Card

const { evaluateCards, rankCards, rankDescription } = require("phe");

// The Turbo Poker channel. "new game" here creates a Turbo Poker game; no other
// channel can get one.
export const TURBO_CHANNEL_IDS = new Set(["C0CQHB6L0RJ"]);

export function isTurboChannel(channelId: string): boolean {
  return TURBO_CHANNEL_IDS.has(channelId);
}

export const TURBO_HAND_RANKING = [
  "Turbo Straight Flush",
  "Turbo House",
  "Mega Straight Flush",
  "Turbo Flush",
  "Straight Flush",
  "Mega House",
  "Turbo Straight",
  "Four of a Kind",
  "Mega Flush",
  "Evens Straight / Odds Straight",
  "Megastraight",
  "Three Pair",
  "Full House",
  "Flush",
  "Straight",
  "Three of a Kind",
  "Small Straight",
  "Two Pair",
  "One Pair",
  "High Card",
] as const;

// Tier per hand name: lower is better. Evens and odds share a tier.
const TIER: Record<string, number> = {
  "Turbo Straight Flush": 0,
  "Turbo House": 1,
  "Mega Straight Flush": 2,
  "Turbo Flush": 3,
  "Straight Flush": 4,
  "Mega House": 5,
  "Turbo Straight": 6,
  "Four of a Kind": 7,
  "Mega Flush": 8,
  "Evens Straight": 9,
  "Odds Straight": 9,
  Megastraight: 10,
  "Three Pair": 12,
  "Full House": 13,
  Flush: 14,
  Straight: 15,
  "Three of a Kind": 16,
  "Small Straight": 17,
  "Two Pair": 18,
  "One Pair": 19,
  "High Card": 20,
};

// Room for any within-tier tiebreak (largest is 13^7 for 7 ranked cards).
const TIER_SIZE = 1e9;
const RANKS = "23456789TJQKA";

export interface TurboHandResult {
  // Lower is better, comparable across all turbo hands (like phe's values).
  value: number;
  description: string;
}

function toCardString(card: Card): string {
  const rank = card.getRank() === "10" ? "T" : card.getRank().charAt(0);
  const suit = card.getSuit().charAt(0).toLowerCase();
  return `${rank}${suit}`;
}

// Rank strength, deuce = 0 ... ace = 12.
const strength = (rank: string) => RANKS.indexOf(rank);

// Encodes ranks (strongest first) so that a better list gives a lower number.
function tiebreak(ranks: number[]): number {
  let code = 0;
  for (let i = 0; i < 7; i++) {
    code = code * 13 + (ranks[i] ?? -1) + 1;
  }
  return 14 ** 7 - code;
}

// Circular position: A = 0, 2 = 1, ..., K = 12, so runs can wrap past the ace.
const circular = (rank: string) => (rank === "A" ? 0 : strength(rank) + 1);

// Best run of exactly `length` consecutive ranks (wrapping allowed).
// Returns how high the run ends (higher is better) or null if there is none.
// `wrapOnly` keeps only runs that go through the ace with cards on both sides.
function bestRun(
  rankSet: Set<string>,
  length: number,
  wrapOnly = false
): number | null {
  const present = new Array(13).fill(false);
  rankSet.forEach((rank) => (present[circular(rank)] = true));
  let best: number | null = null;
  for (let start = 0; start < 13; start++) {
    let ok = true;
    for (let i = 0; i < length; i++) {
      if (!present[(start + i) % 13]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const end = (start + length - 1) % 13;
    const acePosition = (13 - start) % 13; // index of the ace inside the run
    const wraps = acePosition > 0 && acePosition < length - 1;
    if (wrapOnly && !wraps) continue;
    // A run ending on the ace (…K-A) is ace high.
    const endValue = end === 0 ? 13 : end;
    if (best === null || endValue > best) best = endValue;
  }
  return best;
}

// Ranks in the run of `length` that ends at `endValue` (from bestRun).
function runRanks(endValue: number, length: number): Set<string> {
  const ranks = new Set<string>();
  for (let i = 0; i < length; i++) {
    const position = (((endValue - i) % 13) + 13) % 13;
    ranks.add(position === 0 ? "A" : RANKS[position - 1]);
  }
  return ranks;
}

// Highest ranks not in `used`, strongest first.
function kickers(rankCounts: Map<string, number>, used: Set<string>, n: number) {
  return [...rankCounts.keys()]
    .filter((rank) => !used.has(rank))
    .map(strength)
    .sort((a, b) => b - a)
    .slice(0, n);
}

export function evaluateTurboHand(cards: Card[]): TurboHandResult {
  const cardStrings = cards.map(toCardString);
  const ranks = cardStrings.map((c) => c[0]);
  const rankSet = new Set(ranks);
  const rankCounts = new Map<string, number>();
  ranks.forEach((r) => rankCounts.set(r, (rankCounts.get(r) ?? 0) + 1));
  const suitCards = new Map<string, number[]>();
  cardStrings.forEach((c) => {
    suitCards.set(c[1], [...(suitCards.get(c[1]) ?? []), strength(c[0])]);
  });

  const candidates: TurboHandResult[] = [];
  const add = (name: string, within: number) =>
    candidates.push({ value: TIER[name] * TIER_SIZE + within, description: name });

  // Standard poker hand, ordered within its tier by phe's value.
  const standardName: string = rankDescription[rankCards(cardStrings)];
  add(standardName, evaluateCards(cardStrings));

  // Turbo / mega straight flush: 7 / 6 in a row, all one suit.
  const suitRanks = new Map<string, Set<string>>();
  cardStrings.forEach((c) => {
    suitRanks.set(c[1], (suitRanks.get(c[1]) ?? new Set()).add(c[0]));
  });
  suitRanks.forEach((suited) => {
    const turboRun = bestRun(suited, 7);
    if (turboRun !== null) add("Turbo Straight Flush", tiebreak([turboRun]));
    const megaRun = bestRun(suited, 6);
    if (megaRun !== null) add("Mega Straight Flush", tiebreak([megaRun]));
    // A suited wraparound (e.g. Q-K-A-2-3 of hearts) is a straight flush,
    // ranked just below the normal ones (phe values 1-10): K-A-2-3-4 = 11,
    // Q-K-A-2-3 = 12, J-Q-K-A-2 = 13.
    const wrapRun = bestRun(suited, 5, true);
    if (wrapRun !== null) add("Straight Flush", 14 - wrapRun);
  });

  // Turbo house: four of a kind + three of a kind (all 7 cards).
  const quads = [...rankCounts.entries()].find(([, count]) => count >= 4);
  const trips = [...rankCounts.entries()].find(
    ([rank, count]) => count >= 3 && rank !== quads?.[0]
  );
  if (quads && trips) {
    add("Turbo House", tiebreak([strength(quads[0]), strength(trips[0])]));
  }

  // Mega house: 6 cards as two trips (999-555) or quads + a pair.
  // Bigger group first, then the other group, then the 7th card.
  const groups = [...rankCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort(
      ([rankA, countA], [rankB, countB]) =>
        Math.min(countB, 4) - Math.min(countA, 4) || strength(rankB) - strength(rankA)
    );
  const [first, second] = groups;
  if (
    first &&
    second &&
    ((first[1] >= 3 && second[1] >= 3) || (first[1] >= 4 && second[1] >= 2))
  ) {
    add(
      "Mega House",
      tiebreak([
        strength(first[0]),
        strength(second[0]),
        ...kickers(rankCounts, new Set([first[0], second[0]]), 1),
      ])
    );
  }

  // Turbo / mega flush: 7 / 6 cards of one suit, highest cards break ties.
  suitCards.forEach((suited) => {
    const sorted = [...suited].sort((a, b) => b - a);
    if (sorted.length >= 7) add("Turbo Flush", tiebreak(sorted));
    if (sorted.length >= 6) add("Mega Flush", tiebreak(sorted.slice(0, 6)));
  });

  // Turbo / mega straight: 7 / 6 ranks in a row.
  const turbo = bestRun(rankSet, 7);
  if (turbo !== null) add("Turbo Straight", tiebreak([turbo]));
  const mega = bestRun(rankSet, 6);
  if (mega !== null) add("Megastraight", tiebreak([mega]));

  // A wraparound (Q-K-A-2-3, J-Q-K-A-2, K-A-2-3-4) is a regular straight,
  // high card = end card, so it ranks just below the wheel (phe straights
  // are 1600 = ace high ... 1609 = five high): 4-high = 1610, 3-high = 1611,
  // 2-high = 1612.
  const wrap = bestRun(rankSet, 5, true);
  if (wrap !== null) add("Straight", 1613 - wrap);

  // Evens / odds straights, two best other cards as kickers.
  const evens = ["2", "4", "6", "8", "T"];
  if (evens.every((r) => rankSet.has(r))) {
    add("Evens Straight", tiebreak(kickers(rankCounts, new Set(evens), 2)));
  }
  const odds = ["A", "3", "5", "7", "9"];
  if (odds.every((r) => rankSet.has(r))) {
    add("Odds Straight", tiebreak(kickers(rankCounts, new Set(odds), 2)));
  }

  // Small straight: 4 in a row, end card high, then 3 kickers.
  const small = bestRun(rankSet, 4);
  if (small !== null) {
    add(
      "Small Straight",
      tiebreak([small, ...kickers(rankCounts, runRanks(small, 4), 3)])
    );
  }

  // Three pair: three different paired ranks, then the best other card.
  const pairs = [...rankCounts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([rank]) => rank)
    .sort((a, b) => strength(b) - strength(a))
    .slice(0, 3);
  if (pairs.length === 3) {
    add(
      "Three Pair",
      tiebreak([...pairs.map(strength), ...kickers(rankCounts, new Set(pairs), 1)])
    );
  }

  return candidates.reduce((best, c) => (c.value < best.value ? c : best));
}

export function describeTurboHand(cards: Card[]): string {
  return evaluateTurboHand(cards).description;
}

export function turboHandRankingMessage(): string {
  return (
    "*Turbo Poker hands (best to worst):*\n" +
    TURBO_HAND_RANKING.map((name, i) => `${i + 1}. ${name}`).join("\n")
  );
}
