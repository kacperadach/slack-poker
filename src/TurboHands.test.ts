import { describe, it, expect } from "vitest";
import { Card, Rank, Suit } from "./Card";
import { evaluateTurboHand } from "./TurboHands";
import { TexasHoldem } from "./Game";

const SUITS: Record<string, Suit> = {
  h: "Hearts",
  d: "Diamonds",
  c: "Clubs",
  s: "Spades",
};

// "Ah Td 3c" -> Cards
function cards(text: string): Card[] {
  return text.split(" ").map((c) => {
    const rank = (c[0] === "T" ? "10" : c[0]) as Rank;
    return new Card(SUITS[c[1]], rank);
  });
}

const describeHand = (text: string) => evaluateTurboHand(cards(text)).description;
const value = (text: string) => evaluateTurboHand(cards(text)).value;

describe("turbo hand types", () => {
  it.each([
    ["Turbo Straight Flush", "3h 4h 5h 6h 7h 8h 9h"],
    ["Turbo Straight Flush", "Jh Qh Kh Ah 2h 3h 4h"],
    ["Straight Flush", "Qh Kh Ah 2h 3h 8c 9d"],
    ["Turbo House", "9c 9d 9h 9s 5c 5d 5h"],
    ["Mega Straight Flush", "3h 4h 5h 6h 7h 8h Kc"],
    ["Turbo Flush", "2h 5h 7h 9h Jh Kh Ah"],
    ["Mega House", "9c 9d 9h 5s 5c 5d Kh"],
    ["Mega House", "9c 9d 9h 9s 5c 5d Kh"],
    ["Turbo Straight", "8c 9d Th Js Qc Kd Ah"],
    ["Turbo Straight", "Jc Qd Kh As 2c 3d 4h"],
    ["Mega Flush", "2h 5h 7h 9h Jh Kh As"],
    ["Evens Straight", "2c 4d 6h 8s Tc Kd Kh"],
    ["Odds Straight", "Ac 3d 5h 7s 9c Kd Kh"],
    ["Megastraight", "4c 5d 6h 7s 8c 9d Kh"],
    ["Megastraight", "Qc Kd Ah 2s 3c 4d 9h"],
    ["Straight", "Qc Kd Ah 2s 3c 8d 9h"],
    ["Straight", "Kc Ad 2h 3s 4c 8d 9h"],
    ["Three Pair", "2c 2d 5h 5s 9c 9d Kh"],
    // Normal hands still work
    ["Full House", "2c 2d 2h 5s 5c 9d Kh"],
    ["Straight", "4c 5d 6h 7s 8c Kd Kh"],
    ["Straight", "Ac 2d 3h 4s 5c Jd 9h"],
    ["Small Straight", "5c 6d 7h 8s Kc 2d Jh"],
    ["Small Straight", "Kc Ad 2h 3s 7c 9d Jh"],
    ["Small Straight", "5c 6d 7h 8s 8c 2d Jh"],
    ["Two Pair", "5c 5d 7h 7s Kc 2d Jh"],
    ["One Pair", "2c 2d 5h 7s 9c Jd Kh"],
  ])("%s: %s", (name, hand) => {
    expect(describeHand(hand)).toBe(name);
  });

  it("ranks by rarity", () => {
    const order = [
      "3h 4h 5h 6h 7h 8h 9h", // turbo straight flush
      "9c 9d 9h 9s 5c 5d 5h", // turbo house
      "3h 4h 5h 6h 7h 8h Kc", // mega straight flush
      "2h 5h 7h 9h Jh Kh Ah", // turbo flush
      "5h 6h 7h 8h 9h Kd Ac", // straight flush
      "9c 9d 9h 5s 5c 5d Kh", // mega house
      "8c 9d Th Js Qc Kd Ah", // turbo straight
      "9c 9d 9h 9s 2c 3d 5h", // quads
      "2h 5h 7h 9h Jh Kh As", // mega flush
      "2c 4d 6h 8s Tc Kd Kh", // evens straight
      "4c 5d 6h 7s 8c 9d Kh", // megastraight
      "2c 2d 5h 5s 9c 9d Kh", // three pair
      "2c 2d 2h 5s 5c 9d Kh", // full house
      "2h 5h 7h 9h Jh Kc Ad", // flush
      "4c 5d 6h 7s 8c Kd Kh", // straight
      "4c 4d 4h 7s 9c Kd Jh", // three of a kind
      "5c 6d 7h 8s Kc 2d Jh", // small straight
      "5c 5d 7h 7s Kc 2d Jh", // two pair
      "5c 5d 7h 9s Kc 2d Jh", // one pair
    ];
    const values = order.map(value);
    expect([...values].sort((a, b) => a - b)).toEqual(values);
  });

  it("breaks ties within a turbo hand", () => {
    // Mega house: higher big group wins, then the other group, then kicker
    expect(value("Tc Td Th 2s 2c 2d 3h")).toBeLessThan(
      value("9c 9d 9h 8s 8c 8d Ah")
    );
    expect(value("9c 9d 9h 5s 5c 5d Kh")).toBeLessThan(
      value("9c 9d 9h 5s 5c 5d Qh")
    );
    // Wraparound straight flushes rank below normal ones, K-A-2-3-4 best
    expect(value("Ah 2h 3h 4h 5h 9c Td")).toBeLessThan(
      value("Kh Ah 2h 3h 4h 9c Td")
    );
    expect(value("Kh Ah 2h 3h 4h 9c Td")).toBeLessThan(
      value("Qh Kh Ah 2h 3h 9c Td")
    );
    expect(value("Qh Kh Ah 2h 3h 9c Td")).toBeLessThan(
      value("Jh Qh Kh Ah 2h 9c Td")
    );
    // ...but still beat a turbo straight
    expect(value("Jh Qh Kh Ah 2h 9c Td")).toBeLessThan(
      value("8c 9d Th Js Qc Kd Ah")
    );
    // Higher mega straight flush wins
    expect(value("4h 5h 6h 7h 8h 9h 2c")).toBeLessThan(
      value("3h 4h 5h 6h 7h 8h Kc")
    );
    // Turbo house: quads rank first
    expect(value("Ac Ad Ah As 2c 2d 2h")).toBeLessThan(
      value("Kc Kd Kh Ks Qc Qd Qh")
    );
    // Higher three pair wins
    expect(value("Ac Ad 5h 5s 9c 9d 2h")).toBeLessThan(
      value("Kc Kd 5h 5s 9c 9d 2h")
    );
    // Wraparounds are straights ranked by their end card, below the wheel:
    // A-2-3-4-5 > K-A-2-3-4 > Q-K-A-2-3 > J-Q-K-A-2
    expect(value("Ac 2d 3h 4s 5c 8d Th")).toBeLessThan(
      value("Kc Ad 2h 3s 4c 8d Th")
    );
    expect(value("Kc Ad 2h 3s 4c 8d Th")).toBeLessThan(
      value("Qc Kd Ah 2s 3c 8d Th")
    );
    expect(value("Qc Kd Ah 2s 3c 8d Th")).toBeLessThan(
      value("Jc Qd Kh As 2c 8d 6h")
    );
    // ...and lose to any flush
    expect(value("2h 5h 7h 9h Jh Kc Ad")).toBeLessThan(
      value("Kc Ad 2h 3s 4c 8d Th")
    );
    // Small straight: higher end card wins, then kickers
    expect(value("6c 7d 8h 9s Kc 2d 3h")).toBeLessThan(
      value("5c 6d 7h 8s Kc Qd Jh")
    );
    expect(value("5c 6d 7h 8s Kc Qd 2h")).toBeLessThan(
      value("5c 6d 7h 8s Kc Jd 2h")
    );
    // Higher megastraight wins
    expect(value("5c 6d 7h 8s 9c Td 2h")).toBeLessThan(
      value("4c 5d 6h 7s 8c 9d Kh")
    );
    // Same evens straight, kicker decides
    expect(value("2c 4d 6h 8s Tc Ad Kh")).toBeLessThan(
      value("2c 4d 6h 8s Tc Qd Jh")
    );
  });
});

describe("game variant isolation", () => {
  it("standard games ignore turbo hands", () => {
    const game = new TexasHoldem();
    expect(game.isTurbo()).toBe(false);
    expect(game.evaluateHand(cards("2c 2d 5h 5s 9c 9d Kh")).description).toBe(
      "Two Pair"
    );
    expect(game.toJson().variant).toBeUndefined();
  });

  it("turbo games use turbo hands and survive save/load", () => {
    const game = new TexasHoldem();
    game.setVariant("turbo");
    const reloaded = TexasHoldem.fromJson(
      JSON.parse(JSON.stringify(game.toJson()))
    );
    expect(reloaded.isTurbo()).toBe(true);
    expect(
      reloaded.evaluateHand(cards("2c 2d 5h 5s 9c 9d Kh")).description
    ).toBe("Three Pair");
  });
});

describe("fixed channel blinds", () => {
  it("a queued pre-deal keeps the channel's fixed blinds", () => {
    const game = new TexasHoldem();
    game.addPlayer("a");
    game.addPlayer("b");
    game.buyIn("a", 500);
    game.buyIn("b", 500);
    const blinds = { smallBlind: 7, bigBlind: 14 };
    game.startRound("a", blinds);
    game.preDeal("a", blinds);
    // End the hand: whoever is to act folds
    game.fold(game.getCurrentPlayer()!.getId());
    // The pre-deal started the next hand with the same blinds
    expect(game.getSmallBlind()).toBe(7);
    expect(game.getBigBlind()).toBe(14);
  });

  it("standard games without fixed blinds save no extra fields", () => {
    const game = new TexasHoldem();
    game.addPlayer("a");
    game.addPlayer("b");
    game.buyIn("a", 500);
    game.buyIn("b", 500);
    game.startRound("a");
    game.preDeal("a");
    expect(game.toJson().preDealBlinds).toBeUndefined();
  });
});

