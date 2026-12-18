import { describe, expect, it } from "vitest";
import { classifyMessage } from "../src/messages/classify.js";
import {
  chooseRoom,
  requiredRoomCapacity,
  requiresStepFree,
  roomFloor,
  roomType
} from "../src/rooms/selection.js";
import { createTestHotel } from "./helpers/createTestHotel.js";
import { buildDefaultRooms, createMockHotelApi } from "./helpers/mockHotelApi.js";

describe("post-run analysis regressions (B7586 / scoring gaps)", () => {
  it("keeps floor-1 family rooms free for step-free guests when higher floors are available", () => {
    const rooms = buildDefaultRooms().map((room) => ({
      ...room,
      occupied_by: null,
      clean: true,
      cleaner_inside: false
    }));

    const nonStepFree = chooseRoom({
      booking_id: "B7531",
      room_type: "family",
      step_free: false,
      children: 0
    }, rooms);
    expect(roomType(nonStepFree)).toBe("family");
    expect(roomFloor(nonStepFree)).not.toBe(1);

    // Occupy the chosen higher-floor family room and leave only 105 free.
    rooms.find((room) => room.room === nonStepFree.room).occupied_by = "other";
    const stepFree = chooseRoom({
      booking_id: "B7586",
      room_type: "family",
      step_free: true,
      children: 0
    }, rooms);
    expect(stepFree.room).toBe(105);
  });

  it("recognizes additional guest-request comment patterns", () => {
    expect(requiredRoomCapacity({
      room_type: "single",
      children: 0,
      comment: "We need a double please"
    })).toBe(2);
    expect(requiredRoomCapacity({
      room_type: "single",
      children: 0,
      comment: "My partner got delayed and will be joining me"
    })).toBe(2);
    expect(requiresStepFree({
      room_type: "single",
      step_free: false,
      comment: "Father uses crutches"
    })).toBe(true);
  });

  it("still assigns from a fresh room snapshot when /rooms refresh fails", async () => {
    const mock = createMockHotelApi({ hotelTime: "19:00" });
    mock.createBooking({
      booking_id: "B7586",
      guest: "Aisha Ito",
      room_type: "double",
      step_free: false,
      children: 0,
      status: "expected"
    });
    mock.arrive("B7586");

    const hotel = createTestHotel(mock, {
      defaultGetRetries: 0,
      default503GetRetries: 0,
      roomSnapshotMaxAgeMs: 60_000
    });
    await hotel.refreshRooms();
    mock.state.failPlan["GET /rooms"] = [{ status: 503, body: { error: "busy" } }];

    await hotel.runCycle();
    expect(mock.state.assignments.some((item) => item.booking_id === "B7586")).toBe(true);
  });

  it("classifies broader repair and safety wording used in practice messages", () => {
    expect(classifyMessage("The TV won't turn on").topics).toContain("room_problem");
    expect(classifyMessage("There is water everywhere from the shower").broken).toBe(true);
    expect(classifyMessage("Please send help, there is blood").escalate).toBe(true);
    expect(classifyMessage("I want you to charge me a refund").escalate).toBe(true);
  });
});
