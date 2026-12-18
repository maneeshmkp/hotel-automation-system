import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "../src/api/client.js";

function mockResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headers[name] ?? headers[String(name).toLowerCase()] ?? null;
      }
    },
    async text() {
      return JSON.stringify(body);
    }
  };
}

describe("API status handling matrix", () => {
  it.each([
    [429, true],
    [500, true],
    [502, true],
    [503, true],
    [504, true]
  ])("retries GET after HTTP %s", async (status, shouldRetry) => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(mockResponse(status, { error: "temp" }, { "Retry-After": "0" }))
      .mockResolvedValueOnce(mockResponse(200, { ok: true }));
    const client = createApiClient({
      baseUrl: "http://mock",
      apiKey: "secret",
      minRequestIntervalMs: 0,
      defaultGetRetries: 2,
      default503GetRetries: 2,
      fetchImpl
    });
    await expect(client.apiRequest("/rooms")).resolves.toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(shouldRetry ? 2 : 1);
  });

  it("surfaces request timeouts as failures without crashing the caller", async () => {
    const fetchImpl = vi.fn(async () => {
      const error = new Error("timeout");
      error.name = "TimeoutError";
      throw error;
    });
    const client = createApiClient({
      baseUrl: "http://mock",
      apiKey: "secret",
      minRequestIntervalMs: 0,
      defaultGetRetries: 0,
      fetchImpl
    });
    await expect(client.apiRequest("/rooms")).rejects.toThrow(/timeout/i);
  });
});
