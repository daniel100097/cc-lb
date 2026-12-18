import type { Account } from "../db/accounts";
import type { AccountLoad } from "./load";

export interface AccountState {
  id: string;
  priority: number;
  paused: boolean;
  needsReauth: boolean;
  rateLimitedUntil: number | null;
  rateLimitReset: number | null;
  rateLimitRemaining: number | null;
  requestCount: number;
  sessionRequestCount: number;
  sessionStart: number | null;
  lastUsed: number | null;
  consecutiveRateLimits: number;
  /** When the weekly (all-models) limit resets, or null when unknown. */
  weeklyReset: number | null;
  /** Distinct chats currently active on this account. */
  activeSessions: number;
  /** Requests currently streaming through this account. */
  inFlight: number;
  /** When this account last received a new chat, if known since startup. */
  lastAssigned: number | null;
}

export function toState(a: Account, now = Date.now(), load?: AccountLoad): AccountState {
  return {
    id: a.id,
    priority: a.priority,
    paused: a.paused === 1,
    needsReauth: a.needs_reauth === 1,
    rateLimitedUntil: a.rate_limited_until,
    rateLimitReset: a.rate_limit_reset,
    rateLimitRemaining: a.rate_limit_remaining,
    requestCount: a.request_count,
    sessionRequestCount: a.session_request_count,
    sessionStart: a.session_start,
    lastUsed: a.last_used,
    consecutiveRateLimits: a.consecutive_rate_limits,
    weeklyReset: weeklyResetAt(a, now),
    activeSessions: load?.activeSessions ?? 0,
    inFlight: load?.inFlight ?? 0,
    lastAssigned: load?.lastAssigned ?? null,
  };
}

/**
 * Next weekly reset. Response headers win (they arrive with every proxied
 * response); the /usage probe snapshot covers accounts idle since their last
 * header. A reset already in the past means the window rolled over and the
 * new reset is not known yet.
 */
export function weeklyResetAt(a: Account, now: number): number | null {
  if (a.rate_limit_7d_reset !== null && a.rate_limit_7d_reset > now) return a.rate_limit_7d_reset;
  if (!a.usage_windows) return null;
  try {
    const parsed: unknown = JSON.parse(a.usage_windows);
    if (!Array.isArray(parsed)) return null;
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) continue;
      const window: Partial<Record<"kind" | "resetsAtMs", unknown>> = entry;
      if (window.kind !== "week_all_models") continue;
      if (typeof window.resetsAtMs === "number" && window.resetsAtMs > now) return window.resetsAtMs;
    }
  } catch {
    /* malformed snapshot: unknown */
  }
  return null;
}

export function isAvailable(a: AccountState, now: number): boolean {
  if (a.paused || a.needsReauth) return false;
  if (a.rateLimitedUntil && a.rateLimitedUntil > now) return false;
  return true;
}

export type StrategyName =
  | "priority"
  | "round_robin"
  | "noisy_round_robin"
  | "least_used"
  | "weighted_random"
  | "session_reset_drain"
  | "weekly_reset_drain";

export interface StrategyOptions {
  /** Soft per-account active-chat target for `weekly_reset_drain`. */
  drainSessionTarget: number;
}

export const DEFAULT_STRATEGY_OPTIONS: StrategyOptions = { drainSessionTarget: 4 };

export interface Strategy {
  name: StrategyName;
  description: string;
  pick(available: AccountState[], now: number, options: StrategyOptions): AccountState | null;
}
