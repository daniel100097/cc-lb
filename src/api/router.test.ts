import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";

const dbPath = `/tmp/cc-lb-router-test-${process.pid}.db`;
const claudeConfigDir = `/tmp/cc-lb-router-claude-${process.pid}`;
const accountsDir = `/tmp/cc-lb-router-accounts-${process.pid}`;
for (const suffix of ["", "-wal", "-shm"]) {
  rmSync(`${dbPath}${suffix}`, { force: true });
}
rmSync(claudeConfigDir, { force: true, recursive: true });
rmSync(accountsDir, { force: true, recursive: true });
process.env.DB_PATH = dbPath;
process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
process.env.CLAUDE_ACCOUNTS_DIR = accountsDir;

const { appRouter } = await import("./router");
const { createAccount, deleteAccount, getAccount, listAccounts, updateAccount } = await import("../db/accounts");
const { logRequest, updateRequestLogUsage } = await import("../db/request-log");
const { claimPendingSticky, claimSticky, getSticky } = await import("../db/sticky");
const { resetClaudeCodeLoginSessionsForTests } = await import("../anthropic/claude-code-cli");
const { resetProbeStateForTests } = await import("../anthropic/account-probe");
const { seedAccountCredentials } = await import("../testing/seed-credentials");

const caller = appRouter.createCaller({ req: new Request("http://cc-lb.test") });

// bun runs test files in one process sharing the db singleton; start from a
// clean slate and re-assert our accounts dir so absolute counts hold regardless
// of what other test files left behind.
beforeAll(() => {
  process.env.CLAUDE_ACCOUNTS_DIR = accountsDir;
  for (const existing of listAccounts()) deleteAccount(existing.id);
});

afterAll(async () => {
  resetClaudeCodeLoginSessionsForTests();
  await resetProbeStateForTests();
  delete process.env.CLAUDE_CODE_LOGIN_COMMAND;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_ACCOUNTS_DIR;
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${dbPath}${suffix}`, { force: true });
  }
  rmSync(claudeConfigDir, { force: true, recursive: true });
  rmSync(accountsDir, { force: true, recursive: true });
});

describe("appRouter accounts", () => {
  test("returns public account status from credentials + rate-limit state", async () => {
    const now = Date.now();
    const healthy = createAccount({ name: "Healthy", priority: 0 });
    seedAccountCredentials(healthy.id, { accessToken: "access-a", refreshToken: "refresh-a", expiresAt: now + 3_600_000 });
    const limited = createAccount({ name: "Rate limited", priority: 1 });
    seedAccountCredentials(limited.id, { accessToken: "access-b", refreshToken: "refresh-b", expiresAt: now + 3_600_000 });
    updateAccount(limited.id, {
      rate_limited_until: now + 60_000,
      rate_limit_status: "rate_limited",
      rate_limit_remaining: 0,
      rate_limit_reset: now + 60_000,
    });
    // No credentials file → needs_reauth.
    createAccount({ name: "Needs reauth", priority: 2 });

    const accounts = await caller.accounts.list();
    expect(accounts.map((account) => account.name)).toEqual(["Healthy", "Rate limited", "Needs reauth"]);
    expect(accounts.find((account) => account.name === "Healthy")?.status).toBe("active");
    expect(accounts.find((account) => account.name === "Rate limited")?.status).toBe("rate_limited");
    const reauth = accounts.find((account) => account.name === "Needs reauth");
    expect(reauth?.status).toBe("needs_reauth");
    expect(reauth?.needsReauth).toBe(true);
  });

  test("stats count account states from public status mapping", async () => {
    const stats = await caller.stats();
    expect(stats.totalAccounts).toBe(3);
    expect(stats.availableAccounts).toBe(1);
    expect(stats.rateLimitedAccounts).toBe(1);
    expect(stats.needsReauthAccounts).toBe(1);
  });

  test("resetRateLimit clears cooldown state", async () => {
    const now = Date.now();
    const account = createAccount({ name: "Reset limited" });
    seedAccountCredentials(account.id, {
      accessToken: "access-reset",
      refreshToken: "refresh-reset",
      expiresAt: now + 3_600_000,
    });
    updateAccount(account.id, {
      rate_limited_until: now + 300_000,
      rate_limit_status: "rate_limited",
      rate_limit_remaining: 0,
      rate_limit_reset: now + 300_000,
      consecutive_rate_limits: 3,
    });

    const reset = await caller.accounts.resetRateLimit({ id: account.id });
    expect(reset.status).toBe("active");
    expect(reset.rateLimitedUntil).toBeNull();
    expect(reset.rateLimitStatus).toBeNull();
    expect(reset.rateLimitRemaining).toBeNull();
    expect(reset.rateLimitReset).toBeNull();
    expect(reset.consecutiveRateLimits).toBe(0);
  });

  test("update toggles pause state and pause reason", async () => {
    const account = createAccount({ name: "Pause me" });
    seedAccountCredentials(account.id, { accessToken: "access-c", refreshToken: "refresh-c" });

    const paused = await caller.accounts.update({
      id: account.id,
      paused: true,
      pauseReason: "maintenance",
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("maintenance");

    const resumed = await caller.accounts.update({ id: account.id, paused: false });
    expect(resumed.status).toBe("active");
    expect(resumed.pauseReason).toBeNull();
  });

  test("update toggles draining and priority without changing status", async () => {
    const account = createAccount({ name: "Drain me" });
    seedAccountCredentials(account.id, { accessToken: "access-d", refreshToken: "refresh-d" });

    const draining = await caller.accounts.update({ id: account.id, draining: true, priority: 7 });
    expect(draining.draining).toBe(true);
    expect(draining.priority).toBe(7);
    expect(draining.status).toBe("active");

    const open = await caller.accounts.update({ id: account.id, draining: false });
    expect(open.draining).toBe(false);
    expect(open.priority).toBe(7);
  });

  test("update toggles fast mode without changing status", async () => {
    const account = createAccount({ name: "No fast" });
    seedAccountCredentials(account.id, { accessToken: "access-f", refreshToken: "refresh-f" });
    expect((await caller.accounts.list()).find((entry) => entry.id === account.id)?.fastModeDisabled).toBe(false);

    const disabled = await caller.accounts.update({ id: account.id, fastModeDisabled: true });
    expect(disabled.fastModeDisabled).toBe(true);
    expect(disabled.status).toBe("active");

    const allowed = await caller.accounts.update({ id: account.id, fastModeDisabled: false });
    expect(allowed.fastModeDisabled).toBe(false);
  });

  test("update validates, masks, and clears the account egress proxy", async () => {
    const account = createAccount({ name: "Proxy me" });
    seedAccountCredentials(account.id, { accessToken: "access-p", refreshToken: "refresh-p" });

    expect((await caller.accounts.update({ id: account.id, proxyUrl: null })).hasProxy).toBe(false);

    const set = await caller.accounts.update({
      id: account.id,
      proxyUrl: "  http://user:hunter2@127.0.0.1:8888  ",
    });
    expect(set.hasProxy).toBe(true);
    // The password is stored but never returned.
    expect(set.proxyUrl).toBe("http://user:***@127.0.0.1:8888/");
    expect(getAccount(account.id)?.proxy_url).toBe("http://user:hunter2@127.0.0.1:8888/");

    await expect(caller.accounts.update({ id: account.id, proxyUrl: "socks5://127.0.0.1:1080" })).rejects.toThrow(
      "SOCKS",
    );
    await expect(caller.accounts.update({ id: account.id, proxyUrl: "127.0.0.1:8888" })).rejects.toThrow("full URL");
    // A rejected update leaves the working proxy in place.
    expect(getAccount(account.id)?.proxy_url).toBe("http://user:hunter2@127.0.0.1:8888/");

    const cleared = await caller.accounts.update({ id: account.id, proxyUrl: null });
    expect(cleared.hasProxy).toBe(false);
    expect(cleared.proxyUrl).toBeNull();
    expect(getAccount(account.id)?.proxy_url).toBeNull();
  });

  test("adds Claude Code accounts through the CLI login flow", async () => {
    process.env.CLAUDE_CODE_LOGIN_COMMAND =
      "test \"$CLAUDE_CODE_NO_FLICKER\" = '0' || exit 42; printf 'Choose the text style that looks best with your terminal\\n'; read theme; printf 'Select login method:\\n'; read method; printf 'https://claude.com/cai/oauth/authorize?code=true&client_id=test&state=router\\nPaste code here if prompted > '; read code; printf '\\nSecurity notes:\\nPress Enter to continue...\\n'; read security; printf '\\nQuick safety check: Is this a project you created or one you trust?\\n1. Yes, I trust this folder\\nEnter to confirm\\n'; read trust; mkdir -p \"$CLAUDE_CONFIG_DIR\"; printf '%s' '{\"claudeAiOauth\":{\"accessToken\":\"access-router\",\"refreshToken\":\"refresh-router\",\"expiresAt\":1800000000000,\"scopes\":[\"user:inference\"]}}' > \"$CLAUDE_CONFIG_DIR/.credentials.json\"; printf '\\nClaude Code v2.1.261\\nAuto mode is now the default.\\n────────────────\\n❯ Try editing a file\\n────────────────\\n'; sleep 30";

    const login = await caller.accounts.claudeCodeLoginBegin();
    expect(login.authUrl).toBe("https://claude.com/cai/oauth/authorize?code=true&client_id=test&state=router");
    expect(login.tmuxAttachCommand).toContain("tmux -S '/tmp/cc-lb-claude-code.tmux' attach -t 'cc-lb-claude-");
    const status = await caller.accounts.claudeCodeLoginStatus({ sessionId: login.sessionId });
    expect(status.output).toContain("Paste code here if prompted");
    expect(status.tmuxAttachCommand).toBe(login.tmuxAttachCommand);

    const account = await caller.accounts.claudeCodeLoginComplete({
      sessionId: login.sessionId,
      code: "router-code",
      name: "Claude Code CLI",
    });
    expect(account.authType).toBe("oauth_refresh");
    expect(account.needsReauth).toBe(false);
    expect(account.status).toBe("active");
    expect(Object.hasOwn(account, "deviceIdOverride")).toBe(false);

    await expect(
      caller.accounts.update({
        id: account.id,
        // @ts-expect-error Device identity overrides are intentionally not part of the account API.
        deviceIdOverride: "manual-device",
      }),
    ).rejects.toThrow();
  });

  test("deleting an account permanently blocks its linked chat sessions", async () => {
    const deleted = createAccount({ name: "Delete with chats" });
    const other = createAccount({ name: "Delete fallback forbidden" });
    const firstKey = `sid:account-delete-${process.pid}-a`;
    const secondKey = `sid:account-delete-${process.pid}-b`;
    claimSticky(firstKey, deleted.id, 1_000);
    claimSticky(secondKey, deleted.id, 2_000);

    const result = await caller.accounts.delete({ id: deleted.id });

    expect(result).toEqual({ ok: true, blockedSessions: 2, configRemoved: true });
    expect(getAccount(deleted.id)).toBeNull();
    expect(getSticky(firstKey)).toEqual({ accountId: deleted.id, status: "blocked" });
    expect(getSticky(secondKey)).toEqual({ accountId: deleted.id, status: "blocked" });
    expect(claimSticky(firstKey, other.id, 3_000)).toEqual({ accountId: deleted.id, status: "blocked" });
  });
});

describe("appRouter requests", () => {
  test("lists request logs with filters and options", async () => {
    const account = createAccount({ name: "Request owner" });
    const now = Date.now();
    const id = logRequest({
      accountId: account.id,
      ts: now,
      status: 200,
      model: "claude-router-unique",
      reasoningLevel: "high",
      ultracode: true,
      outcome: "ok",
      method: "POST",
      path: "/v1/messages",
      latencyMs: 9,
      rawRequestHeaders: "{\"method\":\"POST\"}",
      rawRequestBody: "{\"model\":\"claude-router-unique\"}",
    });
    updateRequestLogUsage(id, {
      inputTokens: 11,
      outputTokens: 13,
      costUsd: 0.002,
      upstreamRequestId: "req_router",
      totalMs: 17,
      rawResponseHeaders: "{\"status\":200}",
      rawResponseBody: "{\"usage\":{\"input_tokens\":11}}",
    });
    logRequest({
      accountId: null,
      ts: now - 1000,
      status: 503,
      model: "claude-router-other",
      outcome: "network_error",
      method: "POST",
      path: "/v1/messages/count_tokens",
      error: "dial failed",
    });

    const page = await caller.requests.list({
      accountId: account.id,
      model: "claude-router-unique",
      search: "messages",
      limit: 1,
      offset: 0,
    });

    expect(page.total).toBe(1);
    expect(page.hasMore).toBe(false);
    expect(page.entries[0]).toMatchObject({
      accountId: account.id,
      accountName: "Request owner",
      model: "claude-router-unique",
      reasoningLevel: "high",
      ultracode: true,
      outcome: "ok",
      inputTokens: 11,
      outputTokens: 13,
      costUsd: 0.002,
      upstreamRequestId: "req_router",
      rawRequestBody: "{\"model\":\"claude-router-unique\"}",
      rawResponseBody: "{\"usage\":{\"input_tokens\":11}}",
    });

    const options = await caller.requests.options();
    expect(options.accounts).toContainEqual({ id: account.id, name: "Request owner" });
    expect(options.models).toContain("claude-router-unique");
    expect(options.outcomes).toContain("network_error");
  });
});

describe("appRouter api keys", () => {
  test("persists independent reasoning and Ultracode restrictions until cleared", async () => {
    const { apiKey } = await caller.apiKeys.create({
      name: "Restricted reasoning",
      blockedReasoningLevels: [" MAX ", "max"],
      blockUltracode: true,
    });
    const id = apiKey.id;
    expect(apiKey.blockedReasoningLevels).toEqual(["max"]);
    expect(apiKey.blockUltracode).toBe(true);
    await caller.apiKeys.update({ id, blockedReasoningLevels: ["low", "xhigh"] });
    await caller.apiKeys.update({ id, name: "Renamed", blockedModels: ["claude-opus-*"] });
    const restrictions = { blockedReasoningLevels: ["low", "xhigh"], blockUltracode: true };
    expect((await caller.apiKeys.regenerate({ id })).apiKey).toMatchObject(restrictions);
    expect((await caller.apiKeys.list()).find((key) => key.id === id)).toMatchObject(restrictions);
    await expect(caller.apiKeys.update({ id, blockedReasoningLevels: ["typo"] })).rejects.toThrow();

    const defaults = { blockedReasoningLevels: [], blockUltracode: false };
    expect(await caller.apiKeys.update({ id, ...defaults })).toMatchObject({ ...defaults, blockedModels: ["claude-opus-*"] });
    expect((await caller.apiKeys.create({ name: "Unrestricted" })).apiKey).toMatchObject(defaults);
  });

  test("creates and updates a key's model blocklist", async () => {
    const created = await caller.apiKeys.create({ name: "Router blocklist", blockedModels: ["claude-fable-5-2"] });
    expect(created.apiKey.blockedModels).toEqual(["claude-fable-5-2"]);

    const id = created.apiKey.id;
    const updated = await caller.apiKeys.update({ id, blockedModels: ["claude-opus-*", " claude-fable-5-2 "] });
    expect(updated.blockedModels).toEqual(["claude-opus-*", "claude-fable-5-2"]);
    expect((await caller.apiKeys.update({ id, name: "Renamed" })).blockedModels).toEqual(updated.blockedModels);
    expect((await caller.apiKeys.list()).find((apiKey) => apiKey.id === id)?.blockedModels).toEqual(updated.blockedModels);

    expect((await caller.apiKeys.update({ id, blockedModels: [] })).blockedModels).toEqual([]);
    expect((await caller.apiKeys.create({ name: "Router no blocklist" })).apiKey.blockedModels).toEqual([]);
    await expect(caller.apiKeys.update({ id, blockedModels: [""] })).rejects.toThrow();
  });
});

describe("appRouter settings", () => {
  test("updates raw HTTP logging setting", async () => {
    const updated = await caller.settings.update({ rawHttpLoggingEnabled: true });
    expect(updated.rawHttpLoggingEnabled).toBe(true);
    const settings = await caller.settings.get();
    expect(settings.rawHttpLoggingEnabled).toBe(true);
    expect(settings.proxyPort).toBe(8485);
    await caller.settings.update({ rawHttpLoggingEnabled: false });
  });
});

describe("appRouter sticky sessions", () => {
  test("lists pending sessions separately from active sessions", async () => {
    const account = createAccount({ name: "Pending router owner" });
    const key = `sid:router-pending-${process.pid}`;
    claimPendingSticky(key, account.id, 1_000);

    const page = await caller.stickySessions.list({ search: key });
    expect(page.total).toBe(1);
    expect(page.activeCount).toBe(0);
    expect(page.pendingCount).toBe(1);
    expect(page.entries[0]?.status).toBe("pending");
  });

  test("blocks selected and filtered sessions while rejecting an unfiltered bulk block", async () => {
    const account = createAccount({ name: "Sticky router owner" });
    const prefix = `sid:router-block-${process.pid}-`;
    claimSticky(`${prefix}a`, account.id, 1_000);
    claimSticky(`${prefix}b`, account.id, 2_000);

    const selected = await caller.stickySessions.blockSelected({ keys: [`${prefix}a`] });
    expect(selected.blockedCount).toBe(1);
    expect(getSticky(`${prefix}a`)?.status).toBe("blocked");
    await expect(caller.stickySessions.blockFiltered({})).rejects.toThrow(
      "At least one sticky-session filter is required",
    );

    const filtered = await caller.stickySessions.blockFiltered({ search: `${prefix}b` });
    expect(filtered.blockedCount).toBe(1);
    const page = await caller.stickySessions.list({ search: prefix });
    expect(page.total).toBe(2);
    expect(page.activeCount).toBe(0);
    expect(page.entries.every((entry) => entry.status === "blocked")).toBe(true);
  });
});
