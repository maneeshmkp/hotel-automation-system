import { describe, expect, it } from "vitest";
import {
  extractBookingUpdate,
  hasAllocationDetails,
  normalizeBooking,
  prepareBookingForAllocation
} from "../src/bookings/normalize.js";
import { createBookingCache } from "../src/bookings/cache.js";

describe("booking normalization and cache", () => {
  it("normalizes alias field names from event payloads", () => {
    const booking = normalizeBooking({
      bookingId: "B100",
      roomType: "double",
      stepFree: true,
      childCount: 1,
      comments: "Need quiet floor"
    });
    expect(booking.booking_id).toBe("B100");
    expect(booking.room_type).toBe("double");
    expect(booking.step_free).toBe(true);
    expect(booking.children).toBe(1);
    expect(booking.comment).toBe("Need quiet floor");
  });

  it("treats room_type as sufficient allocation detail with safe defaults", () => {
    expect(hasAllocationDetails({ booking_id: "B1", room_type: "single" })).toBe(true);
    const prepared = prepareBookingForAllocation({ booking_id: "B1", room_type: "single" });
    expect(prepared.step_free).toBe(false);
    expect(prepared.children).toBe(0);
  });

  it("rejects bookings without a usable room type", () => {
    expect(hasAllocationDetails({ booking_id: "B1", step_free: false, children: 0 })).toBe(false);
  });

  it("extracts nested booking updates from event payloads", () => {
    const update = extractBookingUpdate({
      booking_id: "B2326",
      data: {
        room_type: "family",
        step_free: false,
        children: 2,
        comment: "family of four"
      }
    });
    expect(update).toMatchObject({
      booking_id: "B2326",
      room_type: "family",
      step_free: false,
      children: 2
    });
  });

  it("does not let sparse guest.arrived payloads wipe cached room details", () => {
    const cache = createBookingCache();
    cache.mergeEventBooking({
      booking_id: "B2326",
      room_type: "double",
      step_free: false,
      children: 0,
      comment: "quiet please"
    });
    cache.mergeEventBooking({ booking_id: "B2326" });
    expect(cache.get("B2326")).toMatchObject({
      room_type: "double",
      step_free: false,
      children: 0,
      comment: "quiet please"
    });
    expect(cache.hasAllocationDetails("B2326")).toBe(true);
  });

  it("updates the booking cache from created/changed events and preserves overrides over stale reports", () => {
    const cache = createBookingCache();
    cache.mergeEventBooking({
      booking_id: "B10",
      room_type: "single",
      step_free: true,
      children: 0,
      comment: "wheelchair"
    });
    cache.ingestReport({
      bookings: [{
        booking_id: "B10",
        room_type: "single",
        step_free: false,
        children: 0,
        comment: "stale"
      }]
    });
    expect(cache.get("B10")).toMatchObject({
      step_free: true,
      comment: "wheelchair"
    });
  });

  it("marks cancellations in the cache", () => {
    const cache = createBookingCache();
    cache.mergeEventBooking({ booking_id: "B11", room_type: "double", step_free: false, children: 0 });
    cache.markCancelled("B11");
    expect(cache.get("B11").cancelled).toBe(true);
    expect(cache.get("B11").status).toBe("cancelled");
  });
});
