import { beforeEach, describe, expect, test } from "bun:test";
import {
  ACTIVE_SESSION_WINDOW_MS,
  accountLoads,
  beginSessionRequest,
  noteSessionAssigned,
  resetAccountLoadsForTests,
} from "./load";

describe("account load", () => {
  beforeEach(() => resetAccountLoadsForTests());

  test("counts in-flight requests and distinct chats per account", () => {
    const now = 1_000_000;
    beginSessionRequest("sid:one", "a", now);
    beginSessionRequest("sid:one", "a", now);
    beginSessionRequest("sid:two", "a", now);
    beginSessionRequest("sid:three", "b", now);

    const loads = accountLoads(now);
    expect(loads.get("a")).toEqual({ activeSessions: 2, inFlight: 3, lastAssigned: null });
    expect(loads.get("b")).toEqual({ activeSessions: 1, inFlight: 1, lastAssigned: null });
  });

  test("released chats stay active for the window, then drop out", () => {
    const start = Date.now();
    const release = beginSessionRequest("sid:done", "a", start);
    release();
    release();

    expect(accountLoads(start)?.get("a")).toMatchObject({ activeSessions: 1, inFlight: 0 });
    expect(accountLoads(Date.now() + ACTIVE_SESSION_WINDOW_MS + 1).get("a")).toBeUndefined();
  });

  test("merges durable recent chats without double counting", () => {
    const now = 1_000_000;
    beginSessionRequest("sid:live", "a", now);
    noteSessionAssigned("a", now - 5);

    const loads = accountLoads(now, [
      { key: "sid:live", accountId: "a" },
      { key: "sid:earlier", accountId: "a" },
      { key: "sid:other", accountId: "b" },
    ]);
    expect(loads.get("a")).toEqual({ activeSessions: 2, inFlight: 1, lastAssigned: now - 5 });
    expect(loads.get("b")).toEqual({ activeSessions: 1, inFlight: 0, lastAssigned: null });
  });
});
