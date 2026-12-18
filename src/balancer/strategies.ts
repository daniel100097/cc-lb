import {
  DEFAULT_STRATEGY_OPTIONS,
  type AccountState,
  type Strategy,
  type StrategyName,
  type StrategyOptions,
} from "./types";

// Pure selection functions. Input is the already-filtered available pool.
// Never mutate inputs.

function minBy<T>(items: T[], compare: (a: T, b: T) => number): T | null {
  const first = items[0];
  if (first === undefined) return null;
  let best = first;
  for (let i = 1; i < items.length; i++) {
    const item = items[i];
    if (item === undefined) continue;
    if (compare(item, best) < 0) {
      best = item;
    }
  }
  return best;
}

function minGroupBy<T>(items: T[], compare: (a: T, b: T) => number): T[] {
  const first = items[0];
  if (first === undefined) return [];
  let best = first;
  let group = [first];
  for (let i = 1; i < items.length; i++) {
    const item = items[i];
    if (item === undefined) continue;
    const result = compare(item, best);
    if (result < 0) {
      best = item;
      group = [item];
    } else if (result === 0) {
      group.push(item);
    }
  }
  return group;
}

function compareNumber(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function compareId(a: AccountState, b: AccountState): number {
  return a.id.localeCompare(b.id);
}

function randomItem<T>(items: T[]): T | null {
  if (items.length === 0) return null;
  return items[Math.floor(Math.random() * items.length)] ?? null;
}

function noisyRoundRobinPairCount(account: AccountState): number {
  return Math.floor(account.sessionRequestCount / 2);
}

function compareNoisyRoundRobinBucket(a: AccountState, b: AccountState): number {
  return (
    compareNumber(noisyRoundRobinPairCount(a), noisyRoundRobinPairCount(b)) ||
    compareNumber(a.sessionRequestCount, b.sessionRequestCount) ||
    compareNumber(a.requestCount, b.requestCount)
  );
}

export const STRATEGIES: Record<StrategyName, Strategy> = {
  priority: {
    name: "priority",
    description: "Lowest priority number first; ties broken by fewest requests. Predictable new-chat placement.",
    pick: (a) =>
      minBy(a, (x, y) =>
        compareNumber(x.priority, y.priority) ||
        compareNumber(x.requestCount, y.requestCount) ||
        compareId(x, y),
      ),
  },

  // Chats are pinned for life, so "last request time" says nothing about how
  // many chats an account already carries. Rotate on live chat count instead,
  // then on when the account last received a new chat.
  round_robin: {
    name: "round_robin",
    description:
      "Rotates new chats evenly: the account with the fewest active chats wins, ties go to the one that received a new chat longest ago.",
    pick: (a) =>
      minBy(a, (x, y) =>
        compareNumber(x.activeSessions, y.activeSessions) ||
        compareNumber(x.inFlight, y.inFlight) ||
        compareNumber(x.lastAssigned ?? 0, y.lastAssigned ?? 0) ||
        compareNumber(x.lastUsed ?? 0, y.lastUsed ?? 0) ||
        compareId(x, y),
      ),
  },

  noisy_round_robin: {
    name: "noisy_round_robin",
    description: "Two-request account bursts with randomized tie-breaking. Spreads load without strict alternation.",
    pick: (a) => {
      const inProgressPairs = a.filter((account) => account.sessionRequestCount % 2 === 1);
      const candidates =
        inProgressPairs.length > 0
          ? minGroupBy(inProgressPairs, compareNoisyRoundRobinBucket)
          : minGroupBy(a, compareNoisyRoundRobinBucket);
      return randomItem(candidates);
    },
  },

  least_used: {
    name: "least_used",
    description: "Fewest requests this session. Evens out cumulative usage.",
    pick: (a) =>
      minBy(a, (x, y) =>
        compareNumber(x.sessionRequestCount, y.sessionRequestCount) ||
        compareNumber(x.requestCount, y.requestCount) ||
        compareId(x, y),
      ),
  },

  weighted_random: {
    name: "weighted_random",
    description: "Random, weighted by remaining rate-limit budget. Avoids thundering herd.",
    pick: (a, _now) => {
      const weights = a.map((x) => Math.max(1, x.rateLimitRemaining ?? 100));
      const total = weights.reduce((s, w) => s + w, 0);
      let r = Math.random() * total;
      for (let i = 0; i < a.length; i++) {
        const account = a[i];
        const weight = weights[i] ?? 0;
        if (account === undefined) continue;
        r -= weight;
        if (r <= 0) return account;
      }
      return a[a.length - 1] ?? null;
    },
  },

  session_reset_drain: {
    name: "session_reset_drain",
    description: "Prefer the account whose usage window resets soonest — drains the closest-to-fresh account first.",
    pick: (a) =>
      minBy(a, (x, y) =>
        compareNumber(x.rateLimitReset ?? Number.MAX_SAFE_INTEGER, y.rateLimitReset ?? Number.MAX_SAFE_INTEGER) ||
        compareId(x, y),
      ),
  },

  // Use-it-or-lose-it: weekly quota left on an account expires at its reset,
  // so the account resetting soonest should do the most work. It is filled up
  // to the soft target of active chats, then the next-soonest takes overflow.
  // Once every account is at its target, the least-loaded one wins, so the
  // target shapes the distribution but never refuses a chat.
  weekly_reset_drain: {
    name: "weekly_reset_drain",
    description:
      "Fills the account whose weekly limit resets soonest first, up to the soft active-chat target, then spills to the next-soonest reset. When all are at target, the least-loaded account wins.",
    pick: (a, _now, options) => {
      const target = Math.max(1, options.drainSessionTarget);
      const byReset = (x: AccountState, y: AccountState) =>
        compareNumber(x.weeklyReset ?? Number.MAX_SAFE_INTEGER, y.weeklyReset ?? Number.MAX_SAFE_INTEGER) ||
        compareNumber(x.priority, y.priority) ||
        compareId(x, y);
      const open = a.filter((x) => x.activeSessions < target);
      if (open.length > 0) return minBy(open, byReset);
      return minBy(a, (x, y) => compareNumber(x.activeSessions, y.activeSessions) || byReset(x, y));
    },
  },
};

export function selectAccount(
  strategy: StrategyName,
  available: AccountState[],
  now: number,
  options: StrategyOptions = DEFAULT_STRATEGY_OPTIONS,
): AccountState | null {
  const s = STRATEGIES[strategy] ?? STRATEGIES.priority;
  return s.pick(available, now, options);
}

export function isStrategyName(value: string): value is StrategyName {
  return value in STRATEGIES;
}
