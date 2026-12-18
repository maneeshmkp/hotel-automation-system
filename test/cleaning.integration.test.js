import { describe, expect, it } from "vitest";
import { createTestHotel } from "./helpers/createTestHotel.js";
import { createMockHotelApi } from "./helpers/mockHotelApi.js";

function createRuntime(mock) {
  return createTestHotel(mock);
}

describe("cleaning management", () => {
  it("marks checkout rooms dirty and cleans only vacant rooms with at most two cleaners", async () => {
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

    const hotel = createRuntime(mock);
    await hotel.runCycle();
    const roomNumber = mock.state.assignments[0].room;
    mock.checkout("B1", roomNumber);

    // Create three additional dirty vacant rooms.
    mock.findRoom(201).clean = false;
    mock.findRoom(202).clean = false;
    mock.findRoom(203).clean = false;
    mock.findRoom(203).occupied_by = "someone";

    await hotel.runCycle();

    expect(mock.state.activeCleaners.size).toBeLessThanOrEqual(2);
    expect(mock.state.activeCleaners.has("203")).toBe(false);
    expect(mock.state.cleaningJobs.length).toBeGreaterThan(0);

    const cleanedRoom = [...mock.state.activeCleaners][0];
    mock.completeCleaning(cleanedRoom);
    await hotel.pollEvents();
    expect(mock.findRoom(cleanedRoom).clean).toBe(true);
    expect(hotel.getState().activeCleaning).not.toContain(String(cleanedRoom));
  });
});
