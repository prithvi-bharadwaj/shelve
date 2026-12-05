import { afterEach, describe, expect, it } from "vitest";
import { loadBackground, type BackgroundHarness } from "./helpers/backgroundHarness";

let harness: BackgroundHarness | null = null;

afterEach(() => {
  harness?.cleanup();
  harness = null;
});

const flushMicrotasks = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("shelve free tier", () => {
  it("lists the hosted model without any credential", async () => {
    harness = await loadBackground();
    const res = (await harness.invokeMessage({ type: "listModels", provider: "shelve" })) as {
      models: Array<{ id: string; name: string }>;
    };
    expect(res.models).toEqual([{ id: "gemini-3.1-flash-lite", name: "Shelve Free (Gemini Flash Lite)" }]);
  });

  it("mints an install token, stores the remaining count, and maps 402 to a friendly error", async () => {
    harness = await loadBackground();
    harness.fetchMock.mockResolvedValueOnce({
      status: 402,
      ok: false,
      headers: { get: (name: string) => (name === "x-shelve-actions-remaining" ? "0" : null) },
      json: async () => ({ error: "free_actions_exhausted" }),
      text: async () => JSON.stringify({ error: "free_actions_exhausted" }),
    });
    const { PROVIDERS } = await import("../public/background/providers.js");
    await expect(
      PROVIDERS.shelve.classify({}, "system prompt", "user prompt", { type: "object", properties: {} })
    ).rejects.toThrow(/included Shelve actions are used up/i);
    await flushMicrotasks();
    expect(harness.mock.localData.installToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(harness.mock.localData.freeActionsRemaining).toBe("0");
  });

  it("maps a 403 challenge page to a friendly retry message", async () => {
    harness = await loadBackground();
    harness.fetchMock.mockResolvedValueOnce({
      status: 403,
      ok: false,
      headers: { get: () => null },
      json: async () => {
        throw new Error("not json");
      },
      text: async () => "<!DOCTYPE html>Vercel Security Checkpoint",
    });
    const { PROVIDERS } = await import("../public/background/providers.js");
    await expect(
      PROVIDERS.shelve.classify({}, "system prompt", "user prompt", { type: "object", properties: {} })
    ).rejects.toThrow(/temporary security check/i);
  });

  it("maps 5xx outages to friendly messages instead of raw codes", async () => {
    harness = await loadBackground();
    const reply = (status: number, body: unknown) => ({
      status,
      ok: false,
      headers: { get: () => null },
      json: async () => {
        if (body === null) throw new Error("not json");
        return body;
      },
      text: async () => (body === null ? "DEPLOYMENT_PAUSED" : JSON.stringify(body)),
    });
    harness.fetchMock
      .mockResolvedValueOnce(reply(503, null))
      .mockResolvedValueOnce(reply(503, { error: "capacity", retryTomorrow: true }));
    const { PROVIDERS } = await import("../public/background/providers.js");
    const call = () => PROVIDERS.shelve.classify({}, "s", "u", { type: "object", properties: {} });
    await expect(call()).rejects.toThrow(/temporarily unavailable/i);
    await expect(call()).rejects.toThrow(/at capacity today/i);
  });

  it("reuses the same install token across calls", async () => {
    harness = await loadBackground((mock) => mock.seedLocal({ installToken: "11111111-2222-3333-4444-555555555555" }));
    const notFound = { status: 500, ok: false, headers: { get: () => null }, json: async () => ({}), text: async () => "{}" };
    harness.fetchMock.mockResolvedValue(notFound);
    const { PROVIDERS } = await import("../public/background/providers.js");
    await PROVIDERS.shelve.classify({}, "s", "u", { type: "object", properties: {} }).catch(() => undefined);
    const call = harness.fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(call[1].headers.Authorization).toBe("Bearer 11111111-2222-3333-4444-555555555555");
  });
});

describe("quota propagation and budget exemption", () => {
  it("commands surface the quota marker and ignore the BYOK budget cap on shelve", async () => {
    harness = await loadBackground((mock) => {
      mock.seedLocal({ dataNoticeAck: true, spentUsd: 99 });
      mock.seedSync({ provider: "shelve", budgetUsd: 1 });
    });
    harness.mock.chrome.tabs.query.mockImplementation(async () => [
      { id: 21, windowId: 1, url: "https://docs.test/one", title: "One", active: false, pinned: false, incognito: false, groupId: -1, index: 0 },
      { id: 22, windowId: 1, url: "https://docs.test/two", title: "Two", active: false, pinned: false, incognito: false, groupId: -1, index: 1 },
    ]);
    harness.fetchMock.mockResolvedValue({
      status: 402,
      ok: false,
      headers: { get: (name: string) => (name === "x-shelve-actions-remaining" ? "0" : null) },
      json: async () => ({ error: "free_actions_exhausted" }),
      text: async () => JSON.stringify({ error: "free_actions_exhausted" }),
    });
    const res = (await harness.invokeMessage({ type: "command", query: "group my docs tabs", windowId: 1 })) as {
      error?: string;
      quota?: boolean;
    };
        expect(res.quota).toBe(true);
    expect(res.error).toMatch(/included Shelve actions/i);
  });
});
