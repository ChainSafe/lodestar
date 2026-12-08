import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {MapDef} from "@lodestar/utils";
import {GoodByeReasonCode} from "../../../../src/constants/network.js";
import {
  PeerAction,
  PeerRpcScoreStore,
  RealScore,
  ScoreState,
  updateGossipsubScores,
} from "../../../../src/network/peers/score/index.js";
import {peerIdFromString} from "../../../../src/util/peerId.js";

vi.mock("../../../../src/network/peers/score/index.js", async (importActual) => {
  const mod = await importActual<typeof import("../../../../src/network/peers/score/index.js")>();

  vi.spyOn(mod.PeerRpcScoreStore.prototype, "updateGossipsubScore").mockImplementation(() => {});

  return {
    ...mod,
  };
});

describe("simple block provider score tracking", () => {
  const peer = peerIdFromString("Qma9T5YraSnpRDZqRR4krcSJabThc8nwZuJV3LercPHufi");
  const MIN_SCORE = -100;
  const actionName = "test-action";

  function mockStore() {
    const scoreStore = new PeerRpcScoreStore();
    const peerScores = scoreStore["scores"] as MapDef<string, RealScore>;
    return {scoreStore, peerScores};
  }

  it("Should return default score, without any previous action", () => {
    const {scoreStore} = mockStore();
    const score = scoreStore.getScore(peer);
    expect(score).toBe(0);
  });

  it("keeps a zero-score peer until its reconnection cooldown expires", ({onTestFinished}) => {
    vi.useFakeTimers({now: 0});
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const store = new PeerRpcScoreStore();
    const peerId = peer.toString();
    const minutes = store.applyReconnectionCoolDown(peerId, GoodByeReasonCode.TOO_MANY_PEERS);
    expect(minutes).toBe(5);
    expect(store.getScore(peer)).toBe(0);

    store.update();
    expect(store.isCoolingDown(peerId)).toBe(true);
    vi.setSystemTime(minutes * 60_000 - 1);
    store.update();
    expect(store.isCoolingDown(peerId)).toBe(true);

    vi.setSystemTime(minutes * 60_000);
    expect(store.isCoolingDown(peerId)).toBe(false);
    store.update();
    expect(store.dumpPeerScoreStats()).toHaveLength(0);
  });

  it.for([
    {disconnectAt: 1, expiresAt: 240},
    {disconnectAt: 239, expiresAt: 244},
  ])(
    "inbound close at minute $disconnectAt leaves the peer cooling down until minute $expiresAt",
    ({disconnectAt, expiresAt}, {onTestFinished}) => {
      vi.useFakeTimers({now: 0});
      onTestFinished(() => {
        vi.useRealTimers();
      });

      const store = new PeerRpcScoreStore();
      const peerId = peer.toString();
      store.applyReconnectionCoolDown(peerId, GoodByeReasonCode.IRRELEVANT_NETWORK);

      vi.setSystemTime(disconnectAt * 60_000);
      const remainingMinutes = store.applyReconnectionCoolDown(peerId, GoodByeReasonCode.INBOUND_DISCONNECT);
      vi.setSystemTime(expiresAt * 60_000 - 1);
      store.update();
      expect(store.isCoolingDown(peerId)).toBe(true);
      vi.setSystemTime(expiresAt * 60_000);
      expect(store.isCoolingDown(peerId)).toBe(false);
      expect(remainingMinutes).toBe(expiresAt - disconnectAt);
    }
  );

  const timesToBan: [PeerAction, number][] = [
    [PeerAction.Fatal, 1],
    [PeerAction.LowToleranceError, 5],
    [PeerAction.MidToleranceError, 10],
    [PeerAction.HighToleranceError, 50],
  ];

  for (const [peerAction, times] of timesToBan)
    it(`Should ban peer after ${times} ${peerAction}`, async () => {
      const {scoreStore} = mockStore();
      for (let i = 0; i < times; i++) scoreStore.applyAction(peer, peerAction, actionName);
      expect(scoreStore.getScoreState(peer)).toBe(ScoreState.Banned);
    });

  const factorForJsBadMath = 1.1;
  const decayTimes: [number, number][] = [
    // [MinScore, timeToDecay]
    [-50, 10 * 60 * 1000],
    [-25, 20 * 60 * 1000],
    [-5, 40 * 60 * 1000],
  ];
  for (const [minScore, timeToDecay] of decayTimes)
    it(`Should decay MIN_SCORE to ${minScore} after ${timeToDecay} ms`, () => {
      const {scoreStore, peerScores} = mockStore();
      const peerScore = peerScores.get(peer.toString());
      if (peerScore) {
        peerScore["lastUpdate"] = Date.now() - timeToDecay * factorForJsBadMath;
        peerScore["lodestarScore"] = MIN_SCORE;
      }
      scoreStore.update();
      expect(scoreStore.getScore(peer)).toBeGreaterThan(minScore);
    });

  it("should not go below min score", () => {
    const {scoreStore} = mockStore();
    scoreStore.applyAction(peer, PeerAction.Fatal, actionName);
    scoreStore.applyAction(peer, PeerAction.Fatal, actionName);
    expect(scoreStore.getScore(peer)).toBeGreaterThanOrEqual(MIN_SCORE);
  });

  it("should not shorten the ban freeze on a reconnection cooldown", ({onTestFinished}) => {
    vi.useFakeTimers({now: 0});
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const {scoreStore} = mockStore();
    scoreStore.applyAction(peer, PeerAction.Fatal, actionName);
    scoreStore.applyReconnectionCoolDown(peer.toString(), GoodByeReasonCode.INBOUND_DISCONNECT);
    expect(scoreStore.dumpPeerScoreStats()[0]).toMatchObject({
      lastUpdate: 30 * 60_000,
      reconnectionCoolDownUntil: 5 * 60_000,
    });

    vi.setSystemTime(30 * 60 * 1000);
    scoreStore.update();
    expect(scoreStore.getScore(peer)).toBe(MIN_SCORE);
  });

  it("should decay the score of a banned peer that keeps reconnecting", ({onTestFinished}) => {
    vi.useFakeTimers({now: 0});
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const {scoreStore} = mockStore();
    const peerId = peer.toString();
    scoreStore.applyAction(peer, PeerAction.Fatal, actionName);

    for (let minute = 1; minute <= 60; minute++) {
      vi.setSystemTime(minute * 60 * 1000);
      scoreStore.applyReconnectionCoolDown(peerId, GoodByeReasonCode.INBOUND_DISCONNECT);
      scoreStore.update();
    }

    expect(scoreStore.isCoolingDown(peerId)).toBe(true);
    expect(scoreStore.getScoreState(peer)).toBe(ScoreState.Healthy);
  });
});

describe("updateGossipsubScores", () => {
  let peerRpcScoresStub: PeerRpcScoreStore;

  beforeEach(() => {
    peerRpcScoresStub = vi.mocked(new PeerRpcScoreStore());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const testCases: {name: string; peerScores: [string, number, boolean][]; maxIgnore: number}[] = [
    {
      name: "Should NOT ignore negative score of <= -1000",
      peerScores: [
        ["a", 10, false],
        // ignore the next 3 because maxIgnore is 5
        ["b", -10, true],
        ["c", -20, true],
        ["d", -5, true],
        // not ignore because score is low
        ["e", -1000, false],
      ],
      maxIgnore: 5,
    },
    {
      name: "Should NOT ignore last negative score",
      peerScores: [
        ["a", 10, false],
        // ignore the next 3 because maxIgnore is 5
        ["b", -10, true],
        ["c", -20, true],
        ["d", -5, true],
        // not ignore because maxIgnore is 3
        ["e", -30, false],
      ],
      maxIgnore: 3,
    },
  ];

  for (const {name, peerScores, maxIgnore} of testCases) {
    it(name, () => {
      const peerScoreMap = new Map<string, number>();
      for (const [key, value] of peerScores) {
        peerScoreMap.set(key, value);
      }
      updateGossipsubScores(peerRpcScoresStub, peerScoreMap, maxIgnore);
      for (const [key, value, ignore] of peerScores) {
        expect(peerRpcScoresStub.updateGossipsubScore).toHaveBeenCalledWith(key, value, ignore);
      }
    });
  }
});
