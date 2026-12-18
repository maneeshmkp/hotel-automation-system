export const roomCapacity = { single: 1, double: 2, family: 3 };

export function bookingId(value) {
  return value?.booking_id ?? value?.bookingId ?? value?.id;
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

export function normalizeRoomType(value) {
  const type = String(value || "").toLowerCase().trim();
  if (roomCapacity[type] != null) return type;
  return "";
}

export function normalizeBooleanFlag(value) {
  if (typeof value === "boolean") return value;
  if (value == null || value === "") return undefined;
  const text = String(value).toLowerCase();
  if (["true", "1", "yes"].includes(text)) return true;
  if (["false", "0", "no"].includes(text)) return false;
  return undefined;
}

/**
 * Normalize booking fields from events or the bookings report.
 * Accepts common aliases so incomplete event payloads still become usable.
 */
function assignIfDefined(target, key, value) {
  if (value !== undefined) target[key] = value;
}

export function normalizeBooking(incoming = {}) {
  if (incoming == null || typeof incoming !== "object") return null;

  const id = bookingId(incoming);
  const roomType = normalizeRoomType(
    firstDefined(incoming.room_type, incoming.roomType, incoming.type)
  );
  const stepFree = normalizeBooleanFlag(
    firstDefined(incoming.step_free, incoming.stepFree, incoming.stepfree)
  );
  const childrenRaw = firstDefined(incoming.children, incoming.child_count, incoming.childCount);
  const children = childrenRaw == null || childrenRaw === ""
    ? undefined
    : Number(childrenRaw);

  // Only copy defined values so sparse event payloads (e.g. guest.arrived with
  // only booking_id) cannot wipe richer booking.created / report details.
  const normalized = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined) normalized[key] = value;
  }

  assignIfDefined(normalized, "booking_id", id ?? incoming.booking_id);
  assignIfDefined(normalized, "guest", firstDefined(incoming.guest, incoming.guest_name, incoming.guestName));
  // Only accept a real room type — never store aliases like status "expected" as room_type.
  if (roomType) normalized.room_type = roomType;
  else delete normalized.room_type;
  assignIfDefined(
    normalized,
    "comment",
    firstDefined(incoming.comment, incoming.comments, incoming.guest_comment, incoming.note)
  );
  assignIfDefined(normalized, "status", firstDefined(incoming.status, incoming.state));
  assignIfDefined(normalized, "room", firstDefined(incoming.room, incoming.room_number, incoming.roomNumber));
  assignIfDefined(normalized, "nights", firstDefined(incoming.nights, incoming.night_count));
  assignIfDefined(normalized, "arrival_time", firstDefined(incoming.arrival_time, incoming.arrivalTime));
  assignIfDefined(normalized, "checkout_due", firstDefined(incoming.checkout_due, incoming.checkoutDue));

  if (stepFree !== undefined) normalized.step_free = stepFree;
  if (children !== undefined && Number.isFinite(children)) normalized.children = children;

  return normalized;
}

/**
 * Allocation needs a known booked room type. Missing step_free / children are
 * filled with safe defaults only when room_type is known; comments can still
 * upgrade accessibility or capacity before assignment.
 */
export function hasAllocationDetails(booking) {
  if (!booking) return false;
  const normalized = normalizeBooking(booking);
  return roomCapacity[normalizeRoomType(normalized?.room_type)] != null;
}

export function prepareBookingForAllocation(booking) {
  const normalized = normalizeBooking(booking);
  if (!normalized || !hasAllocationDetails(normalized)) return null;

  const prepared = { ...normalized };
  if (prepared.step_free === undefined) prepared.step_free = false;
  if (prepared.children == null || !Number.isFinite(Number(prepared.children))) {
    prepared.children = 0;
  } else {
    prepared.children = Number(prepared.children);
  }
  prepared.room_type = normalizeRoomType(prepared.room_type);
  return prepared;
}

export function extractBookingUpdate(payload) {
  const objects = [];
  const visited = new WeakSet();
  const pending = [{ value: payload, depth: 0 }];

  for (let index = 0; index < pending.length; index += 1) {
    const { value, depth } = pending[index];
    if (value == null || typeof value !== "object" || depth > 6 || visited.has(value)) continue;
    visited.add(value);
    if (!Array.isArray(value)) objects.push(value);
    for (const child of Object.values(value)) {
      if (child != null && typeof child === "object") {
        pending.push({ value: child, depth: depth + 1 });
      }
    }
  }

  const id = objects.map(bookingId).find((candidate) => candidate != null);
  if (id == null) return null;

  const bookingFields = [
    "booking_id", "bookingId", "id", "guest", "guest_name", "guestName",
    "room_type", "roomType", "type", "children", "child_count", "childCount",
    "step_free", "stepFree", "stepfree", "nights", "status", "state", "room",
    "room_number", "roomNumber", "comment", "comments", "guest_comment", "note",
    "arrival_time", "arrivalTime", "checkout_due", "checkoutDue", "cancelled"
  ];
  const update = {};
  for (const object of objects) {
    for (const field of bookingFields) {
      if (Object.prototype.hasOwnProperty.call(object, field)) update[field] = object[field];
    }
  }
  update.booking_id = id;
  return normalizeBooking(update);
}
