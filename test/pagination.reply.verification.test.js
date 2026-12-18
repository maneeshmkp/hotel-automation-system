import { describe, expect, it } from "vitest";
import { sleep } from "../src/utils/time.js";
import { createTestHotel } from "./helpers/createTestHotel.js";
import { createMockHotelApi } from "./helpers/mockHotelApi.js";

describe("pagination + uncertain-reply verification", () => {
  it("marks the bookings report incomplete when page 2 fails but page 3 succeeds", async () => {
    const mock = createMockHotelApi({
      hotelTime: "14:39",
      bookingsPageSize: 1
    });
    mock.upsertBooking({
      booking_id: "B-PAGE1",
      guest: "One",
      room_type: "single",
      step_free: false,
      children: 0,
      status: "expected"
    });
    mock.upsertBooking({
      booking_id: "B-PAGE2",
      guest: "Two",
      room_type: "double",
      step_free: true,
      children: 0,
      status: "expected"
    });
    mock.upsertBooking({
      booking_id: "B-PAGE3",
      guest: "Three",
      room_type: "family",
      step_free: false,
      children: 1,
      status: "expected"
    });
    mock.refreshBookingsSnapshot();
    mock.state.failPlan["GET /bookings?page=2"] = Array.from({ length: 6 }, () => ({
      status: 503,
      retryAfter: 0
    }));

    mock.arrive("B-PAGE3");

    const hotel = createTestHotel(mock, {
      defaultGetRetries: 0,
      default503GetRetries: 0,
      arrivalBookingRefreshIntervalMs: 0
    });

    await hotel.runCycle();

    const state = hotel.getState();
    expect(state.bookingsReportIncomplete).toBe(true);
    expect(state.failedBookingPages).toContain(2);
    expect(state.bookings.some((booking) => booking.booking_id === "B-PAGE3")).toBe(true);
    expect(state.bookings.some((booking) => booking.booking_id === "B-PAGE2")).toBe(false);
    expect(mock.state.assignments.some((item) => item.booking_id === "B-PAGE3")).toBe(true);
  }, 20_000);

  it("retries a previously failed bookings page before the arrival deadline", async () => {
    const mock = createMockHotelApi({
      hotelTime: "14:40",
      bookingsPageSize: 1
    });
    mock.upsertBooking({
      booking_id: "B-FILLER",
      guest: "Filler",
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
      status: "expected"
    });
    mock.refreshBookingsSnapshot();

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
    expect(hotel.getState().bookingsReportIncomplete).toBe(true);
    expect(hotel.getState().failedBookingPages).toContain(2);
    expect(hotel.getState().pendingArrivals).toContain("B1465");
    expect(mock.state.assignments.some((item) => item.booking_id === "B1465")).toBe(false);

    // Page recovers; the next critical refresh must retry the failed page and assign.
    mock.state.failPlan["GET /bookings?page=2"] = [];
    mock.setHotelTime("14:50");
    await hotel.refreshStatus();
    await hotel.runCycle();

    expect(hotel.getState().bookingsReportIncomplete).toBe(false);
    expect(hotel.getState().failedBookingPages).toEqual([]);
    expect(mock.state.assignments.some((item) => item.booking_id === "B1465")).toBe(true);
    expect(hotel.getState().pendingArrivals).not.toContain("B1465");
  }, 20_000);

  it("reconciles an uncertain reply that already landed instead of posting a duplicate", async () => {
    const mock = createMockHotelApi({ hotelTime: "10:00" });
    mock.state.failPlan["POST /reply"] = [
      { status: 503, applyBeforeFail: true, body: { error: "gateway" }, retryAfter: 0 }
    ];
    mock.pushEvent("message.received", {
      message_id: "M-UNCERTAIN",
      booking_id: "B1",
      text: "Where is breakfast served?"
    });

    const hotel = createTestHotel(mock, {
      uncertainReplyMaxRetries: 3,
      minRequestIntervalMs: 0
    });

    await hotel.runCycle();
    expect(mock.state.replies.has("M-UNCERTAIN")).toBe(true);
    expect(hotel.getState().processedMessages).not.toContain("M-UNCERTAIN");

    for (let i = 0; i < 5; i += 1) {
      await sleep(900);
      await hotel.runCycle();
      if (hotel.getState().processedMessages.includes("M-UNCERTAIN")) break;
    }

    expect(hotel.getState().processedMessages).toContain("M-UNCERTAIN");
    const replyCalls = mock.state.requestLog.filter((item) => item.path === "/reply");
    expect(replyCalls.length).toBe(2);
    expect(mock.state.replies.size).toBe(1);
  }, 15_000);

  it("keeps safety uncertain-reply delays inside the 30-minute deadline window", async () => {
    const mock = createMockHotelApi({ hotelTime: "11:00" });
    mock.state.failPlan["POST /reply"] = Array.from({ length: 3 }, () => ({
      status: 503,
      body: { error: "gateway" },
      retryAfter: 0
    }));
    mock.pushEvent("message.received", {
      message_id: "M-SAFE",
      booking_id: "B1",
      text: "There is smoke and someone could get hurt"
    });

    const hotel = createTestHotel(mock, {
      uncertainReplyMaxRetries: 3,
      messageUrgentRetryMaxAttempts: 6,
      messageUrgentRetryMaxDelayMs: 250,
      minRequestIntervalMs: 0
    });

    const started = Date.now();
    for (let i = 0; i < 12; i += 1) {
      await hotel.runCycle();
      if (mock.state.replies.has("M-SAFE")) break;
      await sleep(280);
    }

    expect(mock.state.replies.has("M-SAFE")).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);

    // Safety message received at 11:00, then hotel time jumps near the deadline while a
    // long wall-clock retryAfter is still pending — deadline pressure must override it.
    const mockLate = createMockHotelApi({ hotelTime: "11:00" });
    mockLate.state.failPlan["POST /reply"] = [
      { status: 503, body: { error: "gateway" }, retryAfter: 60 }
    ];
    mockLate.pushEvent("message.received", {
      message_id: "M-SAFE-LATE",
      booking_id: "B1",
      text: "There is smoke and someone could get hurt"
    });
    const lateHotel = createTestHotel(mockLate, {
      messageUrgentRetryMaxDelayMs: 3_000,
      minRequestIntervalMs: 0
    });
    await lateHotel.runCycle();
    expect(lateHotel.getState().pendingMessages).toContain("M-SAFE-LATE");
    expect(mockLate.state.replies.has("M-SAFE-LATE")).toBe(false);

    mockLate.setHotelTime("11:26");
    await lateHotel.refreshStatus();
    await lateHotel.runCycle();

    expect(mockLate.state.replies.has("M-SAFE-LATE")).toBe(true);
  }, 20_000);
});
