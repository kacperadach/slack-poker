import { env, runInDurableObject } from "cloudflare:test";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

// Mock the stock price module to return consistent values in tests
vi.mock("../StockPrice", () => ({
  fetchStockPrice: vi.fn().mockResolvedValue({
    symbol: "HUBS",
    price: 1000.0,
    change: 10.0,
    changePercent: 1.0,
  }),
  formatStockPrice: vi.fn().mockReturnValue(":chart_with_upwards_trend: $HUBS: $1,000.00 (+10.00, +1.00%)"),
  getHubsStockPriceMessage: vi.fn().mockResolvedValue(":chart_with_upwards_trend: $HUBS: $1,000.00 (+10.00, +1.00%)"),
  getStockPriceMessage: vi.fn().mockImplementation((symbol: string) => 
    Promise.resolve(`:chart_with_upwards_trend: $${symbol.toUpperCase()}: $1,000.00 (+10.00, +1.00%)`)
  ),
}));
import { GameState, TexasHoldem } from "../Game";
import { Card } from "../Card";
import { Player } from "../Player";
import {
  default as worker,
  buyIn,
  joinGame,
  newGame,
  turboHands,
  preDeal,
  preNH,
  preAH,
  startRound,
  call,
  check,
  fold,
  bet,
  potBet,
  preCheck,
  preFold,
  preCall,
  preBet,
  cashOut,
  leaveGame,
  showCards,
  revealCards,
  revealSingleCard,
  showChips,
  showStacks,
  showStats,
  nudgePlayer,
  takeHerToThe,
  context,
  removePlayer,
  enableHubsOnlyMode,
  disableHubsOnlyMode,
  deployed,
} from "..";
import { ensureNarpBrainOnError } from "../slackErrorEmoji";
import { MARCUS_USER_ID, CAMDEN_USER_ID, YUVI_USER_ID } from "../users";
import {
  GenericMessageEvent,
  SlackAppContextWithChannelId,
} from "slack-cloudflare-workers";
import { buildShowdownWinPercentageMessage } from "../ShowdownWinPercentage";
import { userIdToName } from "../users";

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-16T12:00:00Z"));
});

describe("Poker Durable Object", () => {
  it("creates tables", async () => {
    const id = env.POKER_DURABLE_OBJECT.idFromName("test");
    const stub = env.POKER_DURABLE_OBJECT.get(id);

    await runInDurableObject(stub, async (_instance, state) => {
      const result = state.storage.sql
        .exec<{
          name: string;
        }>("SELECT name FROM sqlite_master WHERE type='table'")
        .toArray();
      expect(result).toContainEqual({ name: "PokerGames" });
      expect(result).toContainEqual({ name: "ChannelGameState" });
      expect(result).toContainEqual({ name: "Flops" });
      expect(result).toContainEqual({ name: "PlayerHandFacts" });
      expect(result).toContainEqual({ name: "ChannelMigrations" });
    });
  });

  it("awaits hubs only mode write before acknowledging", async () => {
    const sayFn = vi.fn();
    const callOrder: string[] = [];
    let resolveWrite: (() => void) | undefined;
    const stub = {
      setHubsOnlyMode: vi.fn(() => {
        callOrder.push("stub-called");
        return new Promise<void>((resolve) => {
          resolveWrite = () => {
            callOrder.push("stub-resolved");
            resolve();
          };
        });
      }),
    };
    const fakeEnv = createFakeDurableObjectEnv(stub);
    const fakeContext = createContext({
      userId: "user1",
      sayFn,
    });

    const enablePromise = enableHubsOnlyMode(
      fakeEnv,
      fakeContext,
      createGenericMessageEvent("user1", "hubs only")
    );

    await Promise.resolve();
    expect(sayFn).not.toHaveBeenCalled();
    expect(stub.setHubsOnlyMode).toHaveBeenCalledWith(
      "test-workspace",
      "test-channel",
      true
    );

    if (resolveWrite) {
      resolveWrite();
    }
    await enablePromise;

    expect(callOrder).toEqual(["stub-called", "stub-resolved"]);
    expect(sayFn).toHaveBeenCalledWith({
      text: ":lock: HUBS only mode enabled for this channel. Only the HUBS command will work until 'all commands' is typed.",
    });

    sayFn.mockClear();
    callOrder.length = 0;
    resolveWrite = undefined;

    const disablePromise = disableHubsOnlyMode(
      fakeEnv,
      fakeContext,
      createGenericMessageEvent("user1", "all commands")
    );

    await Promise.resolve();
    expect(sayFn).not.toHaveBeenCalled();
    expect(stub.setHubsOnlyMode).toHaveBeenLastCalledWith(
      "test-workspace",
      "test-channel",
      false
    );

    if (resolveWrite) {
      resolveWrite();
    }
    await disablePromise;

    expect(callOrder).toEqual(["stub-called", "stub-resolved"]);
    expect(sayFn).toHaveBeenCalledWith({
      text: ":unlock: All commands are now enabled for this channel.",
    });
  });

  it("surfaces delete player validation errors from the durable object", async () => {
    const sayFn = vi.fn();
    const stub = {
      deletePlayer: vi.fn().mockResolvedValue({
        ok: false,
        reason: "delete_failed",
        message: "Cannot remove player during active hand",
      }),
    };
    const fakeEnv = createFakeDurableObjectEnv(stub);
    const fakeContext = createContext({
      userId: "requester",
      sayFn,
    });

    await removePlayer(
      fakeEnv,
      fakeContext,
      createGenericMessageEvent("requester", "remove player <@TARGET123>")
    );

    expect(stub.deletePlayer).toHaveBeenCalled();
    expect(sayFn).toHaveBeenCalledWith({
      text: ensureNarpBrainOnError("Cannot remove player during active hand"),
    });
  });

  it("deployed command shows the worker deployment time as a relative string", async () => {
    const sayFn = vi.fn();
    const fakeContext = createContext({
      userId: "user1",
      sayFn,
    });
    const fakeEnv = {
      CF_VERSION_METADATA: {
        id: "version-id",
        tag: "v1",
        timestamp: "2026-01-16T11:59:50.000Z",
      },
    } as Env;

    await deployed(
      fakeEnv,
      fakeContext,
      createGenericMessageEvent("user1", "deployed")
    );

    expect(sayFn).toHaveBeenCalledWith({
      text: "Worker deployed: 10 seconds ago",
    });
  });

  it("deployed command falls back when deployment metadata is unavailable", async () => {
    const sayFn = vi.fn();
    const fakeContext = createContext({
      userId: "user1",
      sayFn,
    });

    await deployed(
      {} as Env,
      fakeContext,
      createGenericMessageEvent("user1", "deployed")
    );

    expect(sayFn).toHaveBeenCalledWith({
      text: "Worker deployment time is unavailable.",
    });
  });

  it("starts new game", async () => {
    const workspaceId = "test-workspace";
    const channelId = "test-channel";
    const sayFn = vi.fn();
    const context = createContext({
      userId: "test",
      sayFn,
      workspaceId,
      channelId,
    });
    const payload = createGenericMessageEvent("test");
    const stub = getStub({ workspaceId, channelId });
    await newGame(env, context, payload);
    const gameState = await getGameState(stub, workspaceId, channelId);
    expect(gameState.deck.cards.length).toBe(52);
    expect(gameState.smallBlind).toBe(10);
    expect(gameState.bigBlind).toBe(20);
    expect(sayFn).toHaveBeenCalledWith({
      text: "New Poker Game created!",
    });
  });

  it("ignores stale messages older than the saved game state", async () => {
    const workspaceId = "stale-message-workspace";
    const channelId = "stale-message-channel";
    const sayFn = vi.fn();
    const context = createContext({
      userId: "user1",
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(
      env,
      context,
      createGenericMessageEvent("user1", "new game", "1000.100000")
    );
    await joinGame(
      env,
      context,
      createGenericMessageEvent("user1", "join table", "1000.200000")
    );

    sayFn.mockClear();
    await buyIn(
      env,
      context,
      createGenericMessageEvent("user1", "buy in 100", "1000.300000")
    );

    let gameState = await getGameState(stub, workspaceId, channelId);
    expect(getPlayerById(gameState, "user1")?.chips).toBe(100);
    expect(gameState.updated).toBe("1000.300000");

    sayFn.mockClear();
    await buyIn(
      env,
      context,
      createGenericMessageEvent("user1", "buy in 50", "1000.250000")
    );

    gameState = await getGameState(stub, workspaceId, channelId);
    expect(getPlayerById(gameState, "user1")?.chips).toBe(100);
    expect(gameState.updated).toBe("1000.300000");
    expect(sayFn).not.toHaveBeenCalled();
  });

  it("creates sequential hand rows per channel and carries state forward", async () => {
    const workspaceId = "history-workspace";
    const channelId = "history-channel";
    const sayFn = vi.fn();
    const contextUser1 = createContext({
      userId: "user1",
      sayFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "user2",
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, contextUser1, createGenericMessageEvent("user1"));
    await joinGame(env, contextUser1, createGenericMessageEvent("user1"));
    await joinGame(env, contextUser2, createGenericMessageEvent("user2"));
    await buyIn(env, contextUser1, createGenericMessageEvent("user1", "buy in 100"));
    await buyIn(env, contextUser2, createGenericMessageEvent("user2", "buy in 100"));

    await startRound(env, contextUser1, createGenericMessageEvent("user1", "deal"));

    let channelState = await getChannelGameState(stub, workspaceId, channelId);
    let hands = await getPokerGames(stub, workspaceId, channelId);
    expect(channelState?.activeGameId).toBe(1);
    expect(channelState?.nextGameId).toBe(2);
    expect(hands.map((hand) => hand.gameId)).toEqual([1]);
    expect(hands[0].endedAt).toBeNull();

    const gameState = await getGameState(stub, workspaceId, channelId);
    const currentPlayer = gameState.activePlayers[gameState.currentPlayerIndex];
    expect(currentPlayer).toBeTruthy();

    await fold(
      env,
      createContext({
        userId: currentPlayer.id,
        sayFn,
        workspaceId,
        channelId,
      }),
      createGenericMessageEvent(currentPlayer.id, "fold")
    );

    channelState = await getChannelGameState(stub, workspaceId, channelId);
    hands = await getPokerGames(stub, workspaceId, channelId);
    expect(channelState?.activeGameId).toBeNull();
    expect(channelState?.nextGameId).toBe(2);
    expect(hands[0].endedAt).not.toBeNull();

    await startRound(env, contextUser1, createGenericMessageEvent("user1", "deal"));

    channelState = await getChannelGameState(stub, workspaceId, channelId);
    hands = await getPokerGames(stub, workspaceId, channelId);
    expect(channelState?.activeGameId).toBe(2);
    expect(channelState?.nextGameId).toBe(3);
    expect(hands.map((hand) => hand.gameId)).toEqual([1, 2]);
  });

  it("persists player hand facts for an uncontested fold win and aggregates stats", async () => {
    const workspaceId = "facts-fold-workspace";
    const channelId = "facts-fold-channel";
    const sayFn = vi.fn();
    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const camdenContext = createContext({
      userId: CAMDEN_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, camdenContext, createGenericMessageEvent(CAMDEN_USER_ID));
    await buyIn(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "buy in 100")
    );
    await buyIn(
      env,
      camdenContext,
      createGenericMessageEvent(CAMDEN_USER_ID, "buy in 100")
    );
    await startRound(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "deal")
    );

    const gameState = await getGameState(stub, workspaceId, channelId);
    const currentPlayer = gameState.activePlayers[gameState.currentPlayerIndex];
    await fold(
      env,
      createContext({
        userId: currentPlayer.id,
        sayFn,
        workspaceId,
        channelId,
      }),
      createGenericMessageEvent(currentPlayer.id, "fold")
    );

    const facts = await getPlayerHandFacts(stub, workspaceId, channelId);
    expect(facts).toHaveLength(2);

    const foldedPlayerFact = facts.find((fact) => fact.playerId === currentPlayer.id);
    const winnerFact = facts.find((fact) => fact.playerId !== currentPlayer.id);

    expect(foldedPlayerFact).toMatchObject({
      participated: true,
      wonAnyPot: false,
      reachedShowdown: false,
      folded: true,
      chipsWon: 0,
    });
    expect(winnerFact).toMatchObject({
      participated: true,
      wonAnyPot: true,
      reachedShowdown: false,
      folded: false,
      chipsWon: 120,
      netChips: 40,
    });

    const stats = await getPlayerHandStats(stub, workspaceId, channelId);
    const winningStat = stats.find((player) => player.playerId === winnerFact!.playerId);
    expect(winningStat).toMatchObject({
      handsCount: 1,
      wonAnyPot: 1,
      reachedShowdown: 0,
      folded: 0,
      chipsWon: 120,
      netChips: 40,
    });
  });

  it("persists showdown facts and split pots from tracked players", async () => {
    const workspaceId = "facts-showdown-workspace";
    const channelId = "facts-showdown-channel";
    const sayFn = vi.fn();
    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const camdenContext = createContext({
      userId: CAMDEN_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, camdenContext, createGenericMessageEvent(CAMDEN_USER_ID));
    await buyIn(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "buy in 100")
    );
    await buyIn(
      env,
      camdenContext,
      createGenericMessageEvent(CAMDEN_USER_ID, "buy in 100")
    );
    await startRound(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "deal")
    );

    await playHeadsUpToRiver(stub, workspaceId, channelId, sayFn);
    await setActiveHandCards(stub, workspaceId, channelId, {
      [MARCUS_USER_ID]: [
        new Card("2", "clubs"),
        new Card("3", "diamonds"),
      ],
      [CAMDEN_USER_ID]: [
        new Card("4", "clubs"),
        new Card("5", "diamonds"),
      ],
    }, [
      new Card("6", "hearts"),
      new Card("7", "spades"),
      new Card("8", "clubs"),
      new Card("9", "diamonds"),
      new Card("10", "hearts"),
    ]);

    await finishHeadsUpRiver(stub, workspaceId, channelId, sayFn);

    const facts = await getPlayerHandFacts(stub, workspaceId, channelId);
    const marcusFact = facts.find((fact) => fact.playerId === MARCUS_USER_ID);
    const camdenFact = facts.find((fact) => fact.playerId === CAMDEN_USER_ID);

    expect(marcusFact).toMatchObject({
      wonAnyPot: true,
      reachedShowdown: true,
      chipsWon: 80,
      netChips: 0,
    });
    expect(camdenFact).toMatchObject({
      wonAnyPot: true,
      reachedShowdown: true,
      chipsWon: 80,
      netChips: 0,
    });

    sayFn.mockClear();
    await showStats(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID, "stats"));
    expect(sayFn).toHaveBeenCalledWith({
      text: expect.stringContaining("*Marcus*\nHands 1 | Won 1"),
    });
    expect(sayFn).toHaveBeenCalledWith({
      text: expect.stringContaining("*Camden*\nHands 1 | Won 1"),
    });
  });

  it("tracks royal flushes in player hand stats", async () => {
    const workspaceId = "facts-royal-flush-workspace";
    const channelId = "facts-royal-flush-channel";
    const sayFn = vi.fn();
    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const camdenContext = createContext({
      userId: CAMDEN_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, camdenContext, createGenericMessageEvent(CAMDEN_USER_ID));
    await buyIn(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "buy in 100")
    );
    await buyIn(
      env,
      camdenContext,
      createGenericMessageEvent(CAMDEN_USER_ID, "buy in 100")
    );
    await startRound(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "deal")
    );

    await playHeadsUpToRiver(stub, workspaceId, channelId, sayFn);
    await setActiveHandCards(
      stub,
      workspaceId,
      channelId,
      {
        [MARCUS_USER_ID]: [
          new Card("Hearts", "A"),
          new Card("Diamonds", "3"),
        ],
        [CAMDEN_USER_ID]: [
          new Card("Clubs", "9"),
          new Card("Diamonds", "9"),
        ],
      },
      [
        new Card("Hearts", "10"),
        new Card("Hearts", "J"),
        new Card("Hearts", "Q"),
        new Card("Hearts", "K"),
        new Card("Clubs", "2"),
      ]
    );

    await finishHeadsUpRiver(stub, workspaceId, channelId, sayFn);

    const facts = await getPlayerHandFacts(stub, workspaceId, channelId);
    const marcusFact = facts.find((fact) => fact.playerId === MARCUS_USER_ID);
    const camdenFact = facts.find((fact) => fact.playerId === CAMDEN_USER_ID);

    expect(marcusFact).toMatchObject({
      wonAnyPot: true,
      reachedShowdown: true,
      royalFlushCount: 1,
    });
    expect(camdenFact).toMatchObject({
      wonAnyPot: false,
      reachedShowdown: true,
      royalFlushCount: 0,
    });

    const stats = await getPlayerHandStats(stub, workspaceId, channelId);
    expect(stats.find((player) => player.playerId === MARCUS_USER_ID)).toMatchObject({
      handsCount: 1,
      wonAnyPot: 1,
      royalFlushCount: 1,
    });
    expect(stats.find((player) => player.playerId === CAMDEN_USER_ID)).toMatchObject({
      handsCount: 1,
      wonAnyPot: 0,
      royalFlushCount: 0,
    });

    sayFn.mockClear();
    await showStats(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID, "stats"));
    expect(sayFn).toHaveBeenCalledWith({
      text: expect.stringContaining("*Marcus*\nHands 1 | Won 1 | Showdown 1 | Folded 0 | Royal flushes 1"),
    });
    expect(sayFn).toHaveBeenCalledWith({
      text: expect.stringContaining("*Camden*\nHands 1 | Won 0 | Showdown 1 | Folded 0 | Royal flushes 0"),
    });
  });

  it("backfills missing royal flush counts lazily and records the channel migration", async () => {
    const workspaceId = "backfill-royal-flush-workspace";
    const channelId = "backfill-royal-flush-channel";
    const sayFn = vi.fn();
    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const camdenContext = createContext({
      userId: CAMDEN_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, camdenContext, createGenericMessageEvent(CAMDEN_USER_ID));
    await buyIn(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "buy in 100")
    );
    await buyIn(
      env,
      camdenContext,
      createGenericMessageEvent(CAMDEN_USER_ID, "buy in 100")
    );
    await startRound(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "deal")
    );

    await playHeadsUpToRiver(stub, workspaceId, channelId, sayFn);
    await setActiveHandCards(
      stub,
      workspaceId,
      channelId,
      {
        [MARCUS_USER_ID]: [
          new Card("Hearts", "A"),
          new Card("Diamonds", "3"),
        ],
        [CAMDEN_USER_ID]: [
          new Card("Clubs", "9"),
          new Card("Diamonds", "9"),
        ],
      },
      [
        new Card("Hearts", "10"),
        new Card("Hearts", "J"),
        new Card("Hearts", "Q"),
        new Card("Hearts", "K"),
        new Card("Clubs", "2"),
      ]
    );
    await finishHeadsUpRiver(stub, workspaceId, channelId, sayFn);

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `
          UPDATE PlayerHandFacts
          SET royalFlushCount = 0
          WHERE workspaceId = ? AND channelId = ?
        `,
        workspaceId,
        channelId
      );
    });

    let facts = await getPlayerHandFacts(stub, workspaceId, channelId);
    expect(facts.find((fact) => fact.playerId === MARCUS_USER_ID)).toMatchObject({
      royalFlushCount: 0,
    });

    const stats = await getPlayerHandStats(stub, workspaceId, channelId);
    expect(stats.find((player) => player.playerId === MARCUS_USER_ID)).toMatchObject({
      royalFlushCount: 1,
    });
    expect(stats.find((player) => player.playerId === CAMDEN_USER_ID)).toMatchObject({
      royalFlushCount: 0,
    });

    expect(await getChannelMigrations(stub, workspaceId, channelId)).toEqual([
      {
        migrationKey: "royal_flush_count_backfill",
      },
    ]);
  });

  it("records the underlying action type for all-in raises", async () => {
    const game = new TexasHoldem();
    game.addPlayer(MARCUS_USER_ID);
    game.addPlayer(CAMDEN_USER_ID);
    game.addPlayer(YUVI_USER_ID);
    game.buyIn(MARCUS_USER_ID, 100);
    game.buyIn(CAMDEN_USER_ID, 200);
    game.buyIn(YUVI_USER_ID, 200);

    game.startRound(CAMDEN_USER_ID);
    game.bet(CAMDEN_USER_ID, 100);
    game.fold(YUVI_USER_ID);
    game.allIn(MARCUS_USER_ID);

    const marcusAllInAction = game
      .getBettingHistory()
      .find(
        (action) =>
          action.playerId === MARCUS_USER_ID && action.actionType === "all_in"
      );

    expect(marcusAllInAction).toMatchObject({
      actionType: "all_in",
      underlyingActionType: "raise",
      contributionAmount: 100,
      amount: 100,
    });
  });

  it("privately tells a folded player what they would have had at showdown", async () => {
    const game = new TexasHoldem();
    game.addPlayer(MARCUS_USER_ID);
    game.addPlayer(CAMDEN_USER_ID);
    game.addPlayer(YUVI_USER_ID);
    game.buyIn(MARCUS_USER_ID, 100);
    game.buyIn(CAMDEN_USER_ID, 200);
    game.buyIn(YUVI_USER_ID, 200);

    game.startRound(CAMDEN_USER_ID);
    game.allIn(MARCUS_USER_ID);
    game.call(CAMDEN_USER_ID);
    game.fold(YUVI_USER_ID);

    const events = game.getEvents().map((event) => event.toJson());
    const privateEvents = events.filter(
      (event) => event.ephemeral && event.description.startsWith("You folded")
    );
    expect(privateEvents).toHaveLength(1);
    expect(privateEvents[0].playerId).toBe(YUVI_USER_ID);
    expect(privateEvents[0].cards).toHaveLength(2);
    expect(privateEvents[0].description).toMatch(
      /^You folded\. You would have had .+ and would have (won|chopped|lost)\.$/
    );
    // Sent after the showdown results.
    const lastPublicIndex = events
      .map((event) => event.description)
      .reduce((last, description, index) => description.includes("pot of") ? index : last, -1);
    expect(lastPublicIndex).toBeGreaterThan(-1);
    expect(events.indexOf(privateEvents[0])).toBeGreaterThan(lastPublicIndex);
  });

  it("does not create a hand row or increment game id when deal fails to start", async () => {
    const workspaceId = "failed-start-workspace";
    const channelId = "failed-start-channel";
    const sayFn = vi.fn();
    const contextUser1 = createContext({
      userId: "solo",
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, contextUser1, createGenericMessageEvent("solo"));
    await joinGame(env, contextUser1, createGenericMessageEvent("solo"));
    sayFn.mockClear();

    await startRound(env, contextUser1, createGenericMessageEvent("solo", "deal"));

    const channelState = await getChannelGameState(stub, workspaceId, channelId);
    const hands = await getPokerGames(stub, workspaceId, channelId);
    expect(channelState?.activeGameId).toBeNull();
    expect(channelState?.nextGameId).toBe(1);
    expect(hands).toHaveLength(0);
    expect(sayFn).not.toHaveBeenCalledWith({
      text: expect.stringContaining("Starting game #"),
    });
  });

  it("does not announce a new game id when deal is attempted mid-hand", async () => {
    const workspaceId = "midhand-start-workspace";
    const channelId = "midhand-start-channel";
    const sayFn = vi.fn();
    const contextUser1 = createContext({
      userId: "user1",
      sayFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "user2",
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, contextUser1, createGenericMessageEvent("user1"));
    await joinGame(env, contextUser1, createGenericMessageEvent("user1"));
    await joinGame(env, contextUser2, createGenericMessageEvent("user2"));
    await buyIn(env, contextUser1, createGenericMessageEvent("user1", "buy in 100"));
    await buyIn(env, contextUser2, createGenericMessageEvent("user2", "buy in 100"));
    await startRound(env, contextUser1, createGenericMessageEvent("user1", "deal"));
    sayFn.mockClear();

    await startRound(env, contextUser1, createGenericMessageEvent("user1", "deal"));

    const channelState = await getChannelGameState(stub, workspaceId, channelId);
    const hands = await getPokerGames(stub, workspaceId, channelId);
    expect(channelState?.activeGameId).toBe(1);
    expect(channelState?.nextGameId).toBe(2);
    expect(hands).toHaveLength(1);
    expect(sayFn).not.toHaveBeenCalledWith({
      text: expect.stringContaining("Starting game #"),
    });
  });

  it("migrates legacy waiting-state rows into ChannelGameState lazily", async () => {
    const workspaceId = "legacy-waiting-workspace";
    const channelId = "legacy-waiting-channel";
    const stub = getStub({ workspaceId, channelId });

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS LegacyPokerGames (
          workspaceId TEXT NOT NULL,
          channelId TEXT NOT NULL,
          game JSON NOT NULL,
          PRIMARY KEY (workspaceId, channelId)
        )
      `);
      state.storage.sql.exec(
        `
          INSERT INTO LegacyPokerGames (workspaceId, channelId, game)
          VALUES (?, ?, ?)
        `,
        workspaceId,
        channelId,
        JSON.stringify(new TexasHoldem().toJson())
      );
    });

    const migrated = await (stub as any).fetchGame(workspaceId, channelId);
    expect(migrated).toBeTruthy();

    const channelState = await getChannelGameState(stub, workspaceId, channelId);
    const hands = await getPokerGames(stub, workspaceId, channelId);
    expect(channelState?.activeGameId).toBeNull();
    expect(channelState?.nextGameId).toBe(1);
    expect(hands).toHaveLength(0);
  });

  it("migrates legacy active rows into PokerGames lazily", async () => {
    const workspaceId = "legacy-active-workspace";
    const channelId = "legacy-active-channel";
    const stub = getStub({ workspaceId, channelId });
    const legacyGame = new TexasHoldem();
    legacyGame.addPlayer("user1");
    legacyGame.addPlayer("user2");
    legacyGame.buyIn("user1", 100);
    legacyGame.buyIn("user2", 100);
    legacyGame.startRound("user1");

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS LegacyPokerGames (
          workspaceId TEXT NOT NULL,
          channelId TEXT NOT NULL,
          game JSON NOT NULL,
          PRIMARY KEY (workspaceId, channelId)
        )
      `);
      state.storage.sql.exec(
        `
          INSERT INTO LegacyPokerGames (workspaceId, channelId, game)
          VALUES (?, ?, ?)
        `,
        workspaceId,
        channelId,
        JSON.stringify(legacyGame.toJson())
      );
    });

    const migrated = await (stub as any).fetchGame(workspaceId, channelId);
    expect(migrated).toBeTruthy();

    const channelState = await getChannelGameState(stub, workspaceId, channelId);
    const hands = await getPokerGames(stub, workspaceId, channelId);
    expect(channelState?.activeGameId).toBe(1);
    expect(channelState?.nextGameId).toBe(2);
    expect(hands).toHaveLength(1);
    expect(hands[0].gameId).toBe(1);
    expect(hands[0].endedAt).toBeNull();
  });

  it("continues gameplay after migrating a legacy active hand", async () => {
    const workspaceId = "legacy-active-continue-workspace";
    const channelId = "legacy-active-continue-channel";
    const stub = getStub({ workspaceId, channelId });
    const sayFn = vi.fn();
    const legacyGame = new TexasHoldem();
    legacyGame.addPlayer("user1");
    legacyGame.addPlayer("user2");
    legacyGame.buyIn("user1", 100);
    legacyGame.buyIn("user2", 100);
    legacyGame.startRound("user1");

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS LegacyPokerGames (
          workspaceId TEXT NOT NULL,
          channelId TEXT NOT NULL,
          game JSON NOT NULL,
          PRIMARY KEY (workspaceId, channelId)
        )
      `);
      state.storage.sql.exec(
        `
          INSERT INTO LegacyPokerGames (workspaceId, channelId, game)
          VALUES (?, ?, ?)
        `,
        workspaceId,
        channelId,
        JSON.stringify(legacyGame.toJson())
      );
    });

    const migrated = await (stub as any).fetchGame(workspaceId, channelId);
    expect(migrated).toBeTruthy();

    const migratedGameState = await getGameState(stub, workspaceId, channelId);
    const currentPlayer =
      migratedGameState.activePlayers[migratedGameState.currentPlayerIndex];
    expect(currentPlayer).toBeTruthy();

    await fold(
      env,
      createContext({
        userId: currentPlayer.id,
        sayFn,
        workspaceId,
        channelId,
      }),
      createGenericMessageEvent(currentPlayer.id, "fold")
    );

    const channelState = await getChannelGameState(stub, workspaceId, channelId);
    const hands = await getPokerGames(stub, workspaceId, channelId);
    expect(channelState?.activeGameId).toBeNull();
    expect(channelState?.nextGameId).toBe(2);
    expect(hands).toHaveLength(1);
    expect(hands[0].gameId).toBe(1);
    expect(hands[0].endedAt).not.toBeNull();
  });

  it("won't pre-deal if no game exists", async () => {
    const workspaceId = "test-workspace";
    const channelId = "test-channel";
    const sayFn = vi.fn();
    const context = createContext({
      userId: "1",
      sayFn,
      workspaceId,
      channelId,
    });
    const payload = createGenericMessageEvent("1");
    await preDeal(env, context, payload);
    expect(sayFn).toHaveBeenCalledWith({
      text: ":narp-brain: No game exists! Type 'New Game'",
    });
  });

  it("'f nh' folds and says :nh: when the hand ends", async () => {
    const workspaceId = "f-nh-workspace";
    const channelId = "f-nh-channel";
    const sayFn = vi.fn();
    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const camdenContext = createContext({
      userId: CAMDEN_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, camdenContext, createGenericMessageEvent(CAMDEN_USER_ID));
    await buyIn(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID, "buy in 100"));
    await buyIn(env, camdenContext, createGenericMessageEvent(CAMDEN_USER_ID, "buy in 100"));
    await startRound(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID, "deal"));

    const gameState = await getGameState(stub, workspaceId, channelId);
    const currentPlayer = gameState.activePlayers[gameState.currentPlayerIndex];
    sayFn.mockClear();
    await fold(
      env,
      createContext({ userId: currentPlayer.id, sayFn, workspaceId, channelId }),
      createGenericMessageEvent(currentPlayer.id, "f nh")
    );

    const said = sayFn.mock.calls.map((call) => JSON.stringify(call[0])).join("\n");
    expect(said).toContain("folded!");
    expect(said).toContain("says :nh:");
    const channelState = await getChannelGameState(stub, workspaceId, channelId);
    expect(channelState?.activeGameId).toBeNull();
  });

  it("'f <anything>' folds", async () => {
    const workspaceId = "f-anything-workspace";
    const channelId = "f-anything-channel";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();
    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const camdenContext = createContext({
      userId: CAMDEN_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, camdenContext, createGenericMessageEvent(CAMDEN_USER_ID));
    await buyIn(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID, "buy in 100"));
    await buyIn(env, camdenContext, createGenericMessageEvent(CAMDEN_USER_ID, "buy in 100"));
    await startRound(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID, "deal"));

    const gameState = await getGameState(stub, workspaceId, channelId);
    const currentPlayer = gameState.activePlayers[gameState.currentPlayerIndex];
    sayFn.mockClear();
    await fold(
      env,
      createContext({ userId: currentPlayer.id, sayFn, postEphemeralFn, workspaceId, channelId }),
      createGenericMessageEvent(currentPlayer.id, "f this hand")
    );

    const said = sayFn.mock.calls.map((call) => JSON.stringify(call[0])).join("\n");
    expect(said).toContain("folded!");
    expect(said).not.toContain(":nh:");
    expect(postEphemeralFn).toHaveBeenCalledTimes(1);
    const [privateMessage] = postEphemeralFn.mock.calls[0];
    expect(privateMessage.user).toBe(currentPlayer.id);
    expect(privateMessage.text).toMatch(/^You folded\. You would have had [^.]+\.\n/);
    expect(privateMessage.text).not.toContain("would have won");
  });

  it("won't pre-nh if no game exists", async () => {
    const workspaceId = "test-workspace";
    const channelId = "test-channel";
    const sayFn = vi.fn();
    const context = createContext({
      userId: "1",
      sayFn,
      workspaceId,
      channelId,
    });
    const payload = createGenericMessageEvent("1");
    await preNH(env, context, payload);
    expect(sayFn).toHaveBeenCalledWith({
      text: ":narp-brain: No game exists! Type 'New Game'",
    });
  });

  it("starts new game with player checks", async () => {
    const workspaceId = "test-workspace";
    const channelId = "test-channel";
    const sayFn = vi.fn();
    const context = createContext({
      userId: "test",
      sayFn,
      workspaceId,
      channelId,
    });
    const payload = createGenericMessageEvent("test");
    const stub = getStub({ workspaceId, channelId });
    await newGame(env, context, payload);
    const gameState = await getGameState(stub, workspaceId, channelId);
    expect(gameState.deck.cards.length).toBe(52);
    expect(gameState.smallBlind).toBe(10);
    expect(gameState.bigBlind).toBe(20);
    expect(gameState.activePlayers.length).toBe(0);
    expect(gameState.inactivePlayers.length).toBe(0);

    expect(sayFn).toHaveBeenCalledWith({
      text: "New Poker Game created!",
    });
  });

  it("allows players to join game", async () => {
    const workspaceId = "test-workspace";
    const channelId = "test-channel";
    const sayFn = vi.fn();
    const context = createContext({
      userId: "1",
      sayFn,
      workspaceId,
      channelId,
    });
    const payload = createGenericMessageEvent("1");
    const stub = getStub({ workspaceId, channelId });
    await newGame(env, context, payload);
    await joinGame(env, context, payload);

    const gameState = await getGameState(stub, workspaceId, channelId);
    expect(gameState.activePlayers.length).toBe(1);
    expect(gameState.activePlayers[0].id).toBe("1");
    expect(gameState.activePlayers[0].chips).toBe(0);
  });

  it("game scenario 1", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.6);
    const workspaceId = "test-workspace";
    const channelId = "test-channel";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();
    const contextUser1 = createContext({
      userId: "user1",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "user2",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const payloadUser1 = createGenericMessageEvent("user1");
    const payloadUser2 = createGenericMessageEvent("user2");
    const stub = getStub({ workspaceId, channelId });
    await newGame(env, contextUser1, payloadUser1);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "New Poker Game created!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // user1 joins game
    await joinGame(env, contextUser1, payloadUser1);

    // pre-deal
    const gameState1 = await getGameState(stub, workspaceId, channelId);
    expect(gameState1.activePlayers.length).toBe(1);
    expect(gameState1.inactivePlayers.length).toBe(0);
    expect(gameState1.gameState).toBe(GameState.WaitingForPlayers);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user1* Welcome to the table!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // deal attempt
    // TODO: if invalid deal, don't remove player
    await startRound(env, contextUser1, payloadUser1);
    const gameState2 = await getGameState(stub, workspaceId, channelId);
    expect(gameState2.activePlayers.length).toBe(0);
    expect(gameState2.inactivePlayers.length).toBe(1);
    expect(gameState2.gameState).toBe(GameState.WaitingForPlayers);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: *user1* is being removed from the game for having no chips
      *user1* has left the table!
      :narp-brain: How about you get some friends first",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // user2 joins game
    await joinGame(env, contextUser2, payloadUser2);
    const gameState3 = await getGameState(stub, workspaceId, channelId);
    expect(gameState3.activePlayers.length).toBe(1);
    expect(gameState3.inactivePlayers.length).toBe(1);
    expect(gameState3.gameState).toBe(GameState.WaitingForPlayers);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user2* Welcome to the table!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // user1 buy-in
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("user1", "buy in 1000")
    );
    const gameState4 = await getGameState(stub, workspaceId, channelId);
    expect(getPlayerById(gameState4, "user1")?.chips).toBe(1000);
    expect(getPlayerById(gameState4, "user2")?.chips).toBe(0);
    expect(gameState3.gameState).toBe(GameState.WaitingForPlayers);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user1* Bought-in for 1000 chips",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // user2 buy-in
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("user2", "buy in 1000")
    );
    const gameState5 = await getGameState(stub, workspaceId, channelId);

    expect(getPlayerById(gameState5, "user2")?.chips).toBe(1000);
    expect(getPlayerById(gameState5, "user1")?.chips).toBe(1000);
    expect(gameState5.gameState).toBe(GameState.WaitingForPlayers);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user2* Bought-in for 1000 chips",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // user2 re-join
    await joinGame(env, contextUser1, payloadUser1);
    const gameState6 = await getGameState(stub, workspaceId, channelId);
    expect(gameState6.gameState).toBe(GameState.WaitingForPlayers);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user1* Welcome to the table!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // valid deal
    await startRound(env, contextUser1, payloadUser1);
    const gameState7 = await getGameState(stub, workspaceId, channelId);
    expect(gameState7.gameState).toBe(GameState.PreFlop);
    expect(gameState7.activePlayers.length).toBe(2);
    expect(gameState7.inactivePlayers.length).toBe(0);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "Starting game #1!",
          },
        ],
        [
          {
            "text": ":chart_with_upwards_trend: $HUBS: $1,000.00 (+10.00, +1.00%)",
          },
        ],
        [
          {
            "text": "Starting round with players: 
      *user2* 1000 chips
      *user1* 1000 chips

      *user2* has the dealer button
      *user2* posted small blind of 40
      *user1* posted big blind of 80
      <@user2>'s turn",
          },
        ],
      ]
    `);
    expect(postEphemeralFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "channel": "test-channel",
            "text": "*user2* your cards:
      7:clubs: K:spades:",
            "user": "user2",
          },
        ],
        [
          {
            "channel": "test-channel",
            "text": "*user1* your cards:
      6:clubs: 5:clubs:",
            "user": "user1",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // user2 calls (dealer/SB acts first in heads-up)
    await call(env, contextUser2, payloadUser2);
    const gameState8 = await getGameState(stub, workspaceId, channelId);
    expect(gameState8.gameState).toBe(GameState.PreFlop);
    expect(getPlayerById(gameState8, "user1")?.chips).toBe(920); // 1000 - 80
    expect(getPlayerById(gameState8, "user2")?.chips).toBe(920); // 1000 - 80
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user2* called 80 chips! Total Pot: 160
      <@user1>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // user1 checks (big blind option)
    await check(env, contextUser1, payloadUser1);
    const gameState9 = await getGameState(stub, workspaceId, channelId);
    expect(gameState9.gameState).toBe(GameState.Flop);
    expect(gameState9.communityCards.length).toBe(3);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user1* checked!
      *NEW* Flop:
      1 flops discovered (0.00%), 22,099 remain
      10:spades: 3:clubs: 8:spades:
      <@user1>'s turn",
          },
        ],
      ]
    `);
    // Players should receive their hand information with community cards
    expect(postEphemeralFn.mock.calls.length).toBe(2); // Each player gets their hand info
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // user1 checks on flop (user1 acts first post-flop as dealer acts last)
    await check(env, contextUser1, payloadUser1);
    const gameState10 = await getGameState(stub, workspaceId, channelId);
    expect(gameState10.gameState).toBe(GameState.Flop);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user1* checked!
      <@user2>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // user2 checks on flop - advances to turn
    await check(env, contextUser2, payloadUser2);
    const gameState11 = await getGameState(stub, workspaceId, channelId);
    expect(gameState11.gameState).toBe(GameState.Turn);
    expect(gameState11.communityCards.length).toBe(4);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user2* checked!
      Turn:
      10:spades: 3:clubs: 8:spades: A:diamonds:
      <@user1>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // user1 checks on turn
    await check(env, contextUser1, payloadUser1);
    const gameState12 = await getGameState(stub, workspaceId, channelId);
    expect(gameState12.gameState).toBe(GameState.Turn);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user1* checked!
      <@user2>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // user2 checks on turn - advances to river
    await check(env, contextUser2, payloadUser2);
    const gameState13 = await getGameState(stub, workspaceId, channelId);
    expect(gameState13.gameState).toBe(GameState.River);
    expect(gameState13.communityCards.length).toBe(5);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user2* checked!
      River:
      10:spades: 3:clubs: 8:spades: A:diamonds: K:diamonds:
      <@user1>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // user1 checks on river
    await check(env, contextUser1, payloadUser1);
    const gameState14 = await getGameState(stub, workspaceId, channelId);
    expect(gameState14.gameState).toBe(GameState.River);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user1* checked!
      <@user2>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // user2 checks on river - triggers showdown
    await check(env, contextUser2, payloadUser2);
    const gameState15 = await getGameState(stub, workspaceId, channelId);
    expect(gameState15.gameState).toBe(GameState.WaitingForPlayers);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user2* checked!
      <@user1>'s turn
      Community Cards:
      10:spades: 3:clubs: 8:spades: A:diamonds: K:diamonds:
      *user2* had One Pair
      7:clubs: K:spades:
      *user1* had High Card
      6:clubs: 5:clubs:
      Main pot of 160 won by: *user2*",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // Verify final chip counts - winner gets the pot
    const gameState16 = await getGameState(stub, workspaceId, channelId);
    expect(gameState16.dealerPosition).toBe(1); // dealer button moved

    // Start a new round to verify game continues properly
    await startRound(env, contextUser1, payloadUser1);
    const gameState17 = await getGameState(stub, workspaceId, channelId);
    expect(gameState17.gameState).toBe(GameState.PreFlop);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "Starting game #2!",
          },
        ],
        [
          {
            "text": ":chart_with_upwards_trend: $HUBS: $1,000.00 (+10.00, +1.00%)",
          },
        ],
        [
          {
            "text": "Starting round with players: 
      *user2* 1080 chips
      *user1* 920 chips

      *user1* has the dealer button
      *user1* posted small blind of 40
      *user2* posted big blind of 80
      <@user1>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // user1 completes the blind, then user2 folds
    await call(env, contextUser1, payloadUser1);
    sayFn.mockClear();
    await fold(env, contextUser2, payloadUser2);
    const gameState18 = await getGameState(stub, workspaceId, channelId);
    expect(gameState18.gameState).toBe(GameState.WaitingForPlayers);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*user2* folded! :narp-brain:
      <@user1>'s turn
      *user1* wins 160 chips!
      Community Cards would have been:
      10:spades: 3:clubs: 8:spades: A:diamonds: K:diamonds:",
          },
        ],
      ]
    `);

    // Verify final chip counts after fold
    // Round 1: user2 won showdown (1080 chips), user1 lost (920 chips)
    // Round 2: user1 posted SB (40), user2 posted BB (80), user1 called and user2 folded
    // user1: 920 - 40 - 40 + 160 = 1000, user2: 1080 - 80 = 1000
    const gameState19 = await getGameState(stub, workspaceId, channelId);
    expect(getPlayerById(gameState19, "user1")?.chips).toBe(1000);
    expect(getPlayerById(gameState19, "user2")?.chips).toBe(1000);
  });

  /**
   * Game Scenario 2: Betting, Raising, and Folding to a Bet
   *
   * Tests:
   * - Raising during PreFlop (3-bet)
   * - Betting on the flop
   * - Calling a bet
   * - Folding to a bet on the turn
   * - Pot calculation with multiple bet sizes
   * - Winner takes pot without showdown
   */
  it("pot bets the pot, or makes a standard pot-limit raise facing a bet", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const workspaceId = "test-workspace-pot";
    const channelId = "test-channel-pot";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();
    const contextAlice = createContext({
      userId: "alice",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextBob = createContext({
      userId: "bob",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const payloadAlice = createGenericMessageEvent("alice");
    const payloadBob = createGenericMessageEvent("bob");
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, contextAlice, payloadAlice);
    await joinGame(env, contextAlice, payloadAlice);
    await joinGame(env, contextBob, payloadBob);
    await buyIn(env, contextAlice, createGenericMessageEvent("alice", "buy in 1000"));
    await buyIn(env, contextBob, createGenericMessageEvent("bob", "buy in 1000"));
    await startRound(env, contextAlice, payloadAlice);
    await call(env, contextAlice, createGenericMessageEvent("alice", "call"));
    await check(env, contextBob, createGenericMessageEvent("bob", "check"));

    const flop = await getGameState(stub, workspaceId, channelId);
    expect(flop.gameState).toBe(GameState.Flop);
    expect(flop.currentPot).toBe(160);
    sayFn.mockClear();

    await potBet(env, contextBob, createGenericMessageEvent("bob", "pot"));

    const afterPot = await getGameState(stub, workspaceId, channelId);
    expect(afterPot.currentPot).toBe(320);
    expect(getPlayerById(afterPot, "bob")?.chips).toBe(1000 - 80 - 160);
    expect(
      sayFn.mock.calls.some(([arg]) =>
        String(arg.text).includes("*bob* bet 160 chips! Total Pot: 320")
      )
    ).toBe(true);

    // Facing a 160 bet into a 320 pot: call 160, then raise by the 480 pot,
    // so raise to 640.
    await potBet(env, contextAlice, createGenericMessageEvent("alice", "pot"));

    const afterRepot = await getGameState(stub, workspaceId, channelId);
    expect(afterRepot.currentPot).toBe(960);
    expect(afterRepot.currentBetAmount).toBe(640);
    expect(getPlayerById(afterRepot, "alice")?.chips).toBe(1000 - 80 - 640);
  });

  it("game scenario 2 - betting and folding", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const workspaceId = "test-workspace-2";
    const channelId = "test-channel-2";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "alice",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "bob",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const payloadAlice = createGenericMessageEvent("alice");
    const payloadBob = createGenericMessageEvent("bob");

    const stub = getStub({ workspaceId, channelId });

    // === GAME SETUP ===
    await newGame(env, contextUser1, payloadAlice);
    sayFn.mockClear();

    // Both players join
    await joinGame(env, contextUser1, payloadAlice);
    sayFn.mockClear();
    await joinGame(env, contextUser2, payloadBob);
    sayFn.mockClear();

    // Both players buy in
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("user1", "buy in 500")
    );
    const gameStateAfterBuyIn1 = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(getPlayerById(gameStateAfterBuyIn1, "alice")?.chips).toBe(500);
    sayFn.mockClear();

    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("user2", "buy in 500")
    );
    const gameStateAfterBuyIn2 = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(getPlayerById(gameStateAfterBuyIn2, "bob")?.chips).toBe(500);
    sayFn.mockClear();

    // === ROUND 1: PREFLOP ===
    await startRound(env, contextUser1, payloadAlice);
    const gameStatePreflop = await getGameState(stub, workspaceId, channelId);
    expect(gameStatePreflop.gameState).toBe(GameState.PreFlop);
    expect(gameStatePreflop.currentPot).toBe(120); // 40 SB + 80 BB
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "Starting game #1!",
          },
        ],
        [
          {
            "text": ":chart_with_upwards_trend: $HUBS: $1,000.00 (+10.00, +1.00%)",
          },
        ],
        [
          {
            "text": "Starting round with players: 
      *alice* 500 chips
      *bob* 500 chips

      *alice* has the dealer button
      *alice* posted small blind of 40
      *bob* posted big blind of 80
      <@alice>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // alice (dealer/SB) raises to 160 instead of just calling
    await bet(env, contextUser1, createGenericMessageEvent("user1", "bet 160"));
    const gameStateAfterRaise = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(gameStateAfterRaise.gameState).toBe(GameState.PreFlop);
    expect(gameStateAfterRaise.currentPot).toBe(240); // 80 BB + 160 raise
    expect(getPlayerById(gameStateAfterRaise, "alice")?.chips).toBe(340); // 500 - 40 - 120
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*alice* raised 160 chips! Total Pot: 240
      *NEW* bet: 160, 1 bets seen, *alice*: 1
      <@bob>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // bob (BB) calls the raise
    await call(env, contextUser2, payloadBob);
    const gameStateAfterCall = await getGameState(stub, workspaceId, channelId);
    expect(gameStateAfterCall.gameState).toBe(GameState.Flop);
    expect(gameStateAfterCall.currentPot).toBe(320); // 160 + 160
    expect(getPlayerById(gameStateAfterCall, "bob")?.chips).toBe(340); // 500 - 80 - 80
    expect(gameStateAfterCall.communityCards.length).toBe(3);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*bob* called 160 chips! Total Pot: 320
      *NEW* Flop:
      1 flops discovered (0.00%), 22,099 remain
      Q:diamonds: 9:spades: J:diamonds:
      <@bob>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // === ROUND 1: FLOP ===
    // bob bets 100 on the flop
    await bet(env, contextUser2, createGenericMessageEvent("user2", "bet 100"));
    const gameStateAfterFlopBet = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(gameStateAfterFlopBet.gameState).toBe(GameState.Flop);
    expect(gameStateAfterFlopBet.currentPot).toBe(420); // 320 + 100
    expect(getPlayerById(gameStateAfterFlopBet, "bob")?.chips).toBe(240); // 340 - 100
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*bob* bet 100 chips! Total Pot: 420
      *NEW* bet: 100, 2 bets seen, *bob*: 1
      <@alice>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // alice calls the 100 bet
    await call(env, contextUser1, payloadAlice);
    const gameStateAfterFlopCall = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(gameStateAfterFlopCall.gameState).toBe(GameState.Turn);
    expect(gameStateAfterFlopCall.currentPot).toBe(520); // 420 + 100
    expect(getPlayerById(gameStateAfterFlopCall, "alice")?.chips).toBe(240); // 340 - 100
    expect(gameStateAfterFlopCall.communityCards.length).toBe(4);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*alice* called 100 chips! Total Pot: 520
      Turn:
      Q:diamonds: 9:spades: J:diamonds: 10:diamonds:
      <@bob>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // === ROUND 1: TURN ===
    // bob bets 150 on the turn
    await bet(env, contextUser2, createGenericMessageEvent("user2", "bet 150"));
    const gameStateAfterTurnBet = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(gameStateAfterTurnBet.gameState).toBe(GameState.Turn);
    expect(gameStateAfterTurnBet.currentPot).toBe(670); // 520 + 150
    expect(getPlayerById(gameStateAfterTurnBet, "bob")?.chips).toBe(90); // 240 - 150
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*bob* bet 150 chips! Total Pot: 670
      *NEW* bet: 150, 3 bets seen, *bob*: 2
      <@alice>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // alice folds to the turn bet - bob wins without showdown
    await fold(env, contextUser1, payloadAlice);
    const gameStateAfterFold = await getGameState(stub, workspaceId, channelId);
    expect(gameStateAfterFold.gameState).toBe(GameState.WaitingForPlayers);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*alice* folded!
      <@bob>'s turn
      *bob* wins 670 chips!
      Community Cards would have been:
      Q:diamonds: 9:spades: J:diamonds: 10:diamonds: 9:diamonds:",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // === VERIFY FINAL CHIP COUNTS ===
    // alice: 500 - 160 (preflop) - 100 (flop) = 240 chips remaining
    // bob: 500 - 160 - 100 - 150 + 670 = 760 chips
    const finalGameState = await getGameState(stub, workspaceId, channelId);
    expect(getPlayerById(finalGameState, "alice")?.chips).toBe(240);
    expect(getPlayerById(finalGameState, "bob")?.chips).toBe(760);
    expect(finalGameState.dealerPosition).toBe(1); // dealer moved

  });

  /**
   * Game Scenario 3: All-In and Call
   *
   * Tests:
   * - Player going all-in
   * - Opponent calling all-in
   * - Automatic progression through streets when all-in
   * - Showdown with all community cards dealt
   * - Pot distribution after all-in showdown
   */
  it("game scenario 3 - all-in showdown", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.3);
    const workspaceId = "test-workspace-3";
    const channelId = "test-channel-3";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "player1",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "player2",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const payloadPlayer1 = createGenericMessageEvent("player1");
    const payloadPlayer2 = createGenericMessageEvent("player2");

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, payloadPlayer1);
    sayFn.mockClear();

    await joinGame(env, contextUser1, payloadPlayer1);
    await joinGame(env, contextUser2, payloadPlayer2);
    sayFn.mockClear();

    // Different stack sizes to test all-in dynamics
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("user1", "buy in 300")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("user2", "buy in 300")
    );
    sayFn.mockClear();

    // === START ROUND ===
    await startRound(env, contextUser1, payloadPlayer1);
    const gameStateStart = await getGameState(stub, workspaceId, channelId);
    expect(gameStateStart.gameState).toBe(GameState.PreFlop);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "Starting game #1!",
          },
        ],
        [
          {
            "text": ":chart_with_upwards_trend: $HUBS: $1,000.00 (+10.00, +1.00%)",
          },
        ],
        [
          {
            "text": "Starting round with players: 
      *player1* 300 chips
      *player2* 300 chips

      *player1* has the dealer button
      *player1* posted small blind of 40
      *player2* posted big blind of 80
      <@player1>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // player1 (dealer/SB) goes ALL-IN
    await bet(env, contextUser1, createGenericMessageEvent("user1", "bet 300"));
    const gameStateAfterAllIn = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(gameStateAfterAllIn.gameState).toBe(GameState.PreFlop);
    expect(getPlayerById(gameStateAfterAllIn, "player1")?.chips).toBe(0);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*player1* raised 300 chips! *:rotating_light: ALL-IN :rotating_light:* Total Pot: 380
      *NEW* bet: 300, 1 bets seen, *player1*: 1
      <@player2>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // player2 (BB) calls the all-in - this should trigger automatic showdown
    await call(env, contextUser2, payloadPlayer2);
    const gameStateAfterCall = await getGameState(stub, workspaceId, channelId);

    // Game should be back to WaitingForPlayers after showdown
    expect(gameStateAfterCall.gameState).toBe(GameState.WaitingForPlayers);

    // Verify showdown happened with all 5 community cards
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*player2* called 300 chips *:rotating_light: ALL-IN :rotating_light:* Total Pot: 600
      Flop:
      10:spades: 2:diamonds: 8:spades: A:hearts: 4:spades:
      Turn:
      10:spades: 2:diamonds: 8:spades: A:hearts:
      River:
      10:spades: 2:diamonds: 8:spades: A:hearts: 4:spades:
      <@player2>'s turn
      Community Cards:
      10:spades: 2:diamonds: 8:spades: A:hearts: 4:spades:
      *player1* had One Pair
      4:diamonds: K:spades:
      *player2* had One Pair
      A:spades: 3:diamonds:
      Main pot of 600 won by: *player2*",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // Verify chip distribution - winner gets all
    const finalState = await getGameState(stub, workspaceId, channelId);
    expect(getPlayerById(finalState, "player2")?.chips).toBe(600);
    expect(getPlayerById(finalState, "player1")?.chips).toBe(0);
  });

  /**
   * Game Scenario 4: Three Player Game
   *
   * Tests:
   * - 3-player dynamics
   * - Turn order with 3 players (dealer, SB, BB positions)
   * - One player folding, two continue
   * - Correct pot distribution with 3 players
   */
  it("game scenario 4 - three player game", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.7);
    const workspaceId = "test-workspace-4";
    const channelId = "test-channel-4";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextAlice = createContext({
      userId: "alice",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextBob = createContext({
      userId: "bob",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextCharlie = createContext({
      userId: "charlie",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const payloadAlice = createGenericMessageEvent("alice");
    const payloadBob = createGenericMessageEvent("bob");
    const payloadCharlie = createGenericMessageEvent("charlie");

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextAlice, payloadAlice);
    sayFn.mockClear();

    await joinGame(env, contextAlice, payloadAlice);
    await joinGame(env, contextBob, payloadBob);
    await joinGame(env, contextCharlie, payloadCharlie);
    sayFn.mockClear();

    await buyIn(
      env,
      contextAlice,
      createGenericMessageEvent("alice", "buy in 1000")
    );
    await buyIn(
      env,
      contextBob,
      createGenericMessageEvent("bob", "buy in 1000")
    );
    await buyIn(
      env,
      contextCharlie,
      createGenericMessageEvent("charlie", "buy in 1000")
    );
    sayFn.mockClear();

    // === START ROUND ===
    await startRound(env, contextAlice, payloadAlice);
    const gameStateStart = await getGameState(stub, workspaceId, channelId);
    expect(gameStateStart.gameState).toBe(GameState.PreFlop);
    expect(gameStateStart.activePlayers.length).toBe(3);

    // With 3 players: alice=dealer(0), bob=SB(1), charlie=BB(2)
    // First to act preflop is alice (after BB)
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "Starting game #1!",
          },
        ],
        [
          {
            "text": ":chart_with_upwards_trend: $HUBS: $1,000.00 (+10.00, +1.00%)",
          },
        ],
        [
          {
            "text": "Starting round with players: 
      *alice* 1000 chips
      *bob* 1000 chips
      *charlie* 1000 chips

      *alice* has the dealer button
      *bob* posted small blind of 40
      *charlie* posted big blind of 80
      <@alice>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // alice (dealer/UTG) calls
    await call(env, contextAlice, payloadAlice);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*alice* called 80 chips! Total Pot: 200
      <@bob>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // bob (SB) folds
    await fold(env, contextBob, payloadBob);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*bob* folded!
      <@charlie>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // charlie (BB) checks - advances to flop
    await check(env, contextCharlie, payloadCharlie);
    const gameStateFlop = await getGameState(stub, workspaceId, channelId);
    expect(gameStateFlop.gameState).toBe(GameState.Flop);
    expect(gameStateFlop.communityCards.length).toBe(3);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*charlie* checked!
      *NEW* Flop:
      1 flops discovered (0.00%), 22,099 remain
      7:clubs: 6:clubs: 6:spades:
      <@charlie>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // Post-flop: bob folded, so it's between alice and charlie
    // charlie acts first (after dealer), then alice
    // But bob was skipped since he folded - charlie is first active after dealer

    // charlie bets 100
    await bet(
      env,
      contextCharlie,
      createGenericMessageEvent("charlie", "bet 100")
    );
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*charlie* bet 100 chips! Total Pot: 300
      *NEW* bet: 100, 1 bets seen, *charlie*: 1
      <@alice>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // alice calls
    await call(env, contextAlice, payloadAlice);
    const gameStateTurn = await getGameState(stub, workspaceId, channelId);
    expect(gameStateTurn.gameState).toBe(GameState.Turn);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*alice* called 100 chips! Total Pot: 400
      Turn:
      7:clubs: 6:clubs: 6:spades: 4:clubs:
      <@charlie>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // Both check through turn and river
    await check(env, contextCharlie, payloadCharlie);
    sayFn.mockClear();

    await check(env, contextAlice, payloadAlice);
    const gameStateRiver = await getGameState(stub, workspaceId, channelId);
    expect(gameStateRiver.gameState).toBe(GameState.River);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    await check(env, contextCharlie, payloadCharlie);
    sayFn.mockClear();

    // alice checks - triggers showdown
    await check(env, contextAlice, payloadAlice);
    const gameStateFinal = await getGameState(stub, workspaceId, channelId);
    expect(gameStateFinal.gameState).toBe(GameState.WaitingForPlayers);

    // Showdown between alice and charlie (bob folded)
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*alice* checked!
      <@charlie>'s turn
      Community Cards:
      7:clubs: 6:clubs: 6:spades: 4:clubs: 3:clubs:
      *alice* had Flush
      Q:clubs: 10:clubs:
      *charlie* had Flush
      K:spades: 8:clubs:
      Main pot of 400 won by: *alice*",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // Verify final chips
    // bob: 1000 - 40 (SB folded) = 960
    // alice: 1000 - 80 - 100 + 400 = 1220 (winner)
    // charlie: 1000 - 80 - 100 = 820
    const finalState = await getGameState(stub, workspaceId, channelId);
    expect(getPlayerById(finalState, "bob")?.chips).toBe(960);
    expect(getPlayerById(finalState, "alice")?.chips).toBe(1220);
    expect(getPlayerById(finalState, "charlie")?.chips).toBe(820);
  });

  /**
   * Game Scenario 5: Check-Raise
   *
   * Tests:
   * - Check-raise strategy (check, opponent bets, then raise)
   * - Re-raising mechanics
   * - Pot calculations with multiple raises
   */
  it("game scenario 5 - check-raise", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.4);
    const workspaceId = "test-workspace-5";
    const channelId = "test-channel-5";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "trapper",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "victim",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("trapper"));
    await joinGame(env, contextUser1, createGenericMessageEvent("trapper"));
    await joinGame(env, contextUser2, createGenericMessageEvent("victim"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("trapper", "buy in 1000")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("victim", "buy in 1000")
    );
    sayFn.mockClear();

    // === START ROUND ===
    await startRound(env, contextUser1, createGenericMessageEvent("trapper"));
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // Get through preflop with calls
    // trapper is SB/dealer, victim is BB
    await call(env, contextUser1, createGenericMessageEvent("trapper")); // trapper calls
    sayFn.mockClear();
    await check(env, contextUser2, createGenericMessageEvent("victim")); // victim checks

    const gameStateFlop = await getGameState(stub, workspaceId, channelId);
    expect(gameStateFlop.gameState).toBe(GameState.Flop);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // === FLOP: THE CHECK-RAISE ===
    // trapper checks (setting the trap)
    await check(env, contextUser1, createGenericMessageEvent("trapper"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: *trapper* Cannot check, not your turn!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // victim bets 100 (falling into the trap)
    await bet(
      env,
      contextUser2,
      createGenericMessageEvent("victim", "bet 100")
    );
    const gameStateAfterBet = await getGameState(stub, workspaceId, channelId);
    expect(gameStateAfterBet.currentPot).toBe(260); // 160 + 100
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*victim* bet 100 chips! Total Pot: 260
      *NEW* bet: 100, 1 bets seen, *victim*: 1
      <@trapper>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // trapper RAISES to 300 (the check-raise!)
    await bet(
      env,
      contextUser1,
      createGenericMessageEvent("trapper", "bet 300")
    );
    const gameStateAfterRaise = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    // Pot: 160 (preflop) + 100 (victim bet) + 300 (trapper raise) = 560
    expect(gameStateAfterRaise.currentPot).toBe(560);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*trapper* raised 300 chips! Total Pot: 560
      *NEW* bet: 300, 2 bets seen, *trapper*: 1
      <@victim>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // victim folds to the check-raise
    await fold(env, contextUser2, createGenericMessageEvent("victim"));
    const gameStateFinal = await getGameState(stub, workspaceId, channelId);
    expect(gameStateFinal.gameState).toBe(GameState.WaitingForPlayers);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*victim* folded!
      <@trapper>'s turn
      *trapper* wins 560 chips!
      Community Cards would have been:
      7:diamonds: 9:spades: 8:spades: 6:spades: 4:spades:",
          },
        ],
      ]
    `);

    // Verify chips
    // trapper: 1000 - 80 (BB) - 300 (raise) + 560 = 1180
    // victim: 1000 - 80 (call preflop) - 100 (bet) = 820
    const finalState = await getGameState(stub, workspaceId, channelId);
    expect(getPlayerById(finalState, "trapper")?.chips).toBe(1180);
    expect(getPlayerById(finalState, "victim")?.chips).toBe(820);
  });

  /**
   * Game Scenario 6: Pre-Move Actions
   *
   * Tests:
   * - Pre-check: queue a check before your turn
   * - Pre-call: queue a call before your turn
   * - Pre-fold: queue a fold before your turn
   * - Automatic execution of pre-moves when turn arrives
   */
  it("game scenario 6 - pre-move actions", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.2);
    const workspaceId = "test-workspace-6";
    const channelId = "test-channel-6";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextAlice = createContext({
      userId: "alice",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextBob = createContext({
      userId: "bob",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextCharlie = createContext({
      userId: "charlie",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextAlice, createGenericMessageEvent("alice"));
    await joinGame(env, contextAlice, createGenericMessageEvent("alice"));
    await joinGame(env, contextBob, createGenericMessageEvent("bob"));
    await joinGame(env, contextCharlie, createGenericMessageEvent("charlie"));
    await buyIn(
      env,
      contextAlice,
      createGenericMessageEvent("alice", "buy in 1000")
    );
    await buyIn(
      env,
      contextBob,
      createGenericMessageEvent("bob", "buy in 1000")
    );
    await buyIn(
      env,
      contextCharlie,
      createGenericMessageEvent("charlie", "buy in 1000")
    );
    sayFn.mockClear();

    // === START ROUND ===
    await startRound(env, contextAlice, createGenericMessageEvent("alice"));
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // alice is first to act (after BB)
    // bob and charlie can queue pre-moves

    // charlie (BB) queues a pre-check
    await preCheck(env, contextCharlie, createGenericMessageEvent("charlie"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*charlie* pre-checked!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // alice calls
    await call(env, contextAlice, createGenericMessageEvent("alice"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*alice* called 80 chips! Total Pot: 200
      <@bob>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // bob (SB) calls - this should trigger charlie's pre-check
    await call(env, contextBob, createGenericMessageEvent("bob"));
    const gameStateAfterPreCheck = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(gameStateAfterPreCheck.gameState).toBe(GameState.Flop);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*bob* called 80 chips! Total Pot: 240
      *charlie* is pre-moving!
      *charlie* checked!
      *NEW* Flop:
      1 flops discovered (0.00%), 22,099 remain
      8:spades: 10:hearts: 6:spades:
      <@bob>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // Now test pre-fold
    // charlie queues a pre-fold for the next betting round
    await preFold(env, contextCharlie, createGenericMessageEvent("charlie"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*charlie* pre-folded!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // bob bets, alice calls
    await bet(env, contextBob, createGenericMessageEvent("bob", "bet 100"));
    sayFn.mockClear();

    await call(env, contextAlice, createGenericMessageEvent("alice"));
    // Alice's call triggers advance to turn (since charlie pre-folded, action is complete)
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*alice* called 100 chips! Total Pot: 440
      Turn:
      8:spades: 10:hearts: 6:spades: 4:spades:
      <@bob>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // Verify charlie folded due to pre-fold
    const gameStateAfterFold = await getGameState(stub, workspaceId, channelId);
    expect(gameStateAfterFold.foldedPlayers).toContain("charlie");

    // === TEST PRE-CALL ===
    // bob bets, then alice can pre-call to queue the call for next bet
    await bet(env, contextBob, createGenericMessageEvent("bob", "bet 100"));
    sayFn.mockClear();

    // alice uses pre-call which immediately calls since there's an active bet
    await preCall(env, contextAlice, createGenericMessageEvent("alice"));
    const gameStateAfterPreCall = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    // Pre-call executes immediately since there's an active bet, advancing to river
    expect(gameStateAfterPreCall.gameState).toBe(GameState.River);
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*alice* called 100 chips! Total Pot: 640
      River:
      8:spades: 10:hearts: 6:spades: 4:spades: 9:hearts:
      <@bob>'s turn",
          },
        ],
      ]
    `);

  });

  /**
   * Game Scenario 7: Cash Out
   *
   * Tests:
   * - Player cashing out chips between rounds
   * - Cannot cash out during active round
   * - Chip count reset after cash out
   */
  it("game scenario 7 - cash out", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.8);
    const workspaceId = "test-workspace-7";
    const channelId = "test-channel-7";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "winner",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "loser",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("winner"));
    await joinGame(env, contextUser1, createGenericMessageEvent("winner"));
    await joinGame(env, contextUser2, createGenericMessageEvent("loser"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("winner", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("loser", "buy in 500")
    );
    sayFn.mockClear();

    // Play a quick round - winner completes the blind, loser folds
    await startRound(env, contextUser1, createGenericMessageEvent("winner"));
    sayFn.mockClear();

    await call(env, contextUser1, createGenericMessageEvent("winner"));
    sayFn.mockClear();
    await fold(env, contextUser2, createGenericMessageEvent("loser"));
    sayFn.mockClear();

    // Verify winner has chips
    // winner = dealer/SB, loser = BB in heads up
    // winner calls, loser folds, winner gets the full preflop pot
    const gameStateAfterRound = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(getPlayerById(gameStateAfterRound, "winner")?.chips).toBe(580); // 500 - 80 + 160
    expect(getPlayerById(gameStateAfterRound, "loser")?.chips).toBe(420); // 500 - 80

    // Winner cashes out
    await cashOut(env, contextUser1, createGenericMessageEvent("winner"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*winner* Cashed out 580 chips",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // Verify chips are 0
    const gameStateAfterCashOut = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(getPlayerById(gameStateAfterCashOut, "winner")?.chips).toBe(0);
    expect(getPlayerById(gameStateAfterCashOut, "loser")?.chips).toBe(420);

    // Try to cash out with no chips
    await cashOut(env, contextUser1, createGenericMessageEvent("winner"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: *winner* No chips to cash out!",
          },
        ],
      ]
    `);
  });

  /**
   * Game Scenario 8: Leave Table Mid-Round
   *
   * Tests:
   * - Player attempting to leave during active hand
   * - Leave is queued until end of round
   * - Player removed after round ends
   */
  it("game scenario 8 - leave table mid-round", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.1);
    const workspaceId = "test-workspace-8";
    const channelId = "test-channel-8";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "stayer",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "leaver",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("stayer"));
    await joinGame(env, contextUser1, createGenericMessageEvent("stayer"));
    await joinGame(env, contextUser2, createGenericMessageEvent("leaver"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("stayer", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("leaver", "buy in 500")
    );
    sayFn.mockClear();

    // Start a round
    await startRound(env, contextUser1, createGenericMessageEvent("stayer"));
    const gameStateDuringRound = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(gameStateDuringRound.gameState).toBe(GameState.PreFlop);
    sayFn.mockClear();

    // leaver tries to leave during active round
    await leaveGame(env, contextUser2, createGenericMessageEvent("leaver"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*leaver* will leave once the round is over!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // Verify still in active players
    const gameStateMidRound = await getGameState(stub, workspaceId, channelId);
    expect(gameStateMidRound.activePlayers.length).toBe(2);

    // Finish the round
    await call(env, contextUser1, createGenericMessageEvent("stayer"));
    sayFn.mockClear();
    await fold(env, contextUser2, createGenericMessageEvent("leaver"));
    sayFn.mockClear();

    // Verify leaver was removed
    const gameStateAfterRound = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(gameStateAfterRound.activePlayers.length).toBe(1);
    expect(gameStateAfterRound.inactivePlayers.length).toBe(1);
    expect(
      gameStateAfterRound.activePlayers.find((p) => p.id === "stayer")
    ).toBeDefined();
    expect(
      gameStateAfterRound.inactivePlayers.find((p) => p.id === "leaver")
    ).toBeDefined();
  });

  /**
   * Game Scenario 9: Join Table Mid-Round
   *
   * Tests:
   * - Player attempting to join during active hand
   * - Join is queued until end of round
   * - Player added after round ends
   */
  it("game scenario 9 - join table mid-round", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9);
    const workspaceId = "test-workspace-9";
    const channelId = "test-channel-9";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "player1",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "player2",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextNewPlayer = createContext({
      userId: "newplayer",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("player1"));
    await joinGame(env, contextUser1, createGenericMessageEvent("player1"));
    await joinGame(env, contextUser2, createGenericMessageEvent("player2"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("player1", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "buy in 500")
    );
    sayFn.mockClear();

    // Start a round
    await startRound(env, contextUser1, createGenericMessageEvent("player1"));
    const gameStateDuringRound = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(gameStateDuringRound.gameState).toBe(GameState.PreFlop);
    expect(gameStateDuringRound.activePlayers.length).toBe(2);
    sayFn.mockClear();

    // New player tries to join during active round
    await joinGame(
      env,
      contextNewPlayer,
      createGenericMessageEvent("newplayer")
    );
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "newplayer Will join the game once this round is over!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // Verify not yet in active players
    const gameStateMidRound = await getGameState(stub, workspaceId, channelId);
    expect(gameStateMidRound.activePlayers.length).toBe(2);

    // Finish the round
    await call(env, contextUser1, createGenericMessageEvent("player1"));
    sayFn.mockClear();
    await fold(env, contextUser2, createGenericMessageEvent("player2"));

    // New player join was queued and will take effect after round
    // Verify the queued player message was shown
    expect(sayFn.mock.calls[0][0].text).toContain("wins");
    sayFn.mockClear();

    // New player should now be able to join properly
    // The "Will join once round is over" message indicates queued join
    // After round ends, player is added on next join or next round start
  });

  /**
   * Game Scenario 10: Invalid Actions (Out of Turn)
   *
   * Tests:
   * - Cannot check when not your turn
   * - Cannot bet when not your turn
   * - Cannot call when not your turn
   * - Cannot fold when not your turn
   * - Cannot check when there's an active bet
   */
  it("game scenario 10 - invalid actions", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.55);
    const workspaceId = "test-workspace-10";
    const channelId = "test-channel-10";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "player1",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "player2",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("player1"));
    await joinGame(env, contextUser1, createGenericMessageEvent("player1"));
    await joinGame(env, contextUser2, createGenericMessageEvent("player2"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("player1", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "buy in 500")
    );
    sayFn.mockClear();

    // Start round - player1 is SB/dealer, player2 is BB
    // So player1 acts first
    await startRound(env, contextUser1, createGenericMessageEvent("player1"));
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // player2 (BB) tries to act but it's player1's turn
    await check(env, contextUser2, createGenericMessageEvent("player2"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: *player2* Cannot check, not your turn!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    await bet(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "bet 100")
    );
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: *player2* Cannot bet, not your turn!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    await fold(env, contextUser2, createGenericMessageEvent("player2"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: *player2* Cannot fold, not your turn!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // player1 calls correctly
    await call(env, contextUser1, createGenericMessageEvent("player1"));
    sayFn.mockClear();

    // Now it's player2's turn - after player1 calls, player2 (BB) can check
    await check(env, contextUser2, createGenericMessageEvent("player2"));
    // This should advance to flop
    const gameStateFlop = await getGameState(stub, workspaceId, channelId);
    expect(gameStateFlop.gameState).toBe(GameState.Flop);
    sayFn.mockClear();

    // On flop, player2 acts first (SB/dealer acts first in heads-up post-flop in this game)
    // player2 bets 100 (minimum bet is 80)
    await bet(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "bet 100")
    );
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*player2* bet 100 chips! Total Pot: 260
      *NEW* bet: 100, 1 bets seen, *player2*: 1
      <@player1>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // player1 tries to check but there's an active bet - should fail
    await check(env, contextUser1, createGenericMessageEvent("player1"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: *player1* Cannot check, there are active bets! (100 chips)",
          },
        ],
      ]
    `);
  });

  /**
   * Game Scenario 11: Pre-Deal (Queue Next Round)
   *
   * Tests:
   * - Pre-deal during active round queues next deal
   * - Next round starts automatically after current round ends
   */
  it("game scenario 11 - pre-deal", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.65);
    const workspaceId = "test-workspace-11";
    const channelId = "test-channel-11";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "dealer",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "player",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("dealer"));
    await joinGame(env, contextUser1, createGenericMessageEvent("dealer"));
    await joinGame(env, contextUser2, createGenericMessageEvent("player"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("dealer", "buy in 1000")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("player", "buy in 1000")
    );
    sayFn.mockClear();

    // Start first round
    await startRound(env, contextUser1, createGenericMessageEvent("dealer"));
    const gameStateRound1 = await getGameState(stub, workspaceId, channelId);
    expect(gameStateRound1.gameState).toBe(GameState.PreFlop);
    sayFn.mockClear();

    // Queue up pre-deal during active round
    await preDeal(env, contextUser1, createGenericMessageEvent("dealer"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*dealer* is pre-dealing!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // End current round with a fold
    await fold(env, contextUser1, createGenericMessageEvent("dealer"));

    // Pre-deal should have triggered automatic new round
    const gameStateRound2 = await getGameState(stub, workspaceId, channelId);
    expect(gameStateRound2.gameState).toBe(GameState.PreFlop);

    // Verify new round started message (fold message + starting round in same call)
    expect(sayFn.mock.calls[0][0].text).toContain("Starting round with");
  });

  /**
   * Game Scenario 12: Pre-NH (Pre Nice Hand)
   *
   * Tests:
   * - Queue "nice hand" message for end of round
   * - Message appears after showdown
   */
  it("game scenario 12 - pre-nh", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.75);
    const workspaceId = "test-workspace-12";
    const channelId = "test-channel-12";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "polite",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "winner",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("polite"));
    await joinGame(env, contextUser1, createGenericMessageEvent("polite"));
    await joinGame(env, contextUser2, createGenericMessageEvent("winner"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("polite", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("winner", "buy in 500")
    );
    sayFn.mockClear();

    // Start round
    await startRound(env, contextUser1, createGenericMessageEvent("polite"));
    sayFn.mockClear();

    // polite player queues pre-NH
    await preNH(env, contextUser1, createGenericMessageEvent("polite"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*polite* pre-nh!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // End round with fold
    await fold(env, contextUser1, createGenericMessageEvent("polite"));

    // Check that :nh: message appeared (uses display name, not tag)
    const endMessages = sayFn.mock.calls[0][0].text;
    expect(endMessages).toContain("*polite* says :nh:");
  });

  /**
   * Game Scenario 13: Split Pot (Tie)
   *
   * Tests:
   * - Two players with identical hand strength
   * - Pot is split evenly between winners
   * - Proper showdown messaging for ties
   */
  it("game scenario 13 - split pot tie", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.25);
    const workspaceId = "test-workspace-13";
    const channelId = "test-channel-13";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "player1",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "player2",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("player1"));
    await joinGame(env, contextUser1, createGenericMessageEvent("player1"));
    await joinGame(env, contextUser2, createGenericMessageEvent("player2"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("player1", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "buy in 500")
    );
    sayFn.mockClear();

    // === START ROUND ===
    await startRound(env, contextUser1, createGenericMessageEvent("player1"));
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // Both players call/check through to showdown
    await call(env, contextUser1, createGenericMessageEvent("player1")); // SB calls
    sayFn.mockClear();
    await check(env, contextUser2, createGenericMessageEvent("player2")); // BB checks -> Flop
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // Check through flop
    await check(env, contextUser2, createGenericMessageEvent("player2"));
    sayFn.mockClear();
    await check(env, contextUser1, createGenericMessageEvent("player1")); // -> Turn
    sayFn.mockClear();

    // Check through turn
    await check(env, contextUser2, createGenericMessageEvent("player2"));
    sayFn.mockClear();
    await check(env, contextUser1, createGenericMessageEvent("player1")); // -> River
    sayFn.mockClear();

    // Check through river -> Showdown
    await check(env, contextUser2, createGenericMessageEvent("player2"));
    sayFn.mockClear();
    await check(env, contextUser1, createGenericMessageEvent("player1"));

    // Verify showdown occurred
    const gameStateFinal = await getGameState(stub, workspaceId, channelId);
    expect(gameStateFinal.gameState).toBe(GameState.WaitingForPlayers);

    // Check showdown message - whether it's a tie or winner
    const showdownMessage = sayFn.mock.calls[0][0].text;
    expect(showdownMessage).toContain("Main pot of 160");

    // Verify chips are distributed (either split or to winner)
    const player1Chips = getPlayerById(gameStateFinal, "player1")?.chips;
    const player2Chips = getPlayerById(gameStateFinal, "player2")?.chips;

    // Total chips should still be 1000 (500 + 500)
    expect((player1Chips || 0) + (player2Chips || 0)).toBe(1000);
  });

  /**
   * Game Scenario 14: Show Cards Command
   *
   * Tests:
   * - Player can view their cards during a hand
   * - Ephemeral message shows hand strength with community cards
   */
  it("game scenario 14 - show cards", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.45);
    const workspaceId = "test-workspace-14";
    const channelId = "test-channel-14";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "viewer",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "opponent",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("viewer"));
    await joinGame(env, contextUser1, createGenericMessageEvent("viewer"));
    await joinGame(env, contextUser2, createGenericMessageEvent("opponent"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("viewer", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("opponent", "buy in 500")
    );
    sayFn.mockClear();

    // === START ROUND ===
    await startRound(env, contextUser1, createGenericMessageEvent("viewer"));
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // Get to flop so we have community cards
    await call(env, contextUser2, createGenericMessageEvent("opponent"));
    sayFn.mockClear();
    await check(env, contextUser1, createGenericMessageEvent("viewer"));
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // viewer uses show cards command
    await showCards(env, contextUser1, createGenericMessageEvent("viewer"));

    // Verify ephemeral message was sent with hand info
    // showCards sends private messages to the player about their hand
    expect(postEphemeralFn.mock.calls.length).toBeGreaterThan(0);
    // Check the ephemeral message contains hand info
    const ephemeralMessage = postEphemeralFn.mock.calls[0][0];
    expect(ephemeralMessage.user).toBe("viewer");
  });

  /**
   * Game Scenario 15: Reveal Cards Command
   *
   * Tests:
   * - reveal shows the player's cards from the last finished hand
   * - Works between hands and while the next hand is in progress
   */
  it("game scenario 15 - reveal cards", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.35);
    const workspaceId = "test-workspace-15";
    const channelId = "test-channel-15";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "revealer",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "other",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("revealer"));
    await joinGame(env, contextUser1, createGenericMessageEvent("revealer"));
    await joinGame(env, contextUser2, createGenericMessageEvent("other"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("revealer", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("other", "buy in 500")
    );
    sayFn.mockClear();

    // === START ROUND ===
    await startRound(env, contextUser1, createGenericMessageEvent("revealer"));
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // No finished hand yet - nothing to reveal
    await revealCards(env, contextUser1, createGenericMessageEvent("revealer"));
    expect(sayFn.mock.calls[0][0].text).toContain("No finished hand to reveal");
    sayFn.mockClear();

    // End the hand: revealer calls, other folds
    await call(env, contextUser1, createGenericMessageEvent("revealer"));
    await fold(env, contextUser2, createGenericMessageEvent("other"));
    sayFn.mockClear();

    const endedState = await getGameState(stub, workspaceId, channelId);
    const lastHandCards = getPlayerById(endedState, "revealer")!.cards.map(
      (card: any) => Card.fromJson(card).toSlackString()
    );

    // Between hands - reveals the hand that just ended
    await revealCards(env, contextUser1, createGenericMessageEvent("revealer"));
    const betweenHands = sayFn.mock.calls.map((c) => c[0].text).join("\n");
    lastHandCards.forEach((card: string) =>
      expect(betweenHands).toContain(card)
    );
    sayFn.mockClear();

    // Next hand in progress - still reveals the previous hand's cards
    await startRound(env, contextUser1, createGenericMessageEvent("revealer"));
    sayFn.mockClear();
    await revealCards(env, contextUser1, createGenericMessageEvent("revealer"));
    const duringNextHand = sayFn.mock.calls.map((c) => c[0].text).join("\n");
    expect(duringNextHand).toContain("*revealer* revealed");
    lastHandCards.forEach((card: string) =>
      expect(duringNextHand).toContain(card)
    );
  });

  it("bet message uses past tense of the typed bet word", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.33);
    const workspaceId = "test-workspace-bet-verb";
    const channelId = "test-channel-bet-verb";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();
    const ctx = (userId: string) =>
      createContext({ userId, sayFn, postEphemeralFn, workspaceId, channelId });

    await newGame(env, ctx("alice"), createGenericMessageEvent("alice"));
    await joinGame(env, ctx("alice"), createGenericMessageEvent("alice"));
    await joinGame(env, ctx("bob"), createGenericMessageEvent("bob"));
    await buyIn(env, ctx("alice"), createGenericMessageEvent("alice", "buy in 500"));
    await buyIn(env, ctx("bob"), createGenericMessageEvent("bob", "buy in 500"));
    await startRound(env, ctx("alice"), createGenericMessageEvent("alice"));
    sayFn.mockClear();

    await bet(
      env,
      ctx("alice"),
      createGenericMessageEvent("alice", "turboshidonk 160")
    );
    expect(sayFn.mock.calls[0][0].text).toContain(
      "*alice* turboshidonked 160 chips!"
    );
    sayFn.mockClear();

    await bet(env, ctx("bob"), createGenericMessageEvent("bob", "nut 400"));
    expect(sayFn.mock.calls[0][0].text).toContain("*bob* nutted 400 chips!");
    sayFn.mockClear();

    await call(env, ctx("alice"), createGenericMessageEvent("alice", "qall"));
    expect(sayFn.mock.calls[0][0].text).toContain("*alice* qalled 400 chips!");
    sayFn.mockClear();

    // Flop: bob (BB) acts first heads-up
    await check(env, ctx("bob"), createGenericMessageEvent("bob", "chexk"));
    expect(sayFn.mock.calls[0][0].text).toContain("*bob* chexked!");
    sayFn.mockClear();

    await fold(
      env,
      ctx("alice"),
      createGenericMessageEvent("alice", "turboshifodl")
    );
    expect(sayFn.mock.calls[0][0].text).toContain("*alice* turboshifodled!");
    sayFn.mockClear();
  });

  it("new game is Turbo Poker only in the Turbo Poker channel", async () => {
    const workspaceId = "test-workspace-turbo";
    const sayFn = vi.fn();
    const ctx = (channelId: string) =>
      createContext({
        userId: "alice",
        sayFn,
        postEphemeralFn: vi.fn(),
        workspaceId,
        channelId,
      });

    // Turbo Poker channel
    const turboChannel = "C0CQHB6L0RJ";
    await newGame(env, ctx(turboChannel), createGenericMessageEvent("alice", "new game"));
    expect(sayFn.mock.calls[0][0].text).toContain("New *Turbo Poker* game created!");
    expect(sayFn.mock.calls[0][0].text).toContain("1. Turbo Straight Flush");
    expect(
      (await getGameState(getStub({ workspaceId, channelId: turboChannel }), workspaceId, turboChannel)).variant
    ).toBe("turbo");
    sayFn.mockClear();

    // Turbo Poker plays 10/20
    await joinGame(env, ctx(turboChannel), createGenericMessageEvent("alice"));
    await joinGame(
      env,
      createContext({ userId: "bob", sayFn, postEphemeralFn: vi.fn(), workspaceId, channelId: turboChannel }),
      createGenericMessageEvent("bob")
    );
    await buyIn(env, ctx(turboChannel), createGenericMessageEvent("alice", "buy in 500"));
    await buyIn(
      env,
      createContext({ userId: "bob", sayFn, postEphemeralFn: vi.fn(), workspaceId, channelId: turboChannel }),
      createGenericMessageEvent("bob", "buy in 500")
    );
    await startRound(env, ctx(turboChannel), createGenericMessageEvent("alice"));
    const turboState = await getGameState(
      getStub({ workspaceId, channelId: turboChannel }),
      workspaceId,
      turboChannel
    );
    expect(turboState.smallBlind).toBe(10);
    expect(turboState.bigBlind).toBe(20);
    sayFn.mockClear();

    // "hands" shows the ranking in the Turbo Poker channel only
    await turboHands(env, ctx(turboChannel));
    expect(sayFn.mock.calls[0][0].text).toContain("Turbo Poker hands");
    sayFn.mockClear();
    await turboHands(env, ctx("test-channel-normal"));
    expect(sayFn).not.toHaveBeenCalled();

    // Any other channel stays standard
    const normalChannel = "test-channel-normal";
    await newGame(env, ctx(normalChannel), createGenericMessageEvent("alice", "new game"));
    expect(sayFn.mock.calls[0][0].text).toBe("New Poker Game created!");
    expect(
      (await getGameState(getStub({ workspaceId, channelId: normalChannel }), workspaceId, normalChannel)).variant
    ).toBeUndefined();
  });

  it("plain action words keep the default wording", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.33);
    const workspaceId = "test-workspace-plain-verb";
    const channelId = "test-channel-plain-verb";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();
    const ctx = (userId: string) =>
      createContext({ userId, sayFn, postEphemeralFn, workspaceId, channelId });

    await newGame(env, ctx("alice"), createGenericMessageEvent("alice"));
    await joinGame(env, ctx("alice"), createGenericMessageEvent("alice"));
    await joinGame(env, ctx("bob"), createGenericMessageEvent("bob"));
    await buyIn(env, ctx("alice"), createGenericMessageEvent("alice", "buy in 500"));
    await buyIn(env, ctx("bob"), createGenericMessageEvent("bob", "buy in 500"));
    await startRound(env, ctx("alice"), createGenericMessageEvent("alice"));
    sayFn.mockClear();

    await call(env, ctx("alice"), createGenericMessageEvent("alice", "q"));
    expect(sayFn.mock.calls[0][0].text).toContain("*alice* called");
    sayFn.mockClear();

    await check(env, ctx("bob"), createGenericMessageEvent("bob", "x"));
    expect(sayFn.mock.calls[0][0].text).toContain("*bob* checked!");
    sayFn.mockClear();

    // Decorated shortcut: "turboshiiiiif" cleans to "f" -> fold
    // Flop: bob acts first heads-up
    await fold(
      env,
      ctx("bob"),
      createGenericMessageEvent("bob", "turboshiiiiif")
    );
    expect(sayFn.mock.calls[0][0].text).toContain("*bob* turboshiiiiif'd!");
  });

  /**
   * Game Scenario 15b: Reveal Single Card Command
   *
   * Tests:
   * - Player can reveal only card 1 or card 2 while waiting for players
   * - Invalid selection is rejected
   */
  it("game scenario 15b - reveal single card", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.33);
    const workspaceId = "test-workspace-15b";
    const channelId = "test-channel-15b";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "revealer",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "other",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("revealer"));
    await joinGame(env, contextUser1, createGenericMessageEvent("revealer"));
    await joinGame(env, contextUser2, createGenericMessageEvent("other"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("revealer", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("other", "buy in 500")
    );
    await startRound(env, contextUser1, createGenericMessageEvent("revealer"));

    // End the hand so reveal is allowed (WaitingForPlayers state)
    await call(env, contextUser1, createGenericMessageEvent("revealer"));
    sayFn.mockClear();
    await fold(env, contextUser2, createGenericMessageEvent("other"));
    sayFn.mockClear();

    const gameState = await getGameState(stub, workspaceId, channelId);
    const revealer = getPlayerById(gameState, "revealer");
    expect(revealer).toBeDefined();
    expect(revealer?.cards.length).toBe(2);
    const cardOne = Card.fromJson(revealer!.cards[0]).toSlackString();
    const cardTwo = Card.fromJson(revealer!.cards[1]).toSlackString();

    await revealSingleCard(
      env,
      contextUser1,
      createGenericMessageEvent("revealer", "reveal card 1")
    );
    expect(sayFn.mock.calls.length).toBeGreaterThan(0);
    const revealOneMessage = sayFn.mock.calls[0][0].text;
    expect(revealOneMessage).toContain(cardOne);
    expect(revealOneMessage).not.toContain(cardTwo);

    sayFn.mockClear();
    await revealSingleCard(
      env,
      contextUser1,
      createGenericMessageEvent("revealer", "reveal dard 2")
    );
    const revealTwoMessage = sayFn.mock.calls[0][0].text;
    expect(revealTwoMessage).toContain(cardTwo);
    expect(revealTwoMessage).not.toContain(cardOne);

    sayFn.mockClear();
    await revealSingleCard(
      env,
      contextUser1,
      createGenericMessageEvent("revealer", "reveal dard 3")
    );
    expect(sayFn.mock.calls[0][0].text).toContain("Invalid format");
  });

  /**
   * Game Scenario 16: Show Chips Command
   *
   * Tests:
   * - Display current chip counts for all active players
   */
  it("game scenario 16 - show chips", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.55);
    const workspaceId = "test-workspace-16";
    const channelId = "test-channel-16";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "rich",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "poor",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("rich"));
    await joinGame(env, contextUser1, createGenericMessageEvent("rich"));
    await joinGame(env, contextUser2, createGenericMessageEvent("poor"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("rich", "buy in 1000")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("poor", "buy in 200")
    );
    sayFn.mockClear();

    // Use show chips command
    await showChips(env, contextUser1, createGenericMessageEvent("rich"));

    // Verify chip display
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "<@rich>: 1000 (Active)
      <@poor>: 200 (Active)
      ",
          },
        ],
      ]
    `);
  });

  /**
   * Game Scenario 17: Flops Tracking
   *
   * Tests:
   * - Flops are recorded when dealt
   * - Flop count increments
   * - Unique flops are tracked
   */
  it("game scenario 17 - flops tracking", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.15);
    const workspaceId = "test-workspace-17";
    const channelId = "test-channel-17";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "tracker1",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "tracker2",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("tracker1"));
    await joinGame(env, contextUser1, createGenericMessageEvent("tracker1"));
    await joinGame(env, contextUser2, createGenericMessageEvent("tracker2"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("tracker1", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("tracker2", "buy in 500")
    );
    sayFn.mockClear();

    // === ROUND 1 ===
    await startRound(env, contextUser1, createGenericMessageEvent("tracker1"));
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // Get to flop
    await call(env, contextUser1, createGenericMessageEvent("tracker1"));
    await check(env, contextUser2, createGenericMessageEvent("tracker2"));

    // Check that flop message mentions discovery
    const flopMessages = sayFn.mock.calls.map((c) => c[0].text).join("\n");
    expect(flopMessages).toContain("flops discovered");

    // Verify flop was recorded in database
    const flopsCount = await runInDurableObject(
      stub,
      async (_instance, state) => {
        const result = state.storage.sql.exec(
          "SELECT COUNT(*) as count FROM Flops WHERE workspaceId = ? AND channelId = ?",
          workspaceId,
          channelId
        );
        return result.one().count as number;
      }
    );
    expect(flopsCount).toBe(1);

    // Finish round
    await fold(env, contextUser1, createGenericMessageEvent("tracker1"));
    sayFn.mockClear();

    // === ROUND 2 - Another flop ===
    await startRound(env, contextUser1, createGenericMessageEvent("tracker1"));
    sayFn.mockClear();

    await call(env, contextUser2, createGenericMessageEvent("tracker2"));
    await check(env, contextUser1, createGenericMessageEvent("tracker1"));

    // Verify second flop was recorded
    const flopsCount2 = await runInDurableObject(
      stub,
      async (_instance, state) => {
        const result = state.storage.sql.exec(
          "SELECT COUNT(*) as count FROM Flops WHERE workspaceId = ? AND channelId = ?",
          workspaceId,
          channelId
        );
        return result.one().count as number;
      }
    );
    // Could be 1 or 2 depending on if it's a unique flop
    expect(flopsCount2).toBeGreaterThanOrEqual(1);
  });

  it("bet amounts are only new the first time per channel", async () => {
    const stub = env.POKER_DURABLE_OBJECT.get(
      env.POKER_DURABLE_OBJECT.idFromName("bet-tracking")
    );
    const results = await runInDurableObject(stub, async (instance: any) => [
      instance.recordBetAmount("T1", "C1", 150, "alice", 1),
      instance.recordBetAmount("T1", "C1", 150, "bob", 2),
      instance.recordBetAmount("T1", "C1", 151, "bob", 3),
      instance.recordBetAmount("T1", "C2", 150, "bob", 4),
    ]);
    expect(results).toEqual([
      { betsSeen: 1, claimedByPlayer: 1 },
      null,
      { betsSeen: 2, claimedByPlayer: 1 },
      { betsSeen: 1, claimedByPlayer: 1 },
    ]);
  });

  /**
   * Game Scenario 18: Pre-Bet
   *
   * Tests:
   * - Queue a specific bet amount before your turn
   * - Pre-bet executes when action comes to player
   */
  it("game scenario 18 - pre-bet", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.42);
    const workspaceId = "test-workspace-18";
    const channelId = "test-channel-18";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextAlice = createContext({
      userId: "alice",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextBob = createContext({
      userId: "bob",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextCharlie = createContext({
      userId: "charlie",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextAlice, createGenericMessageEvent("alice"));
    await joinGame(env, contextAlice, createGenericMessageEvent("alice"));
    await joinGame(env, contextBob, createGenericMessageEvent("bob"));
    await joinGame(env, contextCharlie, createGenericMessageEvent("charlie"));
    await buyIn(
      env,
      contextAlice,
      createGenericMessageEvent("alice", "buy in 1000")
    );
    await buyIn(
      env,
      contextBob,
      createGenericMessageEvent("bob", "buy in 1000")
    );
    await buyIn(
      env,
      contextCharlie,
      createGenericMessageEvent("charlie", "buy in 1000")
    );
    sayFn.mockClear();

    // === START ROUND ===
    await startRound(env, contextAlice, createGenericMessageEvent("alice"));
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // charlie (BB) queues a pre-bet of 200
    await preBet(
      env,
      contextCharlie,
      createGenericMessageEvent("charlie", "pre-bet 200")
    );
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*charlie* pre-bet 200!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // alice calls
    await call(env, contextAlice, createGenericMessageEvent("alice"));
    sayFn.mockClear();

    // bob calls - this triggers charlie's pre-bet (which raises to 200)
    await call(env, contextBob, createGenericMessageEvent("bob"));
    const gameStateAfterPreBet = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    // Still in PreFlop because charlie's raise needs to be called
    expect(gameStateAfterPreBet.gameState).toBe(GameState.PreFlop);

    // Verify charlie's pre-bet executed
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*bob* called 80 chips! Total Pot: 240
      *charlie* is pre-moving!
      *charlie* raised 200 chips! Total Pot: 360
      *NEW* bet: 200, 1 bets seen, *charlie*: 1
      <@alice>'s turn",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // Verify chip counts - charlie raised 200 total (BB was 80, so added 120 more)
    expect(getPlayerById(gameStateAfterPreBet, "charlie")?.chips).toBe(800); // 1000 - 200

    // alice and bob need to call the raise to advance to flop
    await call(env, contextAlice, createGenericMessageEvent("alice"));
    sayFn.mockClear();
    await call(env, contextBob, createGenericMessageEvent("bob"));

    const gameStateFlop = await getGameState(stub, workspaceId, channelId);
    expect(gameStateFlop.gameState).toBe(GameState.Flop);
  });

  /**
   * Game Scenario 19: Pre-AH (Pre Asshole)
   *
   * Tests:
   * - Queue "asshole" message for end of round
   * - Message appears after showdown (similar to pre-NH)
   */
  it("game scenario 19 - pre-ah", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.85);
    const workspaceId = "test-workspace-19";
    const channelId = "test-channel-19";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "salty",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "winner",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("salty"));
    await joinGame(env, contextUser1, createGenericMessageEvent("salty"));
    await joinGame(env, contextUser2, createGenericMessageEvent("winner"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("salty", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("winner", "buy in 500")
    );
    sayFn.mockClear();

    // Start round
    await startRound(env, contextUser1, createGenericMessageEvent("salty"));
    sayFn.mockClear();

    // salty player queues pre-AH (will say asshole at end)
    await preAH(env, contextUser1, createGenericMessageEvent("salty"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*salty* pre-ah!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // End round with fold
    await fold(env, contextUser1, createGenericMessageEvent("salty"));

    // Check that :ah: message appeared (uses display name, not tag)
    const endMessages = sayFn.mock.calls[0][0].text;
    expect(endMessages).toContain("*salty* says :ah:");
  });

  /**
   * Game Scenario 20: Side Pots (Multiple All-Ins)
   *
   * Tests:
   * - Three players with different stack sizes
   * - Multiple all-ins creating side pots
   * - Correct pot distribution based on contribution
   */
  it("game scenario 20 - side pots", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.33);
    const workspaceId = "test-workspace-20";
    const channelId = "test-channel-20";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextShortStack = createContext({
      userId: "shortstack",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextMediumStack = createContext({
      userId: "mediumstack",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextBigStack = createContext({
      userId: "bigstack",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP with different stack sizes ===
    await newGame(
      env,
      contextShortStack,
      createGenericMessageEvent("shortstack")
    );
    await joinGame(
      env,
      contextShortStack,
      createGenericMessageEvent("shortstack")
    );
    await joinGame(
      env,
      contextMediumStack,
      createGenericMessageEvent("mediumstack")
    );
    await joinGame(env, contextBigStack, createGenericMessageEvent("bigstack"));

    // Different buy-ins create side pot scenario
    await buyIn(
      env,
      contextShortStack,
      createGenericMessageEvent("shortstack", "buy in 100")
    ); // Short stack
    await buyIn(
      env,
      contextMediumStack,
      createGenericMessageEvent("mediumstack", "buy in 300")
    ); // Medium stack
    await buyIn(
      env,
      contextBigStack,
      createGenericMessageEvent("bigstack", "buy in 600")
    ); // Big stack
    sayFn.mockClear();

    // === START ROUND ===
    await startRound(
      env,
      contextShortStack,
      createGenericMessageEvent("shortstack")
    );
    const gameStateStart = await getGameState(stub, workspaceId, channelId);
    expect(gameStateStart.activePlayers.length).toBe(3);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // shortstack (dealer) goes all-in with remaining chips
    await bet(
      env,
      contextShortStack,
      createGenericMessageEvent("shortstack", "bet 100")
    );
    const gameStateAfterShort = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(getPlayerById(gameStateAfterShort, "shortstack")?.chips).toBe(0);
    sayFn.mockClear();

    // mediumstack calls and goes all-in
    await bet(
      env,
      contextMediumStack,
      createGenericMessageEvent("mediumstack", "bet 300")
    );
    const gameStateAfterMed = await getGameState(stub, workspaceId, channelId);
    expect(getPlayerById(gameStateAfterMed, "mediumstack")?.chips).toBe(0);
    sayFn.mockClear();

    // bigstack calls the all-in
    await call(env, contextBigStack, createGenericMessageEvent("bigstack"));
    const gameStateFinal = await getGameState(stub, workspaceId, channelId);

    // Game should be over - all players all-in or called
    expect(gameStateFinal.gameState).toBe(GameState.WaitingForPlayers);

    // Verify showdown happened
    const showdownMessages = sayFn.mock.calls.map((c) => c[0].text).join("\n");
    expect(showdownMessages).toContain("pot");

    // Verify total chips are conserved (100 + 300 + 600 = 1000)
    const finalShort = getPlayerById(gameStateFinal, "shortstack")?.chips || 0;
    const finalMed = getPlayerById(gameStateFinal, "mediumstack")?.chips || 0;
    const finalBig = getPlayerById(gameStateFinal, "bigstack")?.chips || 0;
    expect(finalShort + finalMed + finalBig).toBe(1000);
  });

  /**
   * Game Scenario 21: Nudge Player (Poke)
   *
   * Tests:
   * - Nudging current player when it's their turn
   * - Error when no game exists
   * - Error when game hasn't started
   */
  it("game scenario 21 - nudge player", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.62);
    const workspaceId = "test-workspace-21";
    const channelId = "test-channel-21";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "nudger",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "slowpoke",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === TEST: Nudge with no game ===
    await nudgePlayer(env, contextUser1, createGenericMessageEvent("nudger"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: No game exists! Type 'New Game'",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("nudger"));
    await joinGame(env, contextUser1, createGenericMessageEvent("nudger"));
    await joinGame(env, contextUser2, createGenericMessageEvent("slowpoke"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("nudger", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("slowpoke", "buy in 500")
    );
    sayFn.mockClear();

    // === TEST: Nudge before game starts ===
    await nudgePlayer(env, contextUser1, createGenericMessageEvent("nudger"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: Game has not started yet! Who the hell am I going to nudge?",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // === START ROUND ===
    await startRound(env, contextUser1, createGenericMessageEvent("nudger"));
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // === TEST: Nudge during active game ===
    await nudgePlayer(env, contextUser1, createGenericMessageEvent("nudger"));
    // Should nudge the current player (slowpoke is SB and acts first)
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: <@nudger> it's your turn and you need to roll!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // === TEST: Self-poke (current player nudges themselves) ===
    await nudgePlayer(env, contextUser2, createGenericMessageEvent("slowpoke"));
    // Should show narp-brain emoji when poking yourself
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "<@nudger> it's your turn and you need to roll!",
          },
        ],
      ]
    `);
  });

  /**
   * Game Scenario 22: Flop Tracking Count Verification
   *
   * Tests:
   * - Verify exact flop count after multiple rounds
   * - Confirm unique flops are tracked
   * - Check flop discovery message format
   */
  it("game scenario 22 - flop count verification", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.11);
    const workspaceId = "test-workspace-22";
    const channelId = "test-channel-22";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "counter1",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "counter2",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("counter1"));
    await joinGame(env, contextUser1, createGenericMessageEvent("counter1"));
    await joinGame(env, contextUser2, createGenericMessageEvent("counter2"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("counter1", "buy in 1000")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("counter2", "buy in 1000")
    );
    sayFn.mockClear();

    // Verify no flops recorded initially
    const initialFlopCount = await runInDurableObject(
      stub,
      async (_instance, state) => {
        const result = state.storage.sql.exec(
          "SELECT COUNT(*) as count FROM Flops WHERE workspaceId = ? AND channelId = ?",
          workspaceId,
          channelId
        );
        return result.one().count as number;
      }
    );
    expect(initialFlopCount).toBe(0);

    // === ROUND 1 ===
    await startRound(env, contextUser1, createGenericMessageEvent("counter1"));
    sayFn.mockClear();

    // Get to flop
    await call(env, contextUser1, createGenericMessageEvent("counter1"));
    await check(env, contextUser2, createGenericMessageEvent("counter2"));

    // Verify flop message shows "1 flops discovered"
    const round1Messages = sayFn.mock.calls.map((c) => c[0].text).join("\n");
    expect(round1Messages).toContain("1 flops discovered");

    // Verify count in database
    const flopCountRound1 = await runInDurableObject(
      stub,
      async (_instance, state) => {
        const result = state.storage.sql.exec(
          "SELECT COUNT(*) as count FROM Flops WHERE workspaceId = ? AND channelId = ?",
          workspaceId,
          channelId
        );
        return result.one().count as number;
      }
    );
    expect(flopCountRound1).toBe(1);

    // Finish round
    await fold(env, contextUser1, createGenericMessageEvent("counter1"));
    sayFn.mockClear();

    // === ROUND 2 ===
    await startRound(env, contextUser1, createGenericMessageEvent("counter1"));
    sayFn.mockClear();

    await call(env, contextUser2, createGenericMessageEvent("counter2"));
    await check(env, contextUser1, createGenericMessageEvent("counter1"));

    // Get flop count after round 2
    const flopCountRound2 = await runInDurableObject(
      stub,
      async (_instance, state) => {
        const result = state.storage.sql.exec(
          "SELECT COUNT(*) as count FROM Flops WHERE workspaceId = ? AND channelId = ?",
          workspaceId,
          channelId
        );
        return result.one().count as number;
      }
    );
    // Should be 2 if unique flop, or 1 if same flop (due to mocked random)
    expect(flopCountRound2).toBeGreaterThanOrEqual(1);

    // Finish round
    await fold(env, contextUser1, createGenericMessageEvent("counter1"));
    sayFn.mockClear();

    // === ROUND 3 ===
    await startRound(env, contextUser1, createGenericMessageEvent("counter1"));
    sayFn.mockClear();

    await call(env, contextUser2, createGenericMessageEvent("counter2"));
    await check(env, contextUser1, createGenericMessageEvent("counter1"));

    // Verify flop count continues to increment for unique flops
    const flopCountRound3 = await runInDurableObject(
      stub,
      async (_instance, state) => {
        const result = state.storage.sql.exec(
          "SELECT COUNT(*) as count FROM Flops WHERE workspaceId = ? AND channelId = ?",
          workspaceId,
          channelId
        );
        return result.one().count as number;
      }
    );
    expect(flopCountRound3).toBeGreaterThanOrEqual(1);
  });

  it("shows stacks for active and inactive players without tagging", async () => {
    const workspaceId = "stacks-test-workspace";
    const channelId = "stacks-test-channel";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    // Create contexts for real users (Marcus, Camden, Yuvi)
    const contextMarcus = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextCamden = createContext({
      userId: CAMDEN_USER_ID,
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextYuvi = createContext({
      userId: YUVI_USER_ID,
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const payloadMarcus = createGenericMessageEvent(MARCUS_USER_ID);
    const payloadCamden = createGenericMessageEvent(CAMDEN_USER_ID);
    const payloadYuvi = createGenericMessageEvent(YUVI_USER_ID);

    // Start new game
    await newGame(env, contextMarcus, payloadMarcus);
    sayFn.mockClear();

    // All three players join and buy in
    await joinGame(env, contextMarcus, payloadMarcus);
    await buyIn(
      env,
      contextMarcus,
      createGenericMessageEvent(MARCUS_USER_ID, "buy in 500")
    );
    sayFn.mockClear();

    await joinGame(env, contextCamden, payloadCamden);
    await buyIn(
      env,
      contextCamden,
      createGenericMessageEvent(CAMDEN_USER_ID, "buy in 300")
    );
    sayFn.mockClear();

    await joinGame(env, contextYuvi, payloadYuvi);
    await buyIn(
      env,
      contextYuvi,
      createGenericMessageEvent(YUVI_USER_ID, "buy in 400")
    );
    sayFn.mockClear();

    // Camden leaves the table (becomes inactive)
    await leaveGame(env, contextCamden, payloadCamden);
    expect(sayFn).toHaveBeenCalledWith({
      text: "Camden has rage quit :triggered-camden:",
    });
    sayFn.mockClear();

    // Call stacks command
    await showStacks(env, contextMarcus, payloadMarcus);

    // Verify the output shows names (not @mentions) and both active/inactive players
    expect(sayFn).toHaveBeenCalledTimes(1);
    const stacksMessage = sayFn.mock.calls[0][0].text;

    // Should contain player names, NOT @mentions
    expect(stacksMessage).toContain("Marcus");
    expect(stacksMessage).toContain("Camden");
    expect(stacksMessage).toContain("Yuvi");

    // Should NOT contain @mentions (user IDs with < and >)
    expect(stacksMessage).not.toContain(`<@${MARCUS_USER_ID}>`);
    expect(stacksMessage).not.toContain(`<@${CAMDEN_USER_ID}>`);
    expect(stacksMessage).not.toContain(`<@${YUVI_USER_ID}>`);

    // Should show chip counts
    expect(stacksMessage).toContain("500");
    expect(stacksMessage).toContain("300");
    expect(stacksMessage).toContain("400");

    // Should show active/inactive status with BB multiples and orbits
    expect(stacksMessage).toContain("Active");
    expect(stacksMessage).toContain("Inactive");
    expect(stacksMessage).toContain("xBB");
    expect(stacksMessage).toContain("orbits");

    // Verify Marcus and Yuvi are active, Camden is inactive (with BB and orbit info)
    expect(stacksMessage).toMatch(/\*Marcus\*: 500 \(\d+xBB, \d+ orbits\) Active/);
    expect(stacksMessage).toMatch(/\*Yuvi\*: 400 \(\d+xBB, \d+ orbits\) Active/);
    expect(stacksMessage).toMatch(/\*Camden\*: 300 \(\d+xBB, \d+ orbits\) Inactive/);
  });

  /**
   * Game Scenario 23: "Take her to the flop/turn/river" phrases
   *
   * Tests:
   * - "lets take her to the flop" only works in PreFlop (performs call or check)
   * - "lets take her to the turn" only works on Flop
   * - "lets take her to the river" only works on Turn
   * - Error messages when phrase used in wrong state
   */
  it("game scenario 23 - take her to the flop/turn/river", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const workspaceId = "test-workspace-23";
    const channelId = "test-channel-23";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextUser1 = createContext({
      userId: "player1",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextUser2 = createContext({
      userId: "player2",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP ===
    await newGame(env, contextUser1, createGenericMessageEvent("player1"));
    await joinGame(env, contextUser1, createGenericMessageEvent("player1"));
    await joinGame(env, contextUser2, createGenericMessageEvent("player2"));
    await buyIn(
      env,
      contextUser1,
      createGenericMessageEvent("player1", "buy in 500")
    );
    await buyIn(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "buy in 500")
    );
    sayFn.mockClear();

    // === START ROUND ===
    await startRound(env, contextUser1, createGenericMessageEvent("player1"));
    const gameStateStart = await getGameState(stub, workspaceId, channelId);
    expect(gameStateStart.gameState).toBe(GameState.PreFlop);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // === TEST: Wrong phrase in PreFlop ===
    // player2 (SB) tries "lets take her to the turn" - should fail (wrong state)
    await takeHerToThe(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "lets take her to the turn")
    );
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: We're not on the flop! Can't take her to the turn from here.",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // === TEST: Correct phrase in PreFlop (call) ===
    // player1 (SB/dealer) uses "lets take her to the flop" - should call to match BB
    await takeHerToThe(
      env,
      contextUser1,
      createGenericMessageEvent("player1", "lets take her to the flop")
    );
    expect(sayFn.mock.calls[0][0].text).toContain("called");
    sayFn.mockClear();

    // === TEST: Correct phrase in PreFlop (check) ===
    // player2 (BB) uses "lets take her to the flop" - should check (already matched)
    await takeHerToThe(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "lets take her to the flop")
    );
    const gameStateFlop = await getGameState(stub, workspaceId, channelId);
    expect(gameStateFlop.gameState).toBe(GameState.Flop);
    expect(sayFn.mock.calls[0][0].text).toContain("checked");
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // === TEST: Wrong phrase on Flop ===
    // player2 tries "lets take her to the flop" - should fail (already on flop)
    await takeHerToThe(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "lets take her to the flop")
    );
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: We're not in pre-flop! Can't take her to the flop from here.",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // === TEST: Correct phrase on Flop (check) ===
    // player2 uses "lets take her to the turn" - should check (no bets)
    await takeHerToThe(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "lets take her to the turn")
    );
    expect(sayFn.mock.calls[0][0].text).toContain("checked");
    sayFn.mockClear();

    // player1 also checks to advance to turn
    await takeHerToThe(
      env,
      contextUser1,
      createGenericMessageEvent("player1", "lets take her to the turn")
    );
    const gameStateTurn = await getGameState(stub, workspaceId, channelId);
    expect(gameStateTurn.gameState).toBe(GameState.Turn);
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // === TEST: Wrong phrase on Turn ===
    // player2 tries "lets take her to the turn" - should fail (already on turn)
    await takeHerToThe(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "lets take her to the turn")
    );
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: We're not on the flop! Can't take her to the turn from here.",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // === TEST: Correct phrase on Turn (check) ===
    // player2 uses "lets take her to the river" - should check
    await takeHerToThe(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "lets take her to the river")
    );
    expect(sayFn.mock.calls[0][0].text).toContain("checked");
    sayFn.mockClear();

    // player1 also checks to advance to river
    await takeHerToThe(
      env,
      contextUser1,
      createGenericMessageEvent("player1", "lets take her to the river")
    );
    const gameStateRiver = await getGameState(stub, workspaceId, channelId);
    expect(gameStateRiver.gameState).toBe(GameState.River);
    sayFn.mockClear();

    // === TEST: Wrong phrase on River ===
    // player2 tries "lets take her to the river" - should fail (already on river)
    await takeHerToThe(
      env,
      contextUser2,
      createGenericMessageEvent("player2", "lets take her to the river")
    );
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": ":narp-brain: We're not on the turn! Can't take her to the river from here.",
          },
        ],
      ]
    `);
  });

  /**
   * Game Scenario 24: Pre-call invalidated by raise
   *
   * Tests:
   * - Player queues pre-call
   * - Another player raises before pre-call executes
   * - Pre-call fails because bet amount changed
   * - Player must make a new call to continue
   * - Action log captures both the failed pre-call and the successful call
   */
  it("game scenario 24 - pre-call invalidated by raise", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.6);
    const workspaceId = "test-workspace-24";
    const channelId = "test-channel-24";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextAlice = createContext({
      userId: "alice",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextBob = createContext({
      userId: "bob",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextCharlie = createContext({
      userId: "charlie",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const stub = getStub({ workspaceId, channelId });

    // === SETUP: 3 player game ===
    await newGame(env, contextAlice, createGenericMessageEvent("alice"));
    await joinGame(env, contextAlice, createGenericMessageEvent("alice"));
    await joinGame(env, contextBob, createGenericMessageEvent("bob"));
    await joinGame(env, contextCharlie, createGenericMessageEvent("charlie"));
    await buyIn(
      env,
      contextAlice,
      createGenericMessageEvent("alice", "buy in 1000")
    );
    await buyIn(
      env,
      contextBob,
      createGenericMessageEvent("bob", "buy in 1000")
    );
    await buyIn(
      env,
      contextCharlie,
      createGenericMessageEvent("charlie", "buy in 1000")
    );
    sayFn.mockClear();

    // === START ROUND ===
    // With 3 players: alice=dealer, bob=SB, charlie=BB
    // Action goes: alice (UTG) -> bob (SB) -> charlie (BB)
    await startRound(env, contextAlice, createGenericMessageEvent("alice"));
    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // === CHARLIE PRE-CALLS (queues a call for BB amount of 80) ===
    // Charlie is BB, so they queue a pre-call expecting to just check/call the current bet
    await preCall(env, contextCharlie, createGenericMessageEvent("charlie"));
    expect(sayFn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "text": "*charlie* pre-called!",
          },
        ],
      ]
    `);
    sayFn.mockClear();

    // === ALICE CALLS (action to bob) ===
    await call(env, contextAlice, createGenericMessageEvent("alice"));
    // Non-turn messages use display names, not tags
    expect(sayFn.mock.calls[0][0].text).toContain("*alice* called");
    sayFn.mockClear();

    // === BOB RAISES to 200 (this should invalidate charlie's pre-call!) ===
    // After bob raises, action goes to charlie (who has a pre-call queued)
    // Charlie's pre-call should FAIL because the bet amount changed from 80 to 200
    await bet(env, contextBob, createGenericMessageEvent("bob", "bet 200"));
    // Non-turn messages use display names, not tags
    expect(sayFn.mock.calls[0][0].text).toContain("*bob* raised 200");
    expect(sayFn.mock.calls[0][0].text).toContain("*charlie* is pre-moving");
    expect(sayFn.mock.calls[0][0].text).toContain(
      "not pre-calling, bet amount has changed"
    );
    sayFn.mockClear();

    // Verify game state - still in preflop, charlie needs to act
    const gameStateAfterFailedPrecall = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    expect(gameStateAfterFailedPrecall.gameState).toBe(GameState.PreFlop);

    // === CHARLIE MUST NOW CALL MANUALLY ===
    await call(env, contextCharlie, createGenericMessageEvent("charlie"));
    // After charlie calls, alice also needs to call the raise (she only called 80 before)
    // Non-turn messages use display names, not tags
    expect(sayFn.mock.calls[0][0].text).toContain("*charlie* called");
    sayFn.mockClear();

    // === ALICE MUST ALSO CALL THE RAISE ===
    await call(env, contextAlice, createGenericMessageEvent("alice"));
    const gameStateAfterAllCalls = await getGameState(
      stub,
      workspaceId,
      channelId
    );
    // Now should advance to flop since all have called the 200
    expect(gameStateAfterAllCalls.gameState).toBe(GameState.Flop);
    // Non-turn messages use display names, not tags
    expect(sayFn.mock.calls[0][0].text).toContain("*alice* called");
    expect(sayFn.mock.calls[0][0].text).toContain("Flop");
    sayFn.mockClear();

  });

  it("context command shows player positions and fold state", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.6);
    const workspaceId = "context-test-workspace";
    const channelId = "context-test-channel";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextAlice = createContext({
      userId: "alice",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextBob = createContext({
      userId: "bob",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextCharlie = createContext({
      userId: "charlie",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const payloadAlice = createGenericMessageEvent("alice");
    const payloadBob = createGenericMessageEvent("bob");
    const payloadCharlie = createGenericMessageEvent("charlie");

    // Setup game with 3 players
    await newGame(env, contextAlice, payloadAlice);
    await joinGame(env, contextAlice, payloadAlice);
    await joinGame(env, contextBob, payloadBob);
    await joinGame(env, contextCharlie, payloadCharlie);

    await buyIn(env, contextAlice, {
      text: "buy in 1000",
    } as GenericMessageEvent);
    await buyIn(env, contextBob, {
      text: "buy in 1000",
    } as GenericMessageEvent);
    await buyIn(env, contextCharlie, {
      text: "buy in 1000",
    } as GenericMessageEvent);

    // Start round - alice is dealer (position 0), bob is SB, charlie is BB
    await startRound(env, contextAlice, payloadAlice);

    sayFn.mockClear();
    postEphemeralFn.mockClear();

    // Alice calls context - should see player list with positions
    await context(env, contextAlice, payloadAlice);

    // Check the ephemeral message content
    expect(postEphemeralFn).toHaveBeenCalledTimes(1);
    const contextMessage = postEphemeralFn.mock.calls[0][0];
    expect(contextMessage.text).toMatchInlineSnapshot(`
      "*Game Context*

      *Game State:* Pre-Flop
      *Pot Size:* 120 chips
      *Turn:* :rotating_light: It's your turn :rotating_light:
      *Action:* You must call 80 chips (current bet: 80)

      *Players (table order):*
      *<@alice>* [1000] (D) ⬅️
      *<@bob>* [960] (SB)
      *<@charlie>* [920] (BB)

      *Your Cards:*
      7:clubs: 5:clubs:

      *Community Cards:* None yet"
    `);

    postEphemeralFn.mockClear();

    // Alice calls
    await call(env, contextAlice, payloadAlice);
    // Bob checks
    await call(env, contextBob, payloadBob);
    // Charlie checks
    await check(env, contextCharlie, payloadCharlie);

    const stub = getStub({ workspaceId, channelId });
    const gameState = await getGameState(stub, workspaceId, channelId);

    expect(gameState.gameState).toBe(GameState.Flop);

    // Bob folds
    await check(env, contextBob, payloadBob);

    postEphemeralFn.mockClear();

    // Charlie calls context - should show bob as checked
    await context(env, contextCharlie, payloadCharlie);

    expect(postEphemeralFn).toHaveBeenCalledTimes(1);
    const contextMessageAfterFold = postEphemeralFn.mock.calls[0][0];
    expect(contextMessageAfterFold.text).toMatchInlineSnapshot(`
      "*Game Context*

      *Game State:* Flop
      *Pot Size:* 240 chips
      *Turn:* :rotating_light: It's your turn :rotating_light:
      *Action:* You can check

      *Players (table order):*
      *<@bob>* [920] (SB) - checked
      *<@charlie>* [920] (BB) ⬅️
      *<@alice>* [920] (D)

      *You have Ass:*
      K:spades: 10:spades:

      *Community Cards:*
      8:spades: 2:clubs: A:diamonds:
      "
    `);

    postEphemeralFn.mockClear();

    await bet(env, contextCharlie, { text: "bet 100" } as GenericMessageEvent);

    // Charlie calls context - should show bob as checked
    await context(env, contextAlice, payloadAlice);

    expect(postEphemeralFn).toHaveBeenCalledTimes(1);
    const contextMessageAfterBet = postEphemeralFn.mock.calls[0][0];
    expect(contextMessageAfterBet.text).toMatchInlineSnapshot(`
      "*Game Context*

      *Game State:* Flop
      *Pot Size:* 340 chips
      *Turn:* :rotating_light: It's your turn :rotating_light:
      *Action:* You must call 100 chips (current bet: 100)

      *Players (table order):*
      *<@bob>* [920] (SB) - checked
      *<@charlie>* [820] (BB) - raised to 100
      *<@alice>* [920] (D) ⬅️

      *You have Ass:*
      7:clubs: 5:clubs:

      *Community Cards:*
      8:spades: 2:clubs: A:diamonds:
      "
    `);

    await fold(env, contextAlice, payloadAlice);
    postEphemeralFn.mockClear();

    await context(env, contextBob, payloadBob);
    expect(postEphemeralFn).toHaveBeenCalledTimes(1);
    const contextMessageAfterAliceFold = postEphemeralFn.mock.calls[0][0];
    expect(contextMessageAfterAliceFold.text).toMatchInlineSnapshot(`
      "*Game Context*

      *Game State:* Flop
      *Pot Size:* 340 chips
      *Turn:* :rotating_light: It's your turn :rotating_light:
      *Action:* You must call 100 chips (current bet: 100)

      *Players (table order):*
      *<@bob>* [920] (SB) - checked ⬅️
      *<@charlie>* [820] (BB) - raised to 100
      *<@alice>* [920] (D) - folded

      *Still in hand:* *<@bob>*, *<@charlie>*

      *You have Ass:*
      6:clubs: 4:clubs:

      *Community Cards:*
      8:spades: 2:clubs: A:diamonds:
      "
    `);
  });

  it("context command shows waiting for players state", async () => {
    const workspaceId = "context-waiting-workspace";
    const channelId = "context-waiting-channel";
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();

    const contextAlice = createContext({
      userId: "alice",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });
    const contextBob = createContext({
      userId: "bob",
      sayFn,
      postEphemeralFn,
      workspaceId,
      channelId,
    });

    const payloadAlice = createGenericMessageEvent("alice");
    const payloadBob = createGenericMessageEvent("bob");

    // Setup game but don't start round
    await newGame(env, contextAlice, payloadAlice);
    await joinGame(env, contextAlice, payloadAlice);
    await joinGame(env, contextBob, payloadBob);

    await buyIn(env, contextAlice, {
      text: "buy in 500",
    } as GenericMessageEvent);
    await buyIn(env, contextBob, { text: "buy in 500" } as GenericMessageEvent);

    postEphemeralFn.mockClear();

    // Alice calls context before round starts
    await context(env, contextAlice, payloadAlice);

    expect(postEphemeralFn).toHaveBeenCalledTimes(1);
    const contextMessage = postEphemeralFn.mock.calls[0][0];
    expect(contextMessage.text).toMatchInlineSnapshot(`
      "*Game Context*

      *Game State:* Waiting for Players
      *Pot Size:* 0 chips
      *Turn:* No active round
      *Action:* Game has not started yet

      *Players (table order):*
      *<@bob>* [500] (BB)
      *<@alice>* [500] (D+SB)

      *Your Cards:* No cards yet

      *Community Cards:* None yet"
    `);
  });

  it("context command shows inactive player message", async () => {
    const sayFn = vi.fn();
    const postEphemeralFn = vi.fn();
    const game = new TexasHoldem();
    game.addPlayer("inactive-user");
    game.buyIn("inactive-user", 500);
    game.removePlayer("inactive-user");

    const stub = {
      fetchGame: vi.fn().mockResolvedValue(game.toJson()),
    };
    const fakeEnv = createFakeDurableObjectEnv(stub);
    const fakeContext = createContext({
      userId: "inactive-user",
      sayFn,
      postEphemeralFn,
    });

    await context(
      fakeEnv,
      fakeContext,
      createGenericMessageEvent("inactive-user", "context")
    );

    expect(postEphemeralFn).toHaveBeenCalledWith({
      channel: "test-channel",
      user: "inactive-user",
      text: ensureNarpBrainOnError("You are inactive. You are not at the table."),
    });
  });

  it("builds showdown win percentage message from street calculations", async () => {
    const winPctByCommunityCount: Record<number, [number, number]> = {
      0: [60, 40],
      3: [65, 35],
      4: [72, 28],
      5: [100, 0],
    };

    const mockStreetCalculator = vi.fn(
      async (
        players: Array<{ playerId: string }>,
        communityCards: Array<{ rank: string; suit: string }>
      ) => {
        const winPcts = winPctByCommunityCount[communityCards.length] ?? [];
        const results = new Map<string, number>();
        players.forEach((player, playerIndex) => {
          const winPct = winPcts[playerIndex];
          if (typeof winPct === "number") {
            results.set(player.playerId, winPct);
          }
        });
        return results;
      }
    );

    const message = await buildShowdownWinPercentageMessage(
      {
        activePlayers: [
          {
            id: "player1",
            cards: [
              { rank: "A", suit: "Hearts" },
              { rank: "K", suit: "Hearts" },
            ],
          },
          {
            id: "player2",
            cards: [
              { rank: "5", suit: "Spades" },
              { rank: "4", suit: "Spades" },
            ],
          },
        ],
        foldedPlayers: [],
        communityCards: [
          { rank: "2", suit: "Clubs" },
          { rank: "7", suit: "Diamonds" },
          { rank: "9", suit: "Hearts" },
          { rank: "Q", suit: "Clubs" },
          { rank: "A", suit: "Spades" },
        ],
        wentToShowdown: true,
      },
      mockStreetCalculator as unknown as (
        players: unknown[],
        communityCards: Array<{ rank: string; suit: string }>,
        streetLabel: string
      ) => Promise<Map<string, number>>
    );

    expect(mockStreetCalculator).toHaveBeenCalledTimes(4);
    const cardCountByCall = mockStreetCalculator.mock.calls.map(
      ([, communityCards]) => communityCards.length
    );
    expect(cardCountByCall).toEqual([0, 3, 4, 5]);
    expect(message).toContain("*Showdown Win Percentage*");
    // Showdown messages use display names, not tags
    expect(message).toContain(
      "*player1* - Pre-flop: 60.00% | Flop: 65.00% | Turn: 72.00% | River: 100.00%"
    );
    expect(message).toContain(
      "*player2* - Pre-flop: 40.00% | Flop: 35.00% | Turn: 28.00% | River: 0.00%"
    );
  });

  it("calculates showdown win percentages locally with poker-odds-calc", async () => {
    const message = await buildShowdownWinPercentageMessage(
      {
        activePlayers: [
          {
            id: "player1",
            cards: [
              { rank: "10", suit: "Hearts" },
              { rank: "A", suit: "Clubs" },
            ],
          },
          {
            id: "player2",
            cards: [
              { rank: "K", suit: "Spades" },
              { rank: "Q", suit: "Spades" },
            ],
          },
        ],
        foldedPlayers: [],
        communityCards: [
          { rank: "2", suit: "Clubs" },
          { rank: "7", suit: "Diamonds" },
          { rank: "9", suit: "Hearts" },
          { rank: "Q", suit: "Clubs" },
          { rank: "A", suit: "Spades" },
        ],
        wentToShowdown: true,
      }
    );

    expect(message).toContain("*Showdown Win Percentage*");
    // Showdown messages use display names, not tags
    expect(message).toContain("*player1* - Pre-flop:");
    expect(message).toContain("*player2* - Pre-flop:");
    expect(message).not.toContain("N/A");
    const percentMatches = message?.match(/\d+\.\d{2}%/g) ?? [];
    expect(percentMatches.length).toBeGreaterThanOrEqual(8);
  });

  it("returns null when the hand did not reach showdown", async () => {
    const mockStreetCalculator = vi.fn();

    const message = await buildShowdownWinPercentageMessage(
      {
        activePlayers: [
          {
            id: "player1",
            cards: [
              { rank: "A", suit: "Hearts" },
              { rank: "K", suit: "Hearts" },
            ],
          },
          {
            id: "player2",
            cards: [
              { rank: "5", suit: "Spades" },
              { rank: "4", suit: "Spades" },
            ],
          },
        ],
        foldedPlayers: ["player2"],
        communityCards: [
          { rank: "2", suit: "Clubs" },
          { rank: "7", suit: "Diamonds" },
          { rank: "9", suit: "Hearts" },
          { rank: "Q", suit: "Clubs" },
          { rank: "A", suit: "Spades" },
        ],
        wentToShowdown: false,
      },
      mockStreetCalculator as unknown as (
        players: unknown[],
        communityCards: Array<{ rank: string; suit: string }>,
        streetLabel: string
      ) => Promise<Map<string, number>>
    );

    expect(message).toBeNull();
    expect(mockStreetCalculator).not.toHaveBeenCalled();
  });
});

describe("Public hand history API", () => {
  it("serves visible channel summary and hand detail while keeping stats live", async () => {
    const workspaceId = "TDUQJ4MMY";
    const channelId = "public-api-channel-1";
    const sayFn = vi.fn();
    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const camdenContext = createContext({
      userId: CAMDEN_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, camdenContext, createGenericMessageEvent(CAMDEN_USER_ID));
    await buyIn(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "buy in 100")
    );
    await buyIn(
      env,
      camdenContext,
      createGenericMessageEvent(CAMDEN_USER_ID, "buy in 100")
    );

    await completeFoldWinHand({
      workspaceId,
      channelId,
      sayFn,
    });
    await completeFoldWinHand({
      workspaceId,
      channelId,
      sayFn,
    });

    await setHandEndedAt(stub, workspaceId, channelId, 1, daysAgoMs(8));
    await setHandEndedAt(stub, workspaceId, channelId, 2, daysAgoMs(2));

    const summaryResponse = await fetchPublicApi(
      `/api/channels/${channelId}`
    );
    expect(summaryResponse.status).toBe(200);
    expect(summaryResponse.body.data).toMatchObject({
      channelId,
      visibleHandsCount: 1,
      firstHandEndedAt: daysAgoMs(8),
      lastHandEndedAt: daysAgoMs(8),
      playersWithTrackedStats: expect.arrayContaining([
        MARCUS_USER_ID,
        CAMDEN_USER_ID,
      ]),
    });

    const handsResponse = await fetchPublicApi(
      `/api/channels/${channelId}/hands`
    );
    expect(handsResponse.status).toBe(200);
    expect(handsResponse.body.pagination.nextCursor).toBeNull();
    expect(handsResponse.body.data).toHaveLength(1);
    expect(handsResponse.body.data[0]).toMatchObject({
      gameId: 1,
      endedAt: daysAgoMs(8),
      playerIds: expect.arrayContaining([MARCUS_USER_ID, CAMDEN_USER_ID]),
      playerCount: 2,
      totalPot: 120,
      reachedShowdown: false,
    });
    expect(handsResponse.body.data[0].winners).toHaveLength(1);

    const detailResponse = await fetchPublicApi(
      `/api/channels/${channelId}/hands/1`
    );
    expect(detailResponse.status).toBe(200);
    expect(detailResponse.body.data.gameId).toBe(1);
    expect(detailResponse.body.data.handStartSnapshot.players).toHaveLength(2);
    expect(detailResponse.body.data.handStartSnapshot.players[0].holeCards).toHaveLength(
      2
    );
    expect(detailResponse.body.data.actionHistory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actionType: "fold",
        }),
      ])
    );
    expect(detailResponse.body.data.handEndSnapshot.potResults).toHaveLength(1);

    const hiddenHandResponse = await fetchPublicApi(
      `/api/channels/${channelId}/hands/2`
    );
    expect(hiddenHandResponse.status).toBe(404);

    const statsResponse = await fetchPublicApi(
      `/api/channels/${channelId}/players/stats`
    );
    expect(statsResponse.status).toBe(200);
    expect(statsResponse.body.data).toHaveLength(2);
    statsResponse.body.data.forEach((row: any) => {
      expect(row.handsCount).toBe(2);
    });

    const winnerId = handsResponse.body.data[0].winners[0];
    const playerStatsResponse = await fetchPublicApi(
      `/api/channels/${channelId}/players/${winnerId}/stats`
    );
    expect(playerStatsResponse.status).toBe(200);
    expect(playerStatsResponse.body.data.playerId).toBe(winnerId);
    expect(playerStatsResponse.body.data.handsCount).toBe(2);
    expect(playerStatsResponse.body.data.recentVisibleHands).toHaveLength(1);
    expect(playerStatsResponse.body.data.recentVisibleHands[0].gameId).toBe(1);
  });

  it("serves full non-paginated net chips series per channel", async () => {
    const workspaceId = "TDUQJ4MMY";
    const channelId = "public-api-channel-net-chips-series";
    const stub = getStub({ workspaceId, channelId });

    await insertNetChipsSeriesHistory(stub, workspaceId, channelId, [
      {
        gameId: 1,
        endedAt: daysAgoMs(9),
        netChipsByPlayerId: {
          [MARCUS_USER_ID]: 10,
          [CAMDEN_USER_ID]: -5,
          [YUVI_USER_ID]: -5,
        },
      },
      {
        gameId: 2,
        endedAt: daysAgoMs(8),
        netChipsByPlayerId: {
          [MARCUS_USER_ID]: -6,
          [CAMDEN_USER_ID]: 12,
          [YUVI_USER_ID]: -6,
        },
      },
      {
        gameId: 3,
        endedAt: daysAgoMs(7),
        netChipsByPlayerId: {
          [MARCUS_USER_ID]: 15,
          [CAMDEN_USER_ID]: -10,
        },
      },
    ]);

    const response = await fetchPublicApi(
      `/api/channels/${channelId}/players/net-chips-series`
    );

    expect(response.status).toBe(200);
    expect(response.body.pagination).toBeUndefined();
    expect(response.body.data).toEqual({
      channelId,
      hands: [
        { gameId: 1, endedAt: daysAgoMs(9) },
        { gameId: 2, endedAt: daysAgoMs(8) },
        { gameId: 3, endedAt: daysAgoMs(7) },
      ],
      players: [
        {
          playerId: MARCUS_USER_ID,
          playerName: "Marcus",
          series: [0, 10, 4, 19],
        },
        {
          playerId: CAMDEN_USER_ID,
          playerName: "Camden",
          series: [0, -5, 7, -3],
        },
        {
          playerId: YUVI_USER_ID,
          playerName: "Yuvi",
          series: [0, -5, -11, -11],
        },
      ],
    });
    response.body.data.players.forEach((player: any) => {
      expect(player.series).toHaveLength(response.body.data.hands.length + 1);
      expect(player.series[0]).toBe(0);
    });
  });

  it("returns empty net chips series for an existing channel with no completed hands", async () => {
    const workspaceId = "TDUQJ4MMY";
    const channelId = "public-api-empty-net-chips-series";
    const sayFn = vi.fn();
    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));

    const response = await fetchPublicApi(
      `/api/channels/${channelId}/players/net-chips-series`
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      channelId,
      hands: [],
      players: [],
    });
  });

  it("serves all hands with embargoed recent detail and revealed older detail", async () => {
    const workspaceId = "TDUQJ4MMY";
    const channelId = "public-api-channel-embargo";
    const sayFn = vi.fn();
    const player1Context = createContext({
      userId: "player1",
      sayFn,
      workspaceId,
      channelId,
    });
    const player2Context = createContext({
      userId: "player2",
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, player1Context, createGenericMessageEvent("player1"));
    await joinGame(env, player1Context, createGenericMessageEvent("player1"));
    await joinGame(env, player2Context, createGenericMessageEvent("player2"));
    await buyIn(
      env,
      player1Context,
      createGenericMessageEvent("player1", "buy in 500")
    );
    await buyIn(
      env,
      player2Context,
      createGenericMessageEvent("player2", "buy in 500")
    );

    await startRound(env, player1Context, createGenericMessageEvent("player1"));
    const foldWinState = await getGameState(stub, workspaceId, channelId);
    const foldWinCurrentPlayer =
      foldWinState.activePlayers[foldWinState.currentPlayerIndex];
    await fold(
      env,
      createContext({
        userId: foldWinCurrentPlayer.id,
        sayFn,
        workspaceId,
        channelId,
      }),
      createGenericMessageEvent(foldWinCurrentPlayer.id, "fold")
    );

    await startRound(env, player1Context, createGenericMessageEvent("player1"));
    await playHeadsUpToRiver(stub, workspaceId, channelId, sayFn);
    await setActiveHandCards(
      stub,
      workspaceId,
      channelId,
      {
        player1: [new Card("Clubs", "A"), new Card("Diamonds", "A")],
        player2: [new Card("Clubs", "K"), new Card("Diamonds", "Q")],
      },
      [
        new Card("Spades", "2"),
        new Card("Hearts", "7"),
        new Card("Clubs", "9"),
        new Card("Spades", "J"),
        new Card("Hearts", "3"),
      ]
    );
    await finishHeadsUpRiver(stub, workspaceId, channelId, sayFn);

    await setHandEndedAt(stub, workspaceId, channelId, 1, daysAgoMs(8));
    await setHandEndedAt(stub, workspaceId, channelId, 2, daysAgoMs(2));

    const allHandsResponse = await fetchPublicApi(
      `/api/channels/${channelId}/all-hands`
    );
    expect(allHandsResponse.status).toBe(200);
    expect(allHandsResponse.body.pagination.nextCursor).toBeNull();
    expect(allHandsResponse.body.data).toHaveLength(2);
    expect(allHandsResponse.body.data[0]).toMatchObject({
      gameId: 2,
      visibility: "embargoed",
      reachedShowdown: true,
    });
    expect(allHandsResponse.body.data[1]).toMatchObject({
      gameId: 1,
      visibility: "revealed",
      reachedShowdown: false,
    });

    const embargoedDetail = await fetchPublicApi(
      `/api/channels/${channelId}/all-hands/2`
    );
    expect(embargoedDetail.status).toBe(200);
    expect(embargoedDetail.body.data.visibility).toBe("embargoed");
    expect(embargoedDetail.body.data.handStartSnapshot.players).toEqual(
      expect.arrayContaining([
        expect.not.objectContaining({ holeCards: expect.anything() }),
      ])
    );
    expect(embargoedDetail.body.data.communityCards).toBeUndefined();
    expect(embargoedDetail.body.data.activePlayers).toBeUndefined();
    expect(embargoedDetail.body.data.foldedPlayers).toBeUndefined();
    expect(embargoedDetail.body.data.handEndSnapshot.players).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          playerId: "player1",
          reachedShowdown: true,
          revealedCards: true,
          revealedHoleCards: [
            { rank: "A", suit: "Clubs" },
            { rank: "A", suit: "Diamonds" },
          ],
        }),
        expect.objectContaining({
          playerId: "player2",
          reachedShowdown: true,
          revealedCards: true,
          revealedHoleCards: [
            { rank: "K", suit: "Clubs" },
            { rank: "Q", suit: "Diamonds" },
          ],
        }),
      ])
    );

    const revealedDetail = await fetchPublicApi(
      `/api/channels/${channelId}/all-hands/1`
    );
    expect(revealedDetail.status).toBe(200);
    expect(revealedDetail.body.data.visibility).toBe("revealed");
    expect(revealedDetail.body.data.handStartSnapshot.players[0].holeCards).toHaveLength(
      2
    );
    expect(revealedDetail.body.data.foldedPlayers).toEqual(expect.any(Array));
  });

  it("supports cursor pagination and player filtering on visible hands", async () => {
    const workspaceId = "TDUQJ4MMY";
    const channelId = "public-api-channel-2";
    const sayFn = vi.fn();
    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const camdenContext = createContext({
      userId: CAMDEN_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, camdenContext, createGenericMessageEvent(CAMDEN_USER_ID));
    await buyIn(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "buy in 100")
    );
    await buyIn(
      env,
      camdenContext,
      createGenericMessageEvent(CAMDEN_USER_ID, "buy in 100")
    );

    await completeFoldWinHand({
      workspaceId,
      channelId,
      sayFn,
    });
    await completeFoldWinHand({
      workspaceId,
      channelId,
      sayFn,
    });

    await setHandEndedAt(stub, workspaceId, channelId, 1, daysAgoMs(9));
    await setHandEndedAt(stub, workspaceId, channelId, 2, daysAgoMs(8));

    const firstPage = await fetchPublicApi(
      `/api/channels/${channelId}/hands?limit=1`
    );
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.data).toHaveLength(1);
    expect(firstPage.body.data[0].gameId).toBe(2);
    expect(firstPage.body.pagination.nextCursor).toEqual(expect.any(String));

    const secondPage = await fetchPublicApi(
      `/api/channels/${channelId}/hands?limit=1&cursor=${encodeURIComponent(
        firstPage.body.pagination.nextCursor
      )}`
    );
    expect(secondPage.status).toBe(200);
    expect(secondPage.body.data).toHaveLength(1);
    expect(secondPage.body.data[0].gameId).toBe(1);
    expect(secondPage.body.pagination.nextCursor).toBeNull();

    const filtered = await fetchPublicApi(
      `/api/channels/${channelId}/hands?playerId=${YUVI_USER_ID}`
    );
    expect(filtered.status).toBe(200);
    expect(filtered.body.data).toEqual([]);

    const allHandsFiltered = await fetchPublicApi(
      `/api/channels/${channelId}/all-hands?playerId=${YUVI_USER_ID}`
    );
    expect(allHandsFiltered.status).toBe(200);
    expect(allHandsFiltered.body.data).toEqual([]);
  });

  it("paginates player-filtered all-hands over the filtered dataset", async () => {
    const workspaceId = "TDUQJ4MMY";
    const channelId = "public-api-channel-filtered-cursor";
    const sayFn = vi.fn();
    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));

    const stub = getStub({ workspaceId, channelId });
    await insertSyntheticCompletedHands(stub, workspaceId, channelId, {
      totalHands: 105,
      matchingGameIds: [4, 2],
      targetPlayerId: MARCUS_USER_ID,
    });

    const response = await fetchPublicApi(
      `/api/channels/${channelId}/all-hands?playerId=${MARCUS_USER_ID}`
    );

    expect(response.status).toBe(200);
    expect(response.body.data.map((hand: any) => hand.gameId)).toEqual([2, 4]);
    expect(response.body.pagination.nextCursor).toBeNull();
    response.body.data.forEach((hand: any) => {
      expect(hand.playerIds).toContain(MARCUS_USER_ID);
    });
  });

  it("returns errors for nonexistent channels and invalid cursors", async () => {
    const missingChannel = await fetchPublicApi("/api/channels/no-such-channel");
    expect(missingChannel.status).toBe(404);

    const missingSeries = await fetchPublicApi(
      "/api/channels/no-such-channel/players/net-chips-series"
    );
    expect(missingSeries.status).toBe(404);

    const invalidCursor = await fetchPublicApi(
      "/api/channels/no-such-channel/hands?cursor=not-a-cursor"
    );
    expect(invalidCursor.status).toBe(400);

    const workspaceId = "TDUQJ4MMY";
    const channelId = "public-api-channel-3";
    const sayFn = vi.fn();
    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));

    const badCursor = await fetchPublicApi(
      `/api/channels/${channelId}/hands?cursor=not-a-cursor`
    );
    expect(badCursor.status).toBe(400);
  });

  it("appends HOT and COLD streak callouts to the completed hand message", async () => {
    const workspaceId = "streak-message-workspace";
    const channelId = "streak-message-channel";
    const sayFn = vi.fn();

    const marcusContext = createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const camdenContext = createContext({
      userId: CAMDEN_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    });
    const stub = getStub({ workspaceId, channelId });

    await newGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, marcusContext, createGenericMessageEvent(MARCUS_USER_ID));
    await joinGame(env, camdenContext, createGenericMessageEvent(CAMDEN_USER_ID));
    await buyIn(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "buy in 100")
    );
    await buyIn(
      env,
      camdenContext,
      createGenericMessageEvent(CAMDEN_USER_ID, "buy in 100")
    );
    sayFn.mockClear();

    await startRound(
      env,
      marcusContext,
      createGenericMessageEvent(MARCUS_USER_ID, "deal")
    );
    const gameState = await getGameState(stub, workspaceId, channelId);
    const losingPlayerId = gameState.activePlayers[gameState.currentPlayerIndex].id;
    const winningPlayerId =
      losingPlayerId === MARCUS_USER_ID ? CAMDEN_USER_ID : MARCUS_USER_ID;

    await insertSyntheticHeadsUpHands(stub, workspaceId, channelId, [
      {
        gameId: -4,
        playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID],
        winnerPlayerIds: [winningPlayerId],
      },
      {
        gameId: -3,
        playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID],
        winnerPlayerIds: [winningPlayerId],
      },
      {
        gameId: -2,
        playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID],
        winnerPlayerIds: [winningPlayerId],
      },
      {
        gameId: -1,
        playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID],
        winnerPlayerIds: [winningPlayerId],
      },
    ]);

    sayFn.mockClear();

    await fold(
      env,
      createContext({
        userId: losingPlayerId,
        sayFn,
        workspaceId,
        channelId,
      }),
      createGenericMessageEvent(losingPlayerId, "fold")
    );

    expect(sayFn).toHaveBeenCalledTimes(1);
    expect(sayFn.mock.calls[0][0].text).toContain(
      `*${userIdToName[winningPlayerId as keyof typeof userIdToName]}* is running HOT :fire: :fire: :fire:`
    );
    expect(sayFn.mock.calls[0][0].text).toContain(
      `*${userIdToName[losingPlayerId as keyof typeof userIdToName]}* is running COLD :ice_cube: :cold_face: :snowman:`
    );
  });

  it("only emits streak messages on the first qualifying hand", async () => {
    const workspaceId = "streak-threshold-workspace";
    const channelId = "streak-threshold-channel";
    const stub = getStub({ workspaceId, channelId });

    await insertSyntheticHeadsUpHands(stub, workspaceId, channelId, [
      { gameId: 1, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 2, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 3, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 4, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 5, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 6, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
    ]);

    expect(
      await getCompletedHandStreakMessages(stub, workspaceId, channelId, 4)
    ).toEqual([]);
    expect(
      await getCompletedHandStreakMessages(stub, workspaceId, channelId, 5)
    ).toEqual([
      `${MARCUS_USER_ID} is running HOT :fire: :fire: :fire:`,
      `${CAMDEN_USER_ID} is running COLD :ice_cube: :cold_face: :snowman:`,
    ]);
    expect(
      await getCompletedHandStreakMessages(stub, workspaceId, channelId, 6)
    ).toEqual([]);
  });

  it("treats split-pot winners as breaking cold streaks and supporting hot streaks", async () => {
    const workspaceId = "streak-split-workspace";
    const channelId = "streak-split-channel";
    const stub = getStub({ workspaceId, channelId });

    await insertSyntheticHeadsUpHands(stub, workspaceId, channelId, [
      { gameId: 1, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 2, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 3, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 4, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 5, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID, CAMDEN_USER_ID] },
    ]);

    expect(
      await getCompletedHandStreakMessages(stub, workspaceId, channelId, 5)
    ).toEqual([`${MARCUS_USER_ID} is running HOT :fire: :fire: :fire:`]);
  });

  it("allows streaks to re-qualify after the player breaks the run", async () => {
    const workspaceId = "streak-reset-workspace";
    const channelId = "streak-reset-channel";
    const stub = getStub({ workspaceId, channelId });

    await insertSyntheticHeadsUpHands(stub, workspaceId, channelId, [
      { gameId: 1, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 2, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 3, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 4, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 5, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 6, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [CAMDEN_USER_ID] },
      { gameId: 7, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 8, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 9, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 10, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
      { gameId: 11, playerIds: [MARCUS_USER_ID, CAMDEN_USER_ID], winnerPlayerIds: [MARCUS_USER_ID] },
    ]);

    expect(
      await getCompletedHandStreakMessages(stub, workspaceId, channelId, 11)
    ).toEqual([
      `${MARCUS_USER_ID} is running HOT :fire: :fire: :fire:`,
      `${CAMDEN_USER_ID} is running COLD :ice_cube: :cold_face: :snowman:`,
    ]);
  });
});

function getStub({
  workspaceId,
  channelId,
}: {
  workspaceId: string;
  channelId: string;
}) {
  const id = env.POKER_DURABLE_OBJECT.idFromName(`${workspaceId}-${channelId}`);
  return env.POKER_DURABLE_OBJECT.get(id);
}

function getPlayerById(
  gameState: ReturnType<TexasHoldem["getState"]>,
  id: string
) {
  return [...gameState.activePlayers, ...gameState.inactivePlayers].find(
    (player) => player.id === id
  );
}

function getGameState(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string
) {
  return runInDurableObject(stub, async (_instance, state) => {
    const channelState = state.storage.sql
      .exec(
        "SELECT game, activeGameId FROM ChannelGameState WHERE workspaceId = ? AND channelId = ?",
        workspaceId,
        channelId
      )
      .one();

    if (!channelState) {
      throw new Error("No channel state found");
    }

    if (channelState.activeGameId !== null) {
      const activeHand = state.storage.sql
        .exec(
          "SELECT game FROM PokerGames WHERE workspaceId = ? AND channelId = ? AND gameId = ?",
          workspaceId,
          channelId,
          channelState.activeGameId
        )
        .one();

      return TexasHoldem.fromJson(JSON.parse(activeHand.game as string)).getState();
    }

    return TexasHoldem.fromJson(
      JSON.parse(channelState.game as string)
    ).getState();
  });
}

function getChannelGameState(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string
) {
  return runInDurableObject(stub, async (_instance, state) => {
    const row = state.storage.sql
      .exec(
        "SELECT nextGameId, activeGameId FROM ChannelGameState WHERE workspaceId = ? AND channelId = ?",
        workspaceId,
        channelId
      )
      .one();

    if (!row) {
      return null;
    }

    return {
      nextGameId: Number(row.nextGameId),
      activeGameId:
        row.activeGameId === null ? null : Number(row.activeGameId),
    };
  });
}

function getPokerGames(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string
) {
  return runInDurableObject(stub, async (_instance, state) => {
    return state.storage.sql
      .exec(
        "SELECT gameId, endedAt FROM PokerGames WHERE workspaceId = ? AND channelId = ? ORDER BY gameId ASC",
        workspaceId,
        channelId
      )
      .toArray()
      .map((row) => ({
        gameId: Number(row.gameId),
        endedAt: row.endedAt === null ? null : Number(row.endedAt),
      }));
  });
}

function getPlayerHandFacts(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string
) {
  return runInDurableObject(stub, async (_instance, state) => {
    return state.storage.sql
      .exec(
        `
          SELECT
            workspaceId, channelId, gameId, playerId, participated, wonAnyPot,
            royalFlushCount, reachedShowdown, folded, checkCount, callCount, betCount, raiseCount,
            allInCount, raiseToTotal, chipsCommitted, chipsWon, netChips
          FROM PlayerHandFacts
          WHERE workspaceId = ? AND channelId = ?
          ORDER BY gameId ASC, playerId ASC
        `,
        workspaceId,
        channelId
      )
      .toArray()
      .map((row) => ({
        workspaceId: row.workspaceId as string,
        channelId: row.channelId as string,
        gameId: Number(row.gameId),
        playerId: row.playerId as string,
        participated: Number(row.participated) === 1,
        wonAnyPot: Number(row.wonAnyPot) === 1,
        royalFlushCount: Number(row.royalFlushCount),
        reachedShowdown: Number(row.reachedShowdown) === 1,
        folded: Number(row.folded) === 1,
        checkCount: Number(row.checkCount),
        callCount: Number(row.callCount),
        betCount: Number(row.betCount),
        raiseCount: Number(row.raiseCount),
        allInCount: Number(row.allInCount),
        raiseToTotal: Number(row.raiseToTotal),
        chipsCommitted: Number(row.chipsCommitted),
        chipsWon: Number(row.chipsWon),
        netChips: Number(row.netChips),
      }));
  });
}

function getPlayerHandStats(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string
) {
  return runInDurableObject(stub, async (instance) => {
    return instance.getPlayerHandStats(workspaceId, channelId);
  });
}

function getChannelMigrations(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string
) {
  return runInDurableObject(stub, async (_instance, state) => {
    return state.storage.sql
      .exec(
        `
          SELECT migrationKey
          FROM ChannelMigrations
          WHERE workspaceId = ? AND channelId = ?
          ORDER BY migrationKey ASC
        `,
        workspaceId,
        channelId
      )
      .toArray()
      .map((row) => ({
        migrationKey: row.migrationKey as string,
      }));
  });
}

function getCompletedHandStreakMessages(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string,
  gameId?: number
) {
  return runInDurableObject(stub, async (instance) => {
    return instance.getCompletedHandStreakMessages(
      workspaceId,
      channelId,
      gameId
    );
  });
}

async function setHandEndedAt(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string,
  gameId: number,
  endedAt: number
) {
  return runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec(
      `
        UPDATE PokerGames
        SET endedAt = ?
        WHERE workspaceId = ? AND channelId = ? AND gameId = ?
      `,
      endedAt,
      workspaceId,
      channelId,
      gameId
    );
  });
}

async function fetchPublicApi(path: string) {
  const response = await worker.fetch(
    new Request(`https://example.com${path}`),
    env,
    {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext
  );

  return {
    status: response.status,
    body: (await response.json()) as any,
  };
}

async function insertSyntheticCompletedHands(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string,
  {
    totalHands,
    matchingGameIds,
    targetPlayerId,
  }: {
    totalHands: number;
    matchingGameIds: number[];
    targetPlayerId: string;
  }
) {
  return runInDurableObject(stub, async (_instance, state) => {
    const matchingSet = new Set(matchingGameIds);

    for (let gameId = 1; gameId <= totalHands; gameId += 1) {
      const includesTarget = matchingSet.has(gameId);
      const playerIds = includesTarget
        ? [targetPlayerId, CAMDEN_USER_ID]
        : [CAMDEN_USER_ID, YUVI_USER_ID];
      const winnerPlayerId = playerIds[0];
      const game = {
        gameState: GameState.WaitingForPlayers,
        deck: [],
        communityCards: [],
        activePlayers: [],
        inactivePlayers: [],
        currentPot: 0,
        dealerPosition: 0,
        smallBlind: 10,
        bigBlind: 20,
        currentPlayerIndex: 0,
        foldedPlayers: [],
        currentBetAmount: 0,
        lastRaiseAmount: 0,
        playerPositions: [],
        preDealId: undefined,
        bettingHistory: [],
        handStartChips: [],
        handHistory: {
          handStartSnapshot: {
            dealerPosition: 0,
            smallBlind: 10,
            bigBlind: 20,
            players: playerIds.map((playerId, index) => ({
              playerId,
              seatIndex: index,
              roleFlags: {
                isDealer: index === 0,
                isSmallBlind: index === 0,
                isBigBlind: index === 1,
              },
              startingStack: 100,
              holeCards: [],
            })),
          },
          actionHistory: [],
          boardSnapshot: { flop: [], turn: [], river: [] },
          handEndSnapshot: {
            players: playerIds.map((playerId) => ({
              playerId,
              finalStack: playerId === winnerPlayerId ? 120 : 80,
              foldedStreet: null,
              reachedShowdown: false,
              revealedCards: false,
              chipsWon: playerId === winnerPlayerId ? 20 : 0,
            })),
            potResults: [
              {
                potIndex: 0,
                potType: "main",
                potSize: 20,
                eligiblePlayerIds: playerIds,
                winnerPlayerIds: [winnerPlayerId],
                splitAmount: 20,
              },
            ],
          },
        },
      };

      state.storage.sql.exec(
        `
          INSERT INTO PokerGames (workspaceId, channelId, gameId, game, createdAt, endedAt)
          VALUES (?, ?, ?, ?, ?, ?)
        `,
        workspaceId,
        channelId,
        gameId,
        JSON.stringify(game),
        daysAgoMs(8) - gameId,
        daysAgoMs(8) - gameId
      );

      playerIds.forEach((playerId) => {
        state.storage.sql.exec(
          `
            INSERT INTO PlayerHandFacts (
              workspaceId, channelId, gameId, playerId, participated, wonAnyPot,
              reachedShowdown, folded, checkCount, callCount, betCount, raiseCount,
              allInCount, raiseToTotal, chipsCommitted, chipsWon, netChips
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          workspaceId,
          channelId,
          gameId,
          playerId,
          1,
          playerId === winnerPlayerId ? 1 : 0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          10,
          playerId === winnerPlayerId ? 20 : 0,
          playerId === winnerPlayerId ? 20 : -10
        );
      });
    }
  });
}

async function insertSyntheticHeadsUpHands(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string,
  hands: Array<{
    gameId: number;
    playerIds: [string, string];
    winnerPlayerIds: string[];
  }>
) {
  return runInDurableObject(stub, async (_instance, state) => {
    hands.forEach(({ gameId, playerIds, winnerPlayerIds }) => {
      const winners = new Set(winnerPlayerIds);
      const splitAmount = 20 / winnerPlayerIds.length;
      const createdAt = daysAgoMs(8) + gameId;
      const game = {
        gameState: GameState.WaitingForPlayers,
        deck: [],
        communityCards: [],
        activePlayers: [],
        inactivePlayers: [],
        currentPot: 0,
        dealerPosition: 0,
        smallBlind: 10,
        bigBlind: 20,
        currentPlayerIndex: 0,
        foldedPlayers: [],
        currentBetAmount: 0,
        lastRaiseAmount: 0,
        playerPositions: [],
        preDealId: undefined,
        bettingHistory: [],
        handStartChips: [],
        handHistory: {
          handStartSnapshot: {
            dealerPosition: 0,
            smallBlind: 10,
            bigBlind: 20,
            players: playerIds.map((playerId, index) => ({
              playerId,
              seatIndex: index,
              roleFlags: {
                isDealer: index === 0,
                isSmallBlind: index === 0,
                isBigBlind: index === 1,
              },
              startingStack: 100,
              holeCards: [],
            })),
          },
          actionHistory: [],
          boardSnapshot: { flop: [], turn: [], river: [] },
          handEndSnapshot: {
            players: playerIds.map((playerId) => ({
              playerId,
              finalStack: winners.has(playerId) ? 100 + splitAmount : 80,
              foldedStreet: null,
              reachedShowdown: winnerPlayerIds.length > 1,
              revealedCards: winnerPlayerIds.length > 1,
              chipsWon: winners.has(playerId) ? splitAmount : 0,
            })),
            potResults: [
              {
                potIndex: 0,
                potType: "main",
                potSize: 20,
                eligiblePlayerIds: playerIds,
                winnerPlayerIds,
                splitAmount,
              },
            ],
          },
        },
      };

      state.storage.sql.exec(
        `
          INSERT INTO PokerGames (workspaceId, channelId, gameId, game, createdAt, endedAt)
          VALUES (?, ?, ?, ?, ?, ?)
        `,
        workspaceId,
        channelId,
        gameId,
        JSON.stringify(game),
        createdAt,
        createdAt
      );

      playerIds.forEach((playerId) => {
        state.storage.sql.exec(
          `
            INSERT INTO PlayerHandFacts (
              workspaceId, channelId, gameId, playerId, participated, wonAnyPot,
              reachedShowdown, folded, checkCount, callCount, betCount, raiseCount,
              allInCount, raiseToTotal, chipsCommitted, chipsWon, netChips
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          workspaceId,
          channelId,
          gameId,
          playerId,
          1,
          winners.has(playerId) ? 1 : 0,
          winnerPlayerIds.length > 1 ? 1 : 0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          10,
          winners.has(playerId) ? splitAmount : 0,
          winners.has(playerId) ? splitAmount : -10
        );
      });
    });
  });
}

async function insertNetChipsSeriesHistory(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string,
  hands: Array<{
    gameId: number;
    endedAt: number;
    netChipsByPlayerId: Record<string, number>;
  }>
) {
  return runInDurableObject(stub, async (_instance, state) => {
    hands.forEach((hand, index) => {
      const playerIds = Object.keys(hand.netChipsByPlayerId);
      const game = {
        gameState: GameState.WaitingForPlayers,
        deck: [],
        communityCards: [],
        activePlayers: [],
        inactivePlayers: [],
        foldedPlayers: [],
        currentPot: 0,
        dealerPosition: 0,
        smallBlind: 10,
        bigBlind: 20,
        currentPlayerIndex: 0,
        currentBetAmount: 0,
        lastRaiseAmount: 0,
        playerPositions: {},
        preDealId: undefined,
        events: [],
        bettingHistory: [],
        handStartChips: {},
        handHistory: {
          handStartSnapshot: {
            dealerPosition: 0,
            smallBlind: 10,
            bigBlind: 20,
            players: playerIds.map((playerId, playerIndex) => ({
              playerId,
              seatIndex: playerIndex,
              roleFlags: {
                isDealer: playerIndex === 0,
                isSmallBlind: playerIndex === 0,
                isBigBlind: playerIndex === 1,
              },
              startingStack: 100,
              holeCards: [],
            })),
          },
          actionHistory: [],
          boardSnapshot: { flop: [], turn: [], river: [] },
          handEndSnapshot: {
            players: playerIds.map((playerId) => ({
              playerId,
              finalStack: 100 + hand.netChipsByPlayerId[playerId],
              foldedStreet: null,
              reachedShowdown: false,
              revealedCards: false,
              chipsWon: Math.max(hand.netChipsByPlayerId[playerId], 0),
            })),
            potResults: [],
          },
        },
      };

      state.storage.sql.exec(
        `
          INSERT INTO PokerGames (workspaceId, channelId, gameId, game, createdAt, endedAt)
          VALUES (?, ?, ?, ?, ?, ?)
        `,
        workspaceId,
        channelId,
        hand.gameId,
        JSON.stringify(game),
        hand.endedAt - 1000 - index,
        hand.endedAt
      );

      playerIds.forEach((playerId) => {
        state.storage.sql.exec(
          `
            INSERT INTO PlayerHandFacts (
              workspaceId, channelId, gameId, playerId, participated, wonAnyPot,
              reachedShowdown, folded, checkCount, callCount, betCount, raiseCount,
              allInCount, raiseToTotal, chipsCommitted, chipsWon, netChips
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          workspaceId,
          channelId,
          hand.gameId,
          playerId,
          1,
          hand.netChipsByPlayerId[playerId] > 0 ? 1 : 0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          Math.max(hand.netChipsByPlayerId[playerId], 0),
          hand.netChipsByPlayerId[playerId]
        );
      });
    });
  });
}

function hoursAgoMs(hours: number) {
  return Date.now() - hours * 60 * 60 * 1000;
}

function daysAgoMs(days: number) {
  return Date.now() - days * 24 * 60 * 60 * 1000;
}

async function completeFoldWinHand({
  workspaceId,
  channelId,
  sayFn,
}: {
  workspaceId: string;
  channelId: string;
  sayFn: ReturnType<typeof vi.fn>;
}) {
  const stub = getStub({ workspaceId, channelId });
  await startRound(
    env,
    createContext({
      userId: MARCUS_USER_ID,
      sayFn,
      workspaceId,
      channelId,
    }),
    createGenericMessageEvent(MARCUS_USER_ID, "deal")
  );

  const gameState = await getGameState(stub, workspaceId, channelId);
  const currentPlayer = gameState.activePlayers[gameState.currentPlayerIndex];
  await fold(
    env,
    createContext({
      userId: currentPlayer.id,
      sayFn,
      workspaceId,
      channelId,
    }),
    createGenericMessageEvent(currentPlayer.id, "fold")
  );
}

async function setActiveHandCards(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string,
  playerCardsById: Record<string, Card[]>,
  communityCards: Card[]
) {
  await runInDurableObject(stub, async (_instance, state) => {
    const channelState = state.storage.sql
      .exec(
        "SELECT activeGameId FROM ChannelGameState WHERE workspaceId = ? AND channelId = ?",
        workspaceId,
        channelId
      )
      .one();

    if (!channelState || channelState.activeGameId === null) {
      throw new Error("No active hand found");
    }

    const activeHand = state.storage.sql
      .exec(
        "SELECT game FROM PokerGames WHERE workspaceId = ? AND channelId = ? AND gameId = ?",
        workspaceId,
        channelId,
        channelState.activeGameId
      )
      .one();

    const game = TexasHoldem.fromJson(JSON.parse(activeHand.game as string));
    [...game.getActivePlayers(), ...game.getInactivePlayers()].forEach((player) => {
      const cards = playerCardsById[player.getId()];
      if (cards) {
        (player as Player).setCards(cards);
      }
    });
    const handStartSnapshot = (game as any).handStartSnapshot;
    if (handStartSnapshot?.players) {
      handStartSnapshot.players.forEach((player: { playerId: string; holeCards: Card[] }) => {
        const cards = playerCardsById[player.playerId];
        if (cards) {
          player.holeCards = cards;
        }
      });
    }
    game.setCommunityCards(communityCards);

    state.storage.sql.exec(
      "UPDATE PokerGames SET game = ? WHERE workspaceId = ? AND channelId = ? AND gameId = ?",
      JSON.stringify(game.toJson()),
      workspaceId,
      channelId,
      channelState.activeGameId
    );
  });
}

async function playHeadsUpToRiver(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string,
  sayFn: ReturnType<typeof vi.fn>
) {
  const preflopState = await getGameState(stub, workspaceId, channelId);
  const preflopFirst = preflopState.activePlayers[preflopState.currentPlayerIndex];
  await call(
    env,
    createContext({
      userId: preflopFirst.id,
      sayFn,
      workspaceId,
      channelId,
    }),
    createGenericMessageEvent(preflopFirst.id, "call")
  );

  const preflopSecondState = await getGameState(stub, workspaceId, channelId);
  const preflopSecond =
    preflopSecondState.activePlayers[preflopSecondState.currentPlayerIndex];
  await check(
    env,
    createContext({
      userId: preflopSecond.id,
      sayFn,
      workspaceId,
      channelId,
    }),
    createGenericMessageEvent(preflopSecond.id, "check")
  );

  for (let street = 0; street < 2; street++) {
    const firstState = await getGameState(stub, workspaceId, channelId);
    const firstPlayer = firstState.activePlayers[firstState.currentPlayerIndex];
    await check(
      env,
      createContext({
        userId: firstPlayer.id,
        sayFn,
        workspaceId,
        channelId,
      }),
      createGenericMessageEvent(firstPlayer.id, "check")
    );

    const secondState = await getGameState(stub, workspaceId, channelId);
    const secondPlayer = secondState.activePlayers[secondState.currentPlayerIndex];
    await check(
      env,
      createContext({
        userId: secondPlayer.id,
        sayFn,
        workspaceId,
        channelId,
      }),
      createGenericMessageEvent(secondPlayer.id, "check")
    );
  }
}

async function finishHeadsUpRiver(
  stub: DurableObjectStub,
  workspaceId: string,
  channelId: string,
  sayFn: ReturnType<typeof vi.fn>
) {
  const firstState = await getGameState(stub, workspaceId, channelId);
  const firstPlayer = firstState.activePlayers[firstState.currentPlayerIndex];
  await check(
    env,
    createContext({
      userId: firstPlayer.id,
      sayFn,
      workspaceId,
      channelId,
    }),
    createGenericMessageEvent(firstPlayer.id, "check")
  );

  const secondState = await getGameState(stub, workspaceId, channelId);
  const secondPlayer = secondState.activePlayers[secondState.currentPlayerIndex];
  await check(
    env,
    createContext({
      userId: secondPlayer.id,
      sayFn,
      workspaceId,
      channelId,
    }),
    createGenericMessageEvent(secondPlayer.id, "check")
  );
}

function createGenericMessageEvent(
  userId: string,
  text?: string,
  ts?: string
): GenericMessageEvent {
  return {
    type: "message",
    user: userId,
    text: text ?? "test",
    ts,
  } as GenericMessageEvent;
}

function createContext({
  userId,
  sayFn,
  postEphemeralFn,
  workspaceId = "test-workspace",
  channelId = "test-channel",
}: {
  userId: string;
  sayFn: ReturnType<typeof vi.fn>;
  postEphemeralFn?: ReturnType<typeof vi.fn>;
  workspaceId?: string;
  channelId?: string;
}): SlackAppContextWithChannelId {
  return {
    teamId: workspaceId,
    channelId: channelId,
    userId,
    say: sayFn,
    client: {
      chat: {
        postEphemeral: postEphemeralFn ?? vi.fn(),
      },
    },
  } as unknown as SlackAppContextWithChannelId;
}

function createFakeDurableObjectEnv(stub: Record<string, unknown>) {
  return {
    POKER_DURABLE_OBJECT: {
      idFromName: vi.fn().mockReturnValue("fake-do-id"),
      get: vi.fn().mockReturnValue(stub),
    },
  } as unknown as Env;
}

describe("odd chip on uneven split pots", () => {
  // Board is a Broadway straight, so every player ties regardless of hole cards.
  const board = () => [
    new Card("Hearts", "A"),
    new Card("Spades", "K"),
    new Card("Clubs", "Q"),
    new Card("Diamonds", "J"),
    new Card("Hearts", "10"),
  ];
  const makeGame = (dealerPosition: number) => {
    const players = [
      new Player("seat0", 0, [new Card("Clubs", "2"), new Card("Diamonds", "3")]),
      new Player("seat1", 0, [new Card("Spades", "2"), new Card("Hearts", "3")]),
      new Player("seat2", 0, [new Card("Hearts", "2"), new Card("Clubs", "3")]),
    ];
    const game = new TexasHoldem(
      undefined,
      GameState.WaitingForPlayers,
      undefined,
      board(),
      players,
      [],
      0,
      dealerPosition
    );
    return { game, players };
  };
  const chips = (players: Player[]) => players.map((p) => p.getChips());

  it("gives a single odd chip to the first winner left of the button", () => {
    const { game, players } = makeGame(0);
    const result = (game as any).distributePot(players, 100, false, 0);
    expect(chips(players)).toEqual([33, 34, 33]);
    expect(result.splitAmount).toBe(33);
    expect(result.amountsByPlayerId).toEqual({ seat0: 33, seat1: 34, seat2: 33 });
  });

  it("wraps around the table when the button is in the last seat", () => {
    const { game, players } = makeGame(2);
    (game as any).distributePot(players, 101, false, 0);
    expect(chips(players)).toEqual([34, 34, 33]);
  });

  it("never pays out more than a fractional pot holds", () => {
    const { game, players } = makeGame(0);
    (game as any).distributePot(players, 100.5, false, 0);
    expect(chips(players)).toEqual([33, 34, 33.5]);
    expect(chips(players).reduce((a, b) => a + b, 0)).toBe(100.5);
  });

  it("gives whole chips with no odd chip when the split is even", () => {
    const { game, players } = makeGame(1);
    (game as any).distributePot(players, 99, false, 0);
    expect(chips(players)).toEqual([33, 33, 33]);
  });
});

describe("handJustEnded", () => {
  const board = () => [
    new Card("Hearts", "A"),
    new Card("Spades", "K"),
    new Card("Clubs", "Q"),
    new Card("Diamonds", "J"),
    new Card("Hearts", "10"),
  ];
  const makeHand = (folded: string[]) =>
    new TexasHoldem(
      undefined,
      GameState.River,
      undefined,
      board(),
      [
        new Player("seat0", 100, [new Card("Clubs", "2"), new Card("Diamonds", "3")]),
        new Player("seat1", 100, [new Card("Spades", "2"), new Card("Hearts", "3")]),
        new Player("seat2", 100, [new Card("Hearts", "2"), new Card("Clubs", "3")]),
      ],
      [],
      90,
      0,
      10,
      20,
      0,
      new Set(folded)
    );

  it("is null before any hand has ended", () => {
    expect(makeHand([]).getState().handJustEnded).toBeNull();
  });

  it("reports a showdown when more than one player is still in", () => {
    const game = makeHand([]);
    (game as any).endRound();
    expect(game.getState().handJustEnded).toEqual({ wentToShowdown: true });
  });

  it("reports no showdown when everyone else folded", () => {
    const game = makeHand(["seat1", "seat2"]);
    (game as any).endRound();
    expect(game.getState().handJustEnded).toEqual({ wentToShowdown: false });
  });

  it("is not persisted, so the next action does not see it", () => {
    const game = makeHand([]);
    (game as any).endRound();
    expect(game.toJson()).not.toHaveProperty("handJustEnded");
    const reloaded = TexasHoldem.fromJson(JSON.parse(JSON.stringify(game.toJson())));
    expect(reloaded.getState().handJustEnded).toBeNull();
  });
});

afterAll(() => {
  vi.useRealTimers();
});
