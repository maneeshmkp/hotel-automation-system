import { describe, expect, it } from "vitest";
import { createTestHotel } from "./helpers/createTestHotel.js";
import { createMockHotelApi } from "./helpers/mockHotelApi.js";

function createRuntime(mock, config = {}) {
  return createTestHotel(mock, config);
}

describe("booking and room allocation integration", () => {
  it("assigns rooms for single, double and family bookings", async () => {
    const mock = createMockHotelApi({ hotelTime: "10:00" });
    mock.createBooking({ booking_id: "B1", guest: "A", room_type: "single", step_free: false, children: 0, status: "expected" });
    mock.createBooking({ booking_id: "B2", guest: "B", room_type: "double", step_free: false, children: 0, status: "expected" });
    mock.createBooking({ booking_id: "B3", guest: "C", room_type: "family", step_free: false, children: 0, status: "expected" });
    mock.arrive("B1");
    mock.arrive("B2");
    mock.arrive("B3");

    const hotel = createRuntime(mock);
    await hotel.runCycle();

    const assigned = mock.state.assignments.map((item) => item.booking_id).sort();
    expect(assigned).toEqual(["B1", "B2", "B3"]);
  });

  it("handles guest.arrived with only booking_id using the booking cache", async () => {
    const mock = createMockHotelApi({ hotelTime: "09:00" });
    mock.createBooking({
      booking_id: "B2326",
      guest: "Pat",
      room_type: "double",
      step_free: false,
      children: 0,
      comment: "quiet please",
      status: "expected"
    });
    // Arrival payload intentionally incomplete.
    mock.arrive("B2326");

    const hotel = createRuntime(mock);
    await hotel.runCycle();

    expect(mock.state.assignments).toHaveLength(1);
    expect(mock.state.assignments[0]).toMatchObject({ booking_id: "B2326" });
    const room = mock.findRoom(mock.state.assignments[0].room);
    expect(["double", "family"]).toContain(room.type);
  });

  it("can allocate when booking report is stale but booking.created populated the cache", async () => {
    const mock = createMockHotelApi({ hotelTime: "11:00" });
    // Do not refresh the hourly report; only event cache should supply details.
    mock.createBooking({
      booking_id: "B2345",
      guest: "Lee",
      room_type: "single",
      step_free: true,
      children: 0,
      status: "expected"
    }, { refreshReport: false });
    mock.arrive("B2345");

    const hotel = createRuntime(mock);
    await hotel.runCycle();

    expect(mock.state.assignments[0].booking_id).toBe("B2345");
    expect(mock.findRoom(mock.state.assignments[0].room).floor).toBe(1);
  });

  it("retrieves missing details from the bookings report when events only have booking_id", async () => {
    const mock = createMockHotelApi({ hotelTime: "12:00" });
    mock.upsertBooking({
      booking_id: "B2379",
      guest: "Sam",
      room_type: "family",
      step_free: false,
      children: 2,
      status: "expected"
    });
    mock.refreshBookingsSnapshot();
    // No booking.created event — only arrival id + report.
    mock.arrive("B2379");

    const hotel = createRuntime(mock);
    await hotel.runCycle();

    expect(mock.state.assignments[0]).toMatchObject({ booking_id: "B2379" });
    expect(mock.findRoom(mock.state.assignments[0].room).type).toBe("family");
  });

  it("honours booking comments that require a larger room", async () => {
    const mock = createMockHotelApi({ hotelTime: "13:00" });
    mock.createBooking({
      booking_id: "B2340",
      guest: "Kim",
      room_type: "single",
      step_free: false,
      children: 0,
      comment: "My sister is joining and we need a bigger bed",
      status: "expected"
    });
    mock.arrive("B2340");

    const hotel = createRuntime(mock);
    await hotel.runCycle();

    const room = mock.findRoom(mock.state.assignments[0].room);
    expect(["double", "family"]).toContain(room.type);
  });

  it("does not assign cancelled bookings and stops waiting after 30 hotel minutes", async () => {
    const mock = createMockHotelApi({ hotelTime: "14:00" });
    mock.createBooking({
      booking_id: "B9",
      guest: "Out",
      room_type: "single",
      step_free: false,
      children: 0,
      status: "expected"
    });
    mock.pushEvent("booking.cancelled", { booking_id: "B9" });
    mock.arrive("B9");

    const hotel = createRuntime(mock);
    await hotel.runCycle();
    expect(mock.state.assignments).toHaveLength(0);

    mock.createBooking({
      booking_id: "B10",
      guest: "Wait",
      room_type: "family",
      step_free: false,
      children: 0,
      status: "expected"
    });
    // Occupy every family room so no assignment is possible.
    for (const room of mock.state.rooms.filter((item) => item.type === "family")) {
      room.occupied_by = "other";
      room.clean = true;
    }
    mock.arrive("B10");
    await hotel.runCycle();
    expect(hotel.getState().pendingArrivals).toContain("B10");

    mock.setHotelTime("14:30");
    await hotel.refreshStatus();
    await hotel.assignArrival("B10");
    expect(hotel.getState().pendingArrivals).not.toContain("B10");
    expect(mock.state.assignments.find((item) => item.booking_id === "B10")).toBeUndefined();
  });

  it("does not double-assign or unnecessarily move an already accommodated guest", async () => {
    const mock = createMockHotelApi({ hotelTime: "15:00" });
    mock.createBooking({
      booking_id: "B20",
      guest: "Stay",
      room_type: "double",
      step_free: false,
      children: 0,
      status: "expected"
    });
    mock.arrive("B20");
    const hotel = createRuntime(mock);
    await hotel.runCycle();
    const firstRoom = mock.state.assignments[0].room;

    mock.arrive("B20");
    await hotel.runCycle();
    const assignmentsForGuest = mock.state.assignments.filter((item) => item.booking_id === "B20");
    expect(assignmentsForGuest).toHaveLength(1);
    expect(assignmentsForGuest[0].room).toBe(firstRoom);
  });

  it("handles concurrent arrivals without assigning the same room twice", async () => {
    const mock = createMockHotelApi({ hotelTime: "16:00" });
    for (let i = 1; i <= 5; i += 1) {
      mock.createBooking({
        booking_id: `C${i}`,
        guest: `G${i}`,
        room_type: "single",
        step_free: false,
        children: 0,
        status: "expected"
      });
      mock.arrive(`C${i}`);
    }
    const hotel = createRuntime(mock);
    await hotel.runCycle();
    const rooms = mock.state.assignments.map((item) => item.room);
    expect(new Set(rooms).size).toBe(rooms.length);
    expect(rooms).toHaveLength(5);
  });
});
