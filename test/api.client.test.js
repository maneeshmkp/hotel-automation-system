import { describe, expect, it, vi } from "vitest";
import { createApiClient, responseIndicatesAlreadyReplied } from "../src/api/client.js";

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
      return typeof body === "string" ? body : JSON.stringify(body);
    }
  };
}

describe("API client reliability", () => {
  it("returns data on HTTP 200", async () => {
    const fetchImpl = vi.fn(async () => mockResponse(200, { ok: true }));
    const client = createApiClient({
      baseUrl: "http://mock",
      apiKey: "secret",
      minRequestIntervalMs: 0,
      fetchImpl
    });
    await expect(client.apiRequest("/status")).resolves.toEqual({ ok: true });
  });

  it("does not retry HTTP 400 or 410", async () => {
    const fetch400 = vi.fn(async () => mockResponse(400, { error: "bad" }));
    const client400 = createApiClient({
      baseUrl: "http://mock",
      apiKey: "secret",
      minRequestIntervalMs: 0,
      defaultGetRetries: 3,
      fetchImpl: fetch400
    });
    await expect(client400.apiRequest("/rooms")).rejects.toMatchObject({ status: 400 });
    expect(fetch400).toHaveBeenCalledTimes(1);

    const fetch410 = vi.fn(async () => mockResponse(410, { error: "day over" }));
    const client410 = createApiClient({
      baseUrl: "http://mock",
      apiKey: "secret",
      minRequestIntervalMs: 0,
      defaultGetRetries: 3,
      fetchImpl: fetch410
    });
    await expect(client410.apiRequest("/events?after=0")).rejects.toMatchObject({ status: 410 });
    expect(fetch410).toHaveBeenCalledTimes(1);
  });

  it("retries HTTP 429/500/503/504 with Retry-After support and never retries POST blindly", async () => {
    const sequence = [
      () => mockResponse(503, { error: "busy" }, { "Retry-After": "0" }),
      () => mockResponse(200, { rooms: [] })
    ];
    const fetchImpl = vi.fn(async () => sequence.shift()());
    const client = createApiClient({
      baseUrl: "http://mock",
      apiKey: "secret",
      minRequestIntervalMs: 0,
      defaultGetRetries: 2,
      default503GetRetries: 2,
      fetchImpl
    });
    await expect(client.apiRequest("/rooms")).resolves.toEqual({ rooms: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const postFetch = vi.fn(async () => mockResponse(503, { error: "busy" }));
    const postClient = createApiClient({
      baseUrl: "http://mock",
      apiKey: "secret",
      minRequestIntervalMs: 0,
      fetchImpl: postFetch
    });
    await expect(postClient.apiRequest("/assign", {
      method: "POST",
      body: JSON.stringify({ booking_id: "B1", room: 101 })
    })).rejects.toMatchObject({ status: 503 });
    expect(postFetch).toHaveBeenCalledTimes(1);
  });

  it("rate-limits to at most about five requests per second", async () => {
    const timestamps = [];
    const fetchImpl = vi.fn(async () => {
      timestamps.push(Date.now());
      return mockResponse(200, { ok: true });
    });
    const client = createApiClient({
      baseUrl: "http://mock",
      apiKey: "secret",
      minRequestIntervalMs: 250,
      fetchImpl
    });
    await Promise.all([
      client.apiRequest("/status"),
      client.apiRequest("/status"),
      client.apiRequest("/status")
    ]);
    expect(timestamps[2] - timestamps[0]).toBeGreaterThanOrEqual(450);
  });

  it("detects already-replied responses", () => {
    expect(responseIndicatesAlreadyReplied({ error: "Message already has a reply" })).toBe(true);
    expect(responseIndicatesAlreadyReplied({ error: "invalid" })).toBe(false);
  });
});
