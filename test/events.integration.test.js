import { describe, expect, it } from "vitest";
import { sleep } from "../src/utils/time.js";
import { createTestHotel } from "./helpers/createTestHotel.js";
import { createMockHotelApi } from "./helpers/mockHotelApi.js";

describe("event polling", () => {
  it("preserves the cursor after HTTP 503 and later resumes", async () => {
    const mock = createMockHotelApi({ hotelTime: "10:00" });
    mock.createBooking({
      booking_id: "B1",
      guest: "A",
      room_type: "single",
      step_free: false,
      children: 0,
      status: "expected"
    });
    mock.arrive("B1");

    // One hard failure with retries disabled so the poll fails without advancing.
    mock.state.failPlan["GET /events"] = [
      { status: 503, body: { error: "unavailable" }, retryAfter: 0 }
    ];

    const hotel = createTestHotel(mock, {
      defaultGetRetries: 0,
      default503GetRetries: 0
    });
    // Force event requests to skip client-side retries for a deterministic failure.
    const originalRequest = hotel.api.apiRequest.bind(hotel.api);
    hotel.api.apiRequest = (endpoint, options = {}) => {
      if (String(endpoint).startsWith("/events")) {
        return originalRequest(endpoint, { ...options, maxRetries: 0, max503Retries: 0 });
      }
      return originalRequest(endpoint, options);
    };

    const first = await hotel.pollEvents();
    expect(first).toBe(false);
    expect(hotel.getState().eventCursor).toBe(0);
    expect(mock.state.assignments).toHaveLength(0);

    // Backoff still applies after the failed poll; wait briefly then resume.
    await sleep(3_500);
    const second = await hotel.pollEvents();
    expect(second).toBe(true);
    expect(String(hotel.getState().eventCursor)).toMatch(/^E/);
  }, 20_000);

  it("uses the response next cursor and paginates batches of 50", async () => {
    const mock = createMockHotelApi({ hotelTime: "11:00" });
    for (let i = 1; i <= 55; i += 1) {
      mock.pushEvent("booking.created", {
        booking_id: `P${i}`,
        room_type: "single",
        step_free: false,
        children: 0
      });
    }
    const hotel = createTestHotel(mock);
    await hotel.pollEvents();
    expect(hotel.getState().bookings.length).toBe(55);
    expect(hotel.getState().eventCursor).toBe("E55");
  });

  it("ignores duplicate event ids", async () => {
    const mock = createMockHotelApi({ hotelTime: "12:00" });
    const event = mock.pushEvent("message.received", {
      message_id: "M1",
      booking_id: "B1",
      text: "Hello?"
    });
    mock.state.events.push({ ...event });

    const hotel = createTestHotel(mock);
    await hotel.pollEvents();
    expect(mock.state.replies.size).toBe(1);
  });

  it("prevents concurrent polling loops", async () => {
    const mock = createMockHotelApi({ hotelTime: "13:00" });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const originalFetch = mock.handleRequest;
    const hotel = createTestHotel(mock);
    mock.fetchImpl = async (url, init) => {
      if (String(url).includes("/events")) await gate;
      return originalFetch(url, init);
    };
    const first = hotel.pollEvents();
    await sleep(20);
    const secondPromise = hotel.pollEvents();
    release();
    const results = await Promise.all([first, secondPromise]);
    expect(results).toEqual(expect.arrayContaining([true, false]));
  });
});
