// Live per-account load used to place new chats. Chats are pinned to one
// account for life, so the balancer can only steer where *new* chats land;
// to do that fairly it needs to know how busy each account is right now.
//
// A chat counts as active while it has a request in flight or had one within
// ACTIVE_SESSION_WINDOW_MS (Claude Code pauses between turns while tools run).
// In-process tracking sees streams the moment they start; the durable sticky
// `updated_at` column covers chats that were active before a restart.

export const ACTIVE_SESSION_WINDOW_MS = 5 * 60 * 1000;
// Safety net for a release that never ran: no proxied stream lives this long
// (the proxy's own total stream deadline is 2h).
const STALE_IN_FLIGHT_MS = 3 * 60 * 60 * 1000;

export interface AccountLoad {
  /** Distinct chats with a request in flight or recent activity. */
  activeSessions: number;
  /** Requests currently streaming through this account. */
  inFlight: number;
  /** When this account last received a new chat, if known since startup. */
  lastAssigned: number | null;
}

interface SessionActivity {
  accountId: string;
  inFlight: number;
  lastActivity: number;
}

const sessions = new Map<string, SessionActivity>();
const lastAssigned = new Map<string, number>();

/**
 * Mark a request of `key` as running on `accountId`. The returned release
 * function is idempotent and must run once the response has finished.
 */
export function beginSessionRequest(key: string, accountId: string, now = Date.now()): () => void {
  let entry = sessions.get(key);
  if (!entry || entry.accountId !== accountId) {
    entry = { accountId, inFlight: 0, lastActivity: now };
    sessions.set(key, entry);
  }
  const tracked = entry;
  tracked.inFlight += 1;
  tracked.lastActivity = now;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    tracked.inFlight = Math.max(0, tracked.inFlight - 1);
    tracked.lastActivity = Math.max(tracked.lastActivity, Date.now());
  };
}

/** Record that a new chat was just placed on `accountId`. */
export function noteSessionAssigned(accountId: string, now = Date.now()): void {
  lastAssigned.set(accountId, now);
}

/**
 * Current load per account. `durable` lists chats whose sticky row was touched
 * inside the activity window; they are merged with in-process activity so a
 * chat is counted once however it was observed.
 */
export function accountLoads(
  now: number,
  durable: readonly { key: string; accountId: string }[] = [],
): Map<string, AccountLoad> {
  const since = now - ACTIVE_SESSION_WINDOW_MS;
  const activeKeys = new Map<string, Set<string>>();
  const loads = new Map<string, AccountLoad>();
  const loadFor = (accountId: string): AccountLoad => {
    let load = loads.get(accountId);
    if (!load) {
      load = { activeSessions: 0, inFlight: 0, lastAssigned: lastAssigned.get(accountId) ?? null };
      loads.set(accountId, load);
    }
    return load;
  };
  const markActive = (accountId: string, key: string) => {
    let keys = activeKeys.get(accountId);
    if (!keys) {
      keys = new Set();
      activeKeys.set(accountId, keys);
    }
    keys.add(key);
  };

  for (const [key, entry] of sessions) {
    const stale = entry.inFlight > 0 && entry.lastActivity < now - STALE_IN_FLIGHT_MS;
    if ((entry.inFlight === 0 && entry.lastActivity < since) || stale) {
      sessions.delete(key);
      continue;
    }
    loadFor(entry.accountId).inFlight += entry.inFlight;
    markActive(entry.accountId, key);
  }
  for (const row of durable) markActive(row.accountId, row.key);
  for (const [accountId, keys] of activeKeys) loadFor(accountId).activeSessions = keys.size;
  for (const [accountId, at] of lastAssigned) loadFor(accountId).lastAssigned = at;
  return loads;
}

export function resetAccountLoadsForTests(): void {
  sessions.clear();
  lastAssigned.clear();
}
