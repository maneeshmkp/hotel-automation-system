import { describe, expect, it } from "vitest";
import {
  chooseRoom,
  requiredRoomCapacity,
  requiresStepFree,
  roomFitsBooking,
  roomType
} from "../src/rooms/selection.js";
import { buildDefaultRooms } from "./helpers/mockHotelApi.js";

function freeCleanRooms() {
  return buildDefaultRooms().map((room) => ({ ...room, occupied_by: null, clean: true, cleaner_inside: false }));
}

describe("room selection and guest comments", () => {
  it("derives room types from endings", () => {
    expect(roomType({ room: 101 })).toBe("single");
    expect(roomType({ room: 203 })).toBe("double");
    expect(roomType({ room: 405 })).toBe("family");
  });

  it("assigns single, double and family rooms without downgrading", () => {
    const rooms = freeCleanRooms();
    const single = chooseRoom({ booking_id: "S1", room_type: "single", step_free: false, children: 0 }, rooms);
    const dbl = chooseRoom({ booking_id: "D1", room_type: "double", step_free: false, children: 0 }, rooms);
    const family = chooseRoom({ booking_id: "F1", room_type: "family", step_free: false, children: 0 }, rooms);

    expect(roomType(single)).toBe("single");
    expect(["double", "family"]).toContain(roomType(dbl));
    expect(roomType(family)).toBe("family");
    expect(roomFitsBooking({ room: 101, floor: 1, type: "single" }, { room_type: "double", step_free: false, children: 0 })).toBe(false);
    expect(roomFitsBooking({ room: 105, floor: 1, type: "family" }, { room_type: "single", step_free: false, children: 0 })).toBe(true);
  });

  it("keeps step-free guests on floor 1", () => {
    const rooms = freeCleanRooms();
    const room = chooseRoom({ booking_id: "A1", room_type: "single", step_free: true, children: 0 }, rooms);
    expect(room.floor).toBe(1);
    expect(requiresStepFree({ room_type: "single", comment: "guest uses a wheelchair" })).toBe(true);
  });

  it("upgrades capacity from guest comments such as sister joining / bigger bed", () => {
    expect(requiredRoomCapacity({
      room_type: "single",
      children: 0,
      comment: "My sister is joining and we need a bigger bed"
    })).toBe(2);

    const rooms = freeCleanRooms();
    const room = chooseRoom({
      booking_id: "C1",
      room_type: "single",
      step_free: false,
      children: 0,
      comment: "My sister is joining and we need a bigger bed"
    }, rooms);
    expect(["double", "family"]).toContain(roomType(room));
  });

  it("never selects protected or dirty rooms", () => {
    const rooms = freeCleanRooms();
    rooms.find((room) => room.room === 101).clean = false;
    const protectedRooms = new Map([["102", 999]]);
    const room = chooseRoom(
      { booking_id: "P1", room_type: "single", step_free: true, children: 0 },
      rooms,
      { protectedRooms, reservations: new Map() }
    );
    expect(room.room).not.toBe(101);
    expect(room.room).not.toBe(102);
    expect(room.floor).toBe(1);
  });
});
