import { describe, expect, it } from "vitest";
import { createTestHotel } from "./helpers/createTestHotel.js";
import { createMockHotelApi } from "./helpers/mockHotelApi.js";

function createRuntime(mock) {
  return createTestHotel(mock);
}

describe("notice handling", () => {
  it("relocates guests, cleans, and protects affected rooms for the required period", async () => {
    const mock = createMockHotelApi({ hotelTime: "12:00" });
    mock.createBooking({
      booking_id: "B1",
      guest: "Occ",
      room_type: "double",
      step_free: false,
      children: 0,
      status: "in_house",
      room: 204
    });
    mock.findRoom(204).occupied_by = "B1";
    mock.findRoom(204).clean = true;

    mock.pushEvent("notice", {
      text: "Rooms 204 and 205 must be empty and clean by 12:30 and remain vacant for 60 minutes for an inspection"
    });

    const hotel = createRuntime(mock);
    await hotel.runCycle();

    const state = hotel.getState();
    expect(state.protectedRooms.map(([room]) => room).sort()).toEqual(["204", "205"]);
    expect(mock.state.assignments.some((item) => item.booking_id === "B1" && item.room !== 204)).toBe(true);
    expect(mock.findRoom(204).occupied_by).toBeNull();

    // Room 205 should be prioritized for cleaning if dirty.
    mock.findRoom(205).clean = false;
    await hotel.refreshRooms();
    await hotel.startCleaning();
    expect([...mock.state.activeCleaners]).toContain("205");
  });

  it("handles notices with different room sets and deadlines without hardcoded practice rooms", async () => {
    const mock = createMockHotelApi({ hotelTime: "15:00" });
    mock.pushEvent("notice", {
      text: "Keep room 401 vacant by 15:15 for one hour"
    });
    const hotel = createRuntime(mock);
    await hotel.runCycle();
    const protectedRooms = Object.fromEntries(hotel.getState().protectedRooms);
    expect(protectedRooms["401"]).toBe(15 * 60 + 15 + 60);
  });
});
