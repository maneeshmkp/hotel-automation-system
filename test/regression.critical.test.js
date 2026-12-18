import { describe, expect, it } from "vitest";
import { createBookingCache } from "../src/bookings/cache.js";
import { normalizeBooking } from "../src/bookings/normalize.js";
import { chooseRoom, roomFitsBooking, roomType } from "../src/rooms/selection.js";
import { sleep } from "../src/utils/time.js";
import { createTestHotel } from "./helpers/createTestHotel.js";
import { buildDefaultRooms, createMockHotelApi } from "./helpers/mockHotelApi.js";

describe("critical regression: booking cache and sparse events", () => {
  it("never lets guest.arrived-only booking_id erase cached details", () => {
    const cache = createBookingCache();
    cache.mergeEventBooking({
      booking_id: "B2326",
      guest: "Pat",
      room_type: "double",
      step_free: true,
      children: 1,
      comment: "quiet floor"
    });
    cache.applyEventPayload({ booking_id: "B2326" });
    cache.mergeEventBooking({ booking_id: "B2326", room: null, comment: null });

    expect(cache.get("B2326")).toMatchObject({
      guest: "Pat",
      room_type: "double",
      step_free: true,
      children: 1,
      comment: "quiet floor"
    });
  });

  it("applies booking.created, booking.changed and booking.cancelled correctly", () => {
    const cache = createBookingCache();
    cache.applyEventPayload({
      booking_id: "B1",
      room_type: "single",
      step_free: false,
      children: 0,
      comment: "near lift"
    });
    cache.applyEventPayload({
      booking_id: "B1",
      room_type: "double",
      comment: "sister is joining, need a bigger bed"
    });
    expect(cache.get("B1")).toMatchObject({
      room_type: "double",
      comment: "sister is joining, need a bigger bed",
      step_free: false,
      children: 0
    });

    cache.markCancelled("B1");
    expect(cache.get("B1")).toMatchObject({ cancelled: true, status: "cancelled" });
  });

  it("does not treat non-room status values as room_type", () => {
    const normalized = normalizeBooking({
      booking_id: "B2",
      type: "expected",
      status: "expected"
    });
    expect(normalized.room_type).toBeUndefined();
    expect(normalized.status).toBe("expected");
  });
});

describe("critical regression: room allocation behavior", () => {
  it("never assigns a smaller room than booked", () => {
    expect(roomFitsBooking(
      { room: 101, floor: 1, type: "single" },
      { room_type: "double", step_free: false, children: 0 }
    )).toBe(false);
    expect(roomFitsBooking(
      { room: 103, floor: 1, type: "double" },
      { room_type: "family", step_free: false, children: 0 }
    )).toBe(false);
    expect(roomFitsBooking(
      { room: 105, floor: 1, type: "family" },
      { room_type: "single", step_free: false, children: 0 }
    )).toBe(true);
  });

  it("excludes previously rejected rooms when choosing again", () => {
    const rooms = buildDefaultRooms().map((room) => ({
      ...room,
      occupied_by: null,
      clean: true,
      cleaner_inside: false
    }));
    const first = chooseRoom(
      { booking_id: "R1", room_type: "single", step_free: true, children: 0 },
      rooms
    );
    const second = chooseRoom(
      { booking_id: "R1", room_type: "single", step_free: true, children: 0 },
      rooms,
      { excludeRooms: new Set([String(first.room)]) }
    );
    expect(second.room).not.toBe(first.room);
    expect(second.floor).toBe(1);
  });

  it("retries a different room after a 400 rejection without moving an already suitable guest", async () => {
    const mock = createMockHotelApi({ hotelTime: "10:00" });
    mock.state.rejectRooms = new Set(["101", "102"]);
    mock.createBooking({
      booking_id: "B400",
      guest: "Retry",
      room_type: "single",
      step_free: true,
      children: 0,
      status: "expected"
    });
    mock.arrive("B400");

    const hotel = createTestHotel(mock);
    await hotel.runCycle();
    expect(mock.state.assignments).toHaveLength(0);

    // Rejected rooms are excluded; keep trying until a non-rejected floor-1 room succeeds.
    for (let attempt = 0; attempt < 5 && mock.state.assignments.length === 0; attempt += 1) {
      await sleep(80);
      await hotel.refreshRooms();
      await hotel.assignArrival("B400");
    }

    expect(mock.state.assignments).toHaveLength(1);
    expect(["101", "102"]).not.toContain(String(mock.state.assignments[0].room));
    expect(mock.findRoom(mock.state.assignments[0].room).floor).toBe(1);

    const assignedRoom = mock.state.assignments[0].room;
    await hotel.assignArrival("B400");
    expect(mock.state.assignments).toHaveLength(1);
    expect(mock.state.assignments[0].room).toBe(assignedRoom);
  });
});

describe("critical regression: arrival deadlines and incomplete details", () => {
  it("keeps incomplete arrivals pending and assigns once booking.changed supplies details", async () => {
    const mock = createMockHotelApi({ hotelTime: "11:00" });
    mock.arrive("B2379");

    const hotel = createTestHotel(mock);
    await hotel.runCycle();
    expect(hotel.getState().pendingArrivals).toContain("B2379");
    expect(mock.state.assignments).toHaveLength(0);

    mock.pushEvent("booking.changed", {
      booking_id: "B2379",
      room_type: "family",
      step_free: false,
      children: 2
    });
    mock.upsertBooking({
      booking_id: "B2379",
      room_type: "family",
      step_free: false,
      children: 2,
      status: "expected"
    });

    await hotel.runCycle();
    expect(mock.state.assignments[0]).toMatchObject({ booking_id: "B2379" });
    expect(roomType(mock.findRoom(mock.state.assignments[0].room))).toBe("family");
  });

  it("drops arrivals only after the 30-minute wait when no suitable room exists", async () => {
    const mock = createMockHotelApi({ hotelTime: "12:00" });
    mock.createBooking({
      booking_id: "BWAIT",
      guest: "Wait",
      room_type: "family",
      step_free: false,
      children: 0,
      status: "expected"
    });
    for (const room of mock.state.rooms.filter((item) => item.type === "family")) {
      room.occupied_by = "blocked";
    }
    mock.arrive("BWAIT");

    const hotel = createTestHotel(mock);
    await hotel.runCycle();
    expect(hotel.getState().pendingArrivals).toContain("BWAIT");

    mock.setHotelTime("12:29");
    await hotel.refreshStatus();
    await hotel.assignArrival("BWAIT");
    expect(hotel.getState().pendingArrivals).toContain("BWAIT");

    mock.setHotelTime("12:30");
    await hotel.refreshStatus();
    await hotel.assignArrival("BWAIT");
    expect(hotel.getState().pendingArrivals).not.toContain("BWAIT");
    expect(mock.state.assignments.find((item) => item.booking_id === "BWAIT")).toBeUndefined();
  });
});

describe("critical regression: events, API reliability and POST reconciliation", () => {
  it("stops cleanly on HTTP 410 when the hotel day is finished", async () => {
    const mock = createMockHotelApi({ hotelTime: "22:00", finished: true });
    const hotel = createTestHotel(mock);
    await hotel.refreshStatus();
    expect(hotel.getState().running).toBe(false);

    const polled = await hotel.pollEvents();
    expect(polled).toBe(false);
    expect(hotel.getState().eventCursor).toBe(0);
  });

  it("reconciles an uncertain assign POST from room state before retrying", async () => {
    const mock = createMockHotelApi({ hotelTime: "13:00" });
    mock.state.failPlan["POST /assign"] = [
      { status: 503, applyBeforeFail: true, body: { error: "gateway" } }
    ];
    mock.createBooking({
      booking_id: "B503",
      guest: "Uncertain",
      room_type: "double",
      step_free: false,
      children: 0,
      status: "expected"
    });
    mock.arrive("B503");

    const hotel = createTestHotel(mock);
    await hotel.runCycle();

    expect(mock.state.assignments).toHaveLength(1);
    expect(hotel.getState().assignedArrivals).toContain("B503");
    expect(hotel.getState().pendingArrivals).not.toContain("B503");

    // No second assign attempt should be required after reconciliation.
    const assignCalls = mock.state.requestLog.filter((item) => item.path === "/assign");
    expect(assignCalls).toHaveLength(1);
  });

  it("keeps the cursor unchanged across a failed events GET and dedupes replayed event ids", async () => {
    const mock = createMockHotelApi({ hotelTime: "14:00" });
    mock.pushEvent("booking.created", {
      booking_id: "Bok",
      room_type: "single",
      step_free: false,
      children: 0
    });

    mock.state.failPlan["GET /events"] = [{ status: 503, body: { error: "busy" }, retryAfter: 0 }];
    const hotel = createTestHotel(mock, { defaultGetRetries: 0, default503GetRetries: 0 });
    const originalRequest = hotel.api.apiRequest.bind(hotel.api);
    hotel.api.apiRequest = (endpoint, options = {}) => {
      if (String(endpoint).startsWith("/events")) {
        return originalRequest(endpoint, { ...options, maxRetries: 0, max503Retries: 0 });
      }
      return originalRequest(endpoint, options);
    };

    expect(await hotel.pollEvents()).toBe(false);
    expect(hotel.getState().eventCursor).toBe(0);

    await sleep(2_000);
    expect(await hotel.pollEvents()).toBe(true);
    const cursor = hotel.getState().eventCursor;

    // Re-inject the same event id; processing must stay idempotent.
    mock.state.events.push({ ...mock.state.events[0] });
    expect(await hotel.pollEvents()).toBe(true);
    expect(hotel.getState().eventCursor).toBe(cursor);
    expect(hotel.getState().bookings.filter((booking) => booking.booking_id === "Bok")).toHaveLength(1);
  }, 15_000);
});

describe("critical regression: realistic end-to-end hotel sequence", () => {
  it("handles create → arrive → message/repair → checkout → clean → notice relocation", async () => {
    const mock = createMockHotelApi({ hotelTime: "15:00" });
    mock.createBooking({
      booking_id: "BSEQ",
      guest: "Seq",
      room_type: "double",
      step_free: false,
      children: 0,
      comment: "need a bigger bed",
      status: "expected"
    });
    mock.arrive("BSEQ");

    const hotel = createTestHotel(mock);
    await hotel.runCycle();
    expect(mock.state.assignments).toHaveLength(1);
    const roomNumber = mock.state.assignments[0].room;
    expect(["double", "family"]).toContain(mock.findRoom(roomNumber).type);

    mock.pushEvent("message.received", {
      message_id: "MSEQ",
      booking_id: "BSEQ",
      text: `The shower is broken and not working in room ${roomNumber}`
    });
    await hotel.runCycle();
    expect(mock.state.replies.get("MSEQ")).toMatchObject({
      topics: expect.arrayContaining(["room_problem"]),
      escalate: false
    });
    expect(mock.state.repairJobs.some((job) => String(job.room) === String(roomNumber))).toBe(true);

    mock.checkout("BSEQ", roomNumber);
    await hotel.runCycle();
    expect(mock.findRoom(roomNumber).clean).toBe(false);
    expect(mock.state.activeCleaners.size).toBeGreaterThan(0);
    expect(mock.state.activeCleaners.has(String(roomNumber)) ||
      [...mock.state.activeCleaners].every((item) => !mock.findRoom(item).occupied_by)).toBe(true);

    // Occupy another room, then force a notice relocation.
    mock.createBooking({
      booking_id: "BINS",
      guest: "Inspect",
      room_type: "single",
      step_free: false,
      children: 0,
      status: "in_house",
      room: 302
    }, { emitEvent: false, refreshReport: true });
    mock.findRoom(302).occupied_by = "BINS";
    mock.pushEvent("notice", {
      text: "Room 302 must be empty and clean by 15:30 and remain vacant for 45 minutes"
    });
    await hotel.runCycle();
    expect(hotel.getState().protectedRooms.map(([room]) => room)).toContain("302");
    expect(mock.findRoom(302).occupied_by).toBeNull();
    expect(mock.state.assignments.some((item) => item.booking_id === "BINS" && item.room !== 302)).toBe(true);
  });
});
