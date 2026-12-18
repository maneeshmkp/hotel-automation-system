import { describe, expect, it } from "vitest";
import { classifyMessage } from "../src/messages/classify.js";
import {
  chooseRoom,
  requiredRoomCapacity,
  requiresStepFree,
  roomFitsBooking,
  roomFloor,
  roomType
} from "../src/rooms/selection.js";
import { sleep } from "../src/utils/time.js";
import { createTestHotel } from "./helpers/createTestHotel.js";
import { buildDefaultRooms, createMockHotelApi } from "./helpers/mockHotelApi.js";

function freeRooms(overrides = {}) {
  return buildDefaultRooms().map((room) => ({
    ...room,
    occupied_by: null,
    clean: true,
    cleaner_inside: false,
    ...overrides[room.room]
  }));
}

describe("edge-case verification before next practice", () => {
  it("still assigns floor-1 family when it is the only suitable room left", () => {
    const rooms = freeRooms();
    for (const room of rooms) {
      if (room.type === "family" && room.floor !== 1) room.occupied_by = "taken";
    }
    const chosen = chooseRoom({
      booking_id: "BF1",
      room_type: "family",
      step_free: false,
      children: 0
    }, rooms);
    expect(chosen.room).toBe(105);
  });

  it("prefers higher-floor family rooms for non-step-free guests to conserve floor 1", () => {
    const rooms = freeRooms();
    const chosen = chooseRoom({
      booking_id: "BF2",
      room_type: "family",
      step_free: false,
      children: 0
    }, rooms);
    expect(roomType(chosen)).toBe("family");
    expect(roomFloor(chosen)).toBeGreaterThan(1);
  });

  it("never assigns a higher-floor room to a step-free guest", () => {
    const rooms = freeRooms();
    for (const room of rooms) {
      if (room.floor === 1) room.occupied_by = "taken";
    }
    const chosen = chooseRoom({
      booking_id: "BSF",
      room_type: "family",
      step_free: true,
      children: 0
    }, rooms);
    expect(chosen).toBeNull();
    expect(roomFitsBooking(
      { room: 405, floor: 4, type: "family", occupied_by: null, clean: true },
      { room_type: "family", step_free: true, children: 0 }
    )).toBe(false);
  });

  it("uses a fresh room snapshot after /rooms 503, but refuses a stale snapshot", async () => {
    const mock = createMockHotelApi({ hotelTime: "19:00" });
    mock.createBooking({
      booking_id: "BFRESH",
      guest: "Fresh",
      room_type: "double",
      step_free: false,
      children: 0,
      status: "expected"
    });
    mock.arrive("BFRESH");

    const freshHotel = createTestHotel(mock, {
      defaultGetRetries: 0,
      default503GetRetries: 0,
      roomSnapshotMaxAgeMs: 60_000
    });
    await freshHotel.refreshRooms();
    mock.state.failPlan["GET /rooms"] = [{ status: 503, body: { error: "busy" } }];
    await freshHotel.runCycle();
    expect(mock.state.assignments.some((item) => item.booking_id === "BFRESH")).toBe(true);

    const mockStale = createMockHotelApi({ hotelTime: "19:05" });
    mockStale.createBooking({
      booking_id: "BSTALE",
      guest: "Stale",
      room_type: "double",
      step_free: false,
      children: 0,
      status: "expected"
    });
    mockStale.arrive("BSTALE");
    const staleHotel = createTestHotel(mockStale, {
      defaultGetRetries: 0,
      default503GetRetries: 0,
      roomSnapshotMaxAgeMs: 1
    });
    await staleHotel.refreshRooms();
    await sleep(5);
    mockStale.state.failPlan["GET /rooms"] = [{ status: 503, body: { error: "busy" } }];
    await staleHotel.runCycle();
    expect(mockStale.state.assignments.some((item) => item.booking_id === "BSTALE")).toBe(false);
  });

  it("refreshes room state after a rejected assignment before choosing another room", async () => {
    const mock = createMockHotelApi({ hotelTime: "10:00" });
    mock.state.rejectRooms = new Set(["201"]);
    mock.createBooking({
      booking_id: "BREJ",
      guest: "Retry",
      room_type: "single",
      step_free: false,
      children: 0,
      status: "expected"
    });
    mock.arrive("BREJ");

    const hotel = createTestHotel(mock);
    await hotel.runCycle();

    expect(mock.state.assignments).toHaveLength(1);
    expect(String(mock.state.assignments[0].room)).not.toBe("201");
    const roomGets = mock.state.requestLog.filter((item) => item.method === "GET" && item.path === "/rooms");
    expect(roomGets.length).toBeGreaterThan(1);
  });

  it("does not over-classify ordinary questions as accessibility, safety or capacity needs", () => {
    expect(requiresStepFree({
      room_type: "single",
      step_free: false,
      comment: "Is the restaurant accessible by phone?"
    })).toBe(false);
    expect(requiredRoomCapacity({
      room_type: "single",
      children: 0,
      comment: "What time is breakfast?"
    })).toBe(1);

    const wifi = classifyMessage("Is there wifi in the lobby?");
    expect(wifi.broken).toBe(false);
    expect(wifi.topics).toEqual(["question"]);

    const shower = classifyMessage("Where is the shower?");
    expect(shower.broken).toBe(false);
    expect(shower.safety).toBe(false);

    const trip = classifyMessage("Can I book a day trip tomorrow?");
    expect(trip.safety).toBe(false);
  });

  it("keeps safety and refund replies from retrying without a bound under 429", async () => {
    const mock = createMockHotelApi({ hotelTime: "11:00" });
    mock.state.failPlan["POST /reply"] = Array.from({ length: 10 }, () => ({
      status: 429,
      body: { error: "slow down" },
      retryAfter: 0
    }));
    mock.pushEvent("message.received", {
      message_id: "M-SAFE",
      booking_id: "B1",
      text: "There is smoke and someone could get hurt"
    });

    const hotel = createTestHotel(mock, {
      minRequestIntervalMs: 0,
      messageUrgentRetryMaxAttempts: 3,
      messageUrgentRetryMaxDelayMs: 0
    });
    for (let i = 0; i < 6; i += 1) {
      await hotel.runCycle();
    }

    const replyCalls = mock.state.requestLog.filter((item) => item.path === "/reply");
    expect(replyCalls.length).toBeLessThanOrEqual(4);
    expect(mock.state.replies.has("M-SAFE")).toBe(false);
    expect(hotel.getState().processedMessages).not.toContain("M-SAFE");
  });
});
