import { describe, expect, test } from "bun:test";
import { isStrategyName, selectAccount } from "./strategies";
import type { AccountState } from "./types";

function state(id: string, patch: Partial<AccountState>): AccountState {
  return {
    id,
    priority: 0,
    paused: false,
    needsReauth: false,
    rateLimitedUntil: null,
    rateLimitReset: null,
    rateLimitRemaining: null,
    requestCount: 0,
    sessionRequestCount: 0,
    sessionStart: null,
    lastUsed: null,
    consecutiveRateLimits: 0,
    weeklyReset: null,
    activeSessions: 0,
    inFlight: 0,
    lastAssigned: null,
    ...patch,
  };
}

describe("balancer strategies", () => {
  test("priority chooses lowest priority then request count", () => {
    const pick = selectAccount("priority", [state("a", { priority: 1 }), state("b", { priority: 0 })], Date.now());
    expect(pick?.id).toBe("b");
  });

  test("round robin places new chats on the account with the fewest active chats", () => {
    // `a` was idle a moment longer but already carries three live chats.
    const pick = selectAccount(
      "round_robin",
      [state("a", { lastUsed: 10, activeSessions: 3 }), state("b", { lastUsed: 20, activeSessions: 1 })],
      Date.now(),
    );
    expect(pick?.id).toBe("b");
  });

  test("round robin rotates through equally loaded accounts by last assignment", () => {
    const pick = selectAccount(
      "round_robin",
      [
        state("a", { activeSessions: 1, lastAssigned: 300 }),
        state("b", { activeSessions: 1, lastAssigned: 100 }),
        state("c", { activeSessions: 1, lastAssigned: 200 }),
      ],
      Date.now(),
    );
    expect(pick?.id).toBe("b");
  });

  test("round robin spreads a burst of new chats evenly", () => {
    const pool = [state("a", {}), state("b", {}), state("c", {})];
    const placed: string[] = [];
    for (let i = 0; i < 6; i++) {
      const pick = selectAccount("round_robin", pool, Date.now());
      if (!pick) throw new Error("no pick");
      placed.push(pick.id);
      pick.activeSessions += 1;
      pick.lastAssigned = i + 1;
    }
    expect(placed).toEqual(["a", "b", "c", "a", "b", "c"]);
  });

  test("weekly reset drain fills the soonest weekly reset up to the soft target", () => {
    const pool = [
      state("late", { weeklyReset: 3_000 }),
      state("unknown", { weeklyReset: null }),
      state("soon", { weeklyReset: 1_000 }),
      state("mid", { weeklyReset: 2_000 }),
    ];
    const options = { drainSessionTarget: 2 };
    const placed: string[] = [];
    for (let i = 0; i < 10; i++) {
      const pick = selectAccount("weekly_reset_drain", pool, Date.now(), options);
      if (!pick) throw new Error("no pick");
      placed.push(pick.id);
      pick.activeSessions += 1;
    }
    expect(placed).toEqual([
      "soon", "soon",
      "mid", "mid",
      "late", "late",
      "unknown", "unknown",
      // Everyone at target: least loaded wins, soonest reset breaks ties.
      "soon", "mid",
    ]);
  });

  test("weekly reset drain returns to the soonest reset once it frees up", () => {
    const pick = selectAccount(
      "weekly_reset_drain",
      [state("soon", { weeklyReset: 1_000, activeSessions: 1 }), state("late", { weeklyReset: 2_000, activeSessions: 0 })],
      Date.now(),
      { drainSessionTarget: 2 },
    );
    expect(pick?.id).toBe("soon");
  });

  test("noisy round robin completes a two-request pair before moving on", () => {
    const pick = selectAccount(
      "noisy_round_robin",
      [state("a", { sessionRequestCount: 1 }), state("b", { sessionRequestCount: 0 })],
      Date.now(),
    );
    expect(pick?.id).toBe("a");
  });

  test("noisy round robin randomizes tied next-pair candidates", () => {
    const originalRandom = Math.random;
    Math.random = function randomMock() {
      return 0.7;
    };
    try {
      const pick = selectAccount(
        "noisy_round_robin",
        [
          state("a", { sessionRequestCount: 0 }),
          state("b", { sessionRequestCount: 0 }),
          state("c", { sessionRequestCount: 0 }),
        ],
        Date.now(),
      );
      expect(pick?.id).toBe("c");
    } finally {
      Math.random = originalRandom;
    }
  });

  test("noisy round robin lets lower pair counts catch up", () => {
    const originalRandom = Math.random;
    Math.random = function randomMock() {
      return 0.6;
    };
    try {
      const pick = selectAccount(
        "noisy_round_robin",
        [
          state("a", { sessionRequestCount: 2 }),
          state("b", { sessionRequestCount: 0 }),
          state("c", { sessionRequestCount: 0 }),
        ],
        Date.now(),
      );
      expect(pick?.id).toBe("c");
    } finally {
      Math.random = originalRandom;
    }
  });

  test("least used chooses lowest session request count", () => {
    const pick = selectAccount("least_used", [state("a", { sessionRequestCount: 5 }), state("b", { sessionRequestCount: 2 })], Date.now());
    expect(pick?.id).toBe("b");
  });

  test("weighted random uses remaining quota as weight", () => {
    const originalRandom = Math.random;
    Math.random = function randomMock() {
      return 0.95;
    };
    try {
      const pick = selectAccount(
        "weighted_random",
        [state("a", { rateLimitRemaining: 1 }), state("b", { rateLimitRemaining: 100 })],
        Date.now(),
      );
      expect(pick?.id).toBe("b");
    } finally {
      Math.random = originalRandom;
    }
  });

  test("session reset drain chooses the soonest reset window", () => {
    const pick = selectAccount(
      "session_reset_drain",
      [
        state("a", { rateLimitReset: null }),
        state("b", { rateLimitReset: 1_800_000_100_000 }),
        state("c", { rateLimitReset: 1_800_000_050_000 }),
      ],
      Date.now(),
    );
    expect(pick?.id).toBe("c");
  });

  test("returns null for empty pools", () => {
    expect(selectAccount("priority", [], Date.now())).toBeNull();
    expect(selectAccount("noisy_round_robin", [], Date.now())).toBeNull();
    expect(selectAccount("weighted_random", [], Date.now())).toBeNull();
  });

  test("does not mutate the input pool", () => {
    const pool = [state("a", { priority: 2 }), state("b", { priority: 1 })];
    const before = pool.map((item) => `${item.id}:${item.priority}`).join(",");
    selectAccount("priority", pool, Date.now());
    expect(pool.map((item) => `${item.id}:${item.priority}`).join(",")).toBe(before);
  });

  test("strategy guard recognizes configured names", () => {
    expect(isStrategyName("priority")).toBe(true);
    expect(isStrategyName("noisy_round_robin")).toBe(true);
    expect(isStrategyName("weekly_reset_drain")).toBe(true);
    expect(isStrategyName("bad")).toBe(false);
  });
});
