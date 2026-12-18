import { describe, expect, it } from "vitest";
import { sleep } from "../src/utils/time.js";
import { createTestHotel } from "./helpers/createTestHotel.js";
import { createMockHotelApi } from "./helpers/mockHotelApi.js";

describe("post-run B1465 / M101 practice defects", () => {
  it("recovers allocation details from later bookings pages when page 2 keeps 503ing", async () => {
    const mock = createMockHotelApi({
      hotelTime: "14:39",
      bookingsPageSize: 1
    });
    mock.upsertBooking({
      booking_id: "B-PAGE1",
      guest: "Filler One",
      room_type: "single",
      step_free: false,
      children: 0,
      status: "expected"
    });
    mock.upsertBooking({
      booking_id: "B-PAGE2",
      guest: "Filler Two",
      room_type: "single",
      step_free: false,
      children: 0,
      status: "expected"
    });
    mock.upsertBooking({
      booking_id: "B1465",
      guest: "Quentin Hughes",
      room_type: "double",
      step_free: true,
      children: 1,
      comment: "quiet please",
      status: "expected"
    });
    mock.refreshBookingsSnapshot();

    // Enough 503s to exhaust the short page-2 retry budget; critical mode must
    // still continue to page 3 instead of aborting pagination.
    mock.state.failPlan["GET /bookings?page=2"] = Array.from({ length: 6 }, () => ({
      status: 503,
      retryAfter: 0
    }));

    mock.arrive("B1465");

    const hotel = createTestHotel(mock, {
      defaultGetRetries: 0,
      default503GetRetries: 0,
      arrivalBookingRefreshIntervalMs: 0
    });

    await hotel.runCycle();

    expect(mock.state.assignments.some((item) => item.booking_id === "B1465")).toBe(true);
    expect(hotel.getState().pendingArrivals).not.toContain("B1465");
  }, 20_000);

  it("keeps reconciling uncertain 503 replies instead of abandoning after one retry", async () => {
    const mock = createMockHotelApi({ hotelTime: "10:50" });
    mock.state.failPlan["POST /reply"] = [
      { status: 503, body: { error: "gateway" }, retryAfter: 0 },
      { status: 503, body: { error: "gateway" }, retryAfter: 0 },
      { status: 503, body: { error: "gateway" }, retryAfter: 0 }
    ];
    mock.pushEvent("message.received", {
      message_id: "M101",
      booking_id: "B1",
      text: "What time is breakfast served?"
    });

    const hotel = createTestHotel(mock, {
      uncertainReplyMaxRetries: 3,
      minRequestIntervalMs: 0
    });

    for (let i = 0; i < 8; i += 1) {
      await hotel.runCycle();
      await sleep(1_100);
      if (mock.state.replies.has("M101")) break;
    }

    expect(mock.state.replies.has("M101")).toBe(true);
    const replyCalls = mock.state.requestLog.filter((item) => item.path === "/reply");
    expect(replyCalls.length).toBeGreaterThan(2);
  }, 20_000);
});
