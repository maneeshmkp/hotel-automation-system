import {
  bookingId,
  extractBookingUpdate,
  hasAllocationDetails,
  normalizeBooking
} from "./normalize.js";
import { listFrom } from "../utils/lists.js";

export function createBookingCache() {
  const bookings = new Map();
  const eventBookingOverrides = new Map();

  function get(id) {
    if (id == null) return undefined;
    return bookings.get(String(id));
  }

  function mergeDefined(base, incoming) {
    const merged = { ...(base || {}) };
    for (const [key, value] of Object.entries(incoming || {})) {
      // Sparse event payloads may include explicit nulls; never let those erase
      // richer booking.created / report values already in the cache.
      if (value !== undefined && value !== null) merged[key] = value;
    }
    return merged;
  }

  function mergeBooking(incoming) {
    const normalized = normalizeBooking(incoming);
    const id = bookingId(normalized);
    if (id == null) return null;
    const key = String(id);
    const merged = mergeDefined(bookings.get(key), { ...normalized, booking_id: id });
    bookings.set(key, merged);
    return merged;
  }

  function mergeEventBooking(incoming) {
    const normalized = normalizeBooking(incoming);
    const id = bookingId(normalized);
    if (id == null) return null;
    const key = String(id);
    const update = mergeDefined(eventBookingOverrides.get(key), { ...normalized, booking_id: id });
    eventBookingOverrides.set(key, update);
    return mergeBooking(update);
  }

  function applyEventPayload(payload) {
    const update = extractBookingUpdate(payload);
    if (!update) return null;
    return mergeEventBooking(update);
  }

  function markCancelled(id) {
    if (id == null) return null;
    const key = String(id);
    const booking = bookings.get(key) || { booking_id: id };
    booking.cancelled = true;
    booking.status = "cancelled";
    bookings.set(key, booking);
    return mergeEventBooking({ booking_id: id, cancelled: true, status: "cancelled" });
  }

  function ingestReport(data) {
    const report = listFrom(data, "bookings");
    for (const booking of report) {
      const id = bookingId(booking);
      const eventUpdate = id == null ? null : eventBookingOverrides.get(String(id));
      mergeBooking(eventUpdate ? { ...booking, ...eventUpdate } : booking);
    }
    return report;
  }

  return {
    bookings,
    eventBookingOverrides,
    get,
    mergeBooking,
    mergeEventBooking,
    applyEventPayload,
    markCancelled,
    ingestReport,
    hasAllocationDetails: (idOrBooking) => {
      const booking = typeof idOrBooking === "object" && idOrBooking != null
        ? idOrBooking
        : get(idOrBooking);
      return hasAllocationDetails(booking);
    },
    values: () => [...bookings.values()],
    size: () => bookings.size
  };
}
