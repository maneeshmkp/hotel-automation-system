import { describe, expect, it } from "vitest";
import { createTestHotel } from "./helpers/createTestHotel.js";
import { createMockHotelApi } from "./helpers/mockHotelApi.js";

function createRuntime(mock) {
  return createTestHotel(mock);
}

describe("messages and repairs", () => {
  it("replies once with correct topics and escalation flags", async () => {
    const mock = createMockHotelApi({ hotelTime: "10:00" });
    mock.createBooking({
      booking_id: "B1",
      guest: "A",
      room_type: "double",
      step_free: false,
      children: 0,
      status: "expected",
      room: 203
    });
    mock.findRoom(203).occupied_by = "B1";

    mock.pushEvent("message.received", {
      message_id: "M-noise",
      booking_id: "B1",
      text: "The neighbours are very loud"
    });
    mock.pushEvent("message.received", {
      message_id: "M-refund",
      booking_id: "B1",
      text: "I want a refund please"
    });
    mock.pushEvent("message.received", {
      message_id: "M-safety",
      booking_id: "B1",
      text: "There is smoke and someone could get hurt"
    });
    mock.pushEvent("message.received", {
      message_id: "M-broken",
      booking_id: "B1",
      text: "The shower is broken and not working in room 203"
    });

    const hotel = createRuntime(mock);
    await hotel.runCycle();

    expect(mock.state.replies.get("M-noise")).toMatchObject({
      topics: expect.arrayContaining(["noise"]),
      escalate: false
    });
    expect(mock.state.replies.get("M-refund")).toMatchObject({
      topics: expect.arrayContaining(["refund"]),
      escalate: true
    });
    expect(String(mock.state.replies.get("M-refund").text).toLowerCase()).not.toMatch(/we will refund|i will refund|approved a refund/);
    expect(String(mock.state.replies.get("M-refund").text).toLowerCase()).toMatch(/manager|escalat/);
    expect(mock.state.replies.get("M-safety")).toMatchObject({
      topics: expect.arrayContaining(["safety"]),
      escalate: true
    });
    expect(mock.state.replies.get("M-broken")).toMatchObject({
      topics: expect.arrayContaining(["room_problem"]),
      escalate: false
    });
    expect(mock.state.repairJobs).toEqual([
      expect.objectContaining({ room: 203 })
    ]);
  });

  it("limits repairs to one active job and handles completion", async () => {
    const mock = createMockHotelApi({ hotelTime: "11:00" });
    mock.pushEvent("message.received", {
      message_id: "M1",
      booking_id: "B1",
      text: "Heating is broken in room 101"
    });
    mock.pushEvent("message.received", {
      message_id: "M2",
      booking_id: "B2",
      text: "AC is not working in room 102"
    });

    const hotel = createRuntime(mock);
    await hotel.runCycle();
    expect(mock.state.activeRepair).toBe("101");
    expect(mock.state.repairJobs).toHaveLength(1);

    mock.completeRepair(101);
    await hotel.pollEvents();
    await hotel.startNextRepair();
    expect(mock.state.activeRepair).toBe("102");
  });

  it("does not send duplicate replies for the same message id", async () => {
    const mock = createMockHotelApi({ hotelTime: "12:00" });
    mock.pushEvent("message.received", {
      message_id: "M-dup",
      booking_id: "B1",
      text: "Where is the gym?"
    });
    const hotel = createRuntime(mock);
    await hotel.runCycle();
    await hotel.runCycle();
    expect(mock.state.replies.size).toBe(1);
  });
});
