import { createHotelAutomation } from "../../src/hotel.js";

export function createTestHotel(mock, config = {}) {
  return createHotelAutomation({
    env: {
      HOTEL_API_KEY: "test-key",
      HOTEL_API_URL: "http://mock/api/hotel/v1"
    },
    // Always delegate so tests can replace mock.fetchImpl later.
    fetchImpl: (url, init) => mock.fetchImpl(url, init),
    config: {
      minRequestIntervalMs: 0,
      pollIntervalMs: 10,
      arrivalBookingRefreshIntervalMs: 0,
      defaultRequestTimeoutMs: 2_000,
      ...config
    }
  });
}
