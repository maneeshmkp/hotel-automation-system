import { describe, expect, it } from "vitest";
import { extractRoomNumbers, parseNoticeRequirements } from "../src/notices/parse.js";

describe("notice parsing", () => {
  it("extracts multiple affected rooms without hardcoding practice values", () => {
    expect(extractRoomNumbers("Rooms 201, 202 and room 205 must stay empty")).toEqual([201, 202, 205]);
    expect(extractRoomNumbers("Keep room 403 vacant by 14:00")).toEqual([403]);
  });

  it("parses deadlines and hold durations for different notices", () => {
    const parsed = parseNoticeRequirements(
      "Rooms 301 and 302 must be empty and clean by 13:30 and remain vacant for 2 hours",
      { currentHotelMinute: 12 * 60 }
    );
    expect(parsed.requiresVacantRooms).toBe(true);
    expect(parsed.numbers).toEqual([301, 302]);
    expect(parsed.deadline).toBe(13 * 60 + 30);
    expect(parsed.holdDuration).toBe(120);
    expect(parsed.expiresAt).toBe(13 * 60 + 30 + 120);
  });

  it("detects repair and cleaning intents in notices", () => {
    const parsed = parseNoticeRequirements("Repair the heating in room 104 and clean room 105");
    expect(parsed.numbers).toEqual([104, 105]);
    expect(parsed.needsRepair).toBe(true);
    expect(parsed.needsCleaning).toBe(true);
  });
});
