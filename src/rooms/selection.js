import {
  normalizeBooking,
  prepareBookingForAllocation,
  roomCapacity,
  bookingId
} from "../bookings/normalize.js";

export function roomNumber(room) {
  return Number(room?.room);
}

export function roomFloor(room) {
  if (Number.isFinite(Number(room?.floor))) return Number(room.floor);
  const number = roomNumber(room);
  return Number.isFinite(number) ? Math.floor(number / 100) : 0;
}

export function roomType(room) {
  const type = String(room?.type || "").toLowerCase();
  if (["single", "double", "family"].includes(type)) return type;
  const lastDigit = roomNumber(room) % 10;
  if (lastDigit === 1 || lastDigit === 2) return "single";
  if (lastDigit === 3 || lastDigit === 4) return "double";
  if (lastDigit === 5) return "family";
  return "";
}

export function requiredRoomCapacity(booking) {
  const prepared = prepareBookingForAllocation(booking) || normalizeBooking(booking) || {};
  const bookedCapacity = roomCapacity[String(prepared.room_type || "").toLowerCase()] || 0;
  const comment = String(prepared.comment ?? "").toLowerCase();
  const children = Number(prepared.children || 0);
  let commentCapacity = 0;

  if (
    /\b(family room|family of (?:three|3|four|4)|(?:three|3|four|4)\s+(?:people|guests|adults|occupants)|two children|multiple children|need a family)\b/.test(comment) ||
    children >= 2
  ) {
    commentCapacity = roomCapacity.family;
  } else if (
    /\b(?:bigger|larger|double|queen|king)(?:[- ]sized?)?\s+(?:bed|room)\b/.test(comment) ||
    /\bneed a double\b/.test(comment) ||
    /\b(?:two|2)\s+(?:people|guests|adults|occupants)\b/.test(comment) ||
    /\b(?:extra|additional|another)\s+(?:person|guest|adult|occupant|bed)\b/.test(comment) ||
    /\b(?:crib|cot|extra bed)\b/.test(comment) ||
    /\b(?:three|3)\s+(?:people|guests|adults|occupants)\b/.test(comment) ||
    /\bpartner got\b/.test(comment) ||
    (/\b(sister|brother|friend|partner|spouse|daughter|son|mother|father|guest)\b/.test(comment) &&
      /\b(join(?:ing)?|coming|staying|arriving|with me)\b/.test(comment)) ||
    children === 1
  ) {
    commentCapacity = roomCapacity.double;
  }

  return Math.max(bookedCapacity, commentCapacity);
}

export function requiresStepFree(booking) {
  const prepared = normalizeBooking(booking) || {};
  const commentHints = /\b(step[- ]?free|wheelchair|wheelchair[- ]accessible|(?:mobility|disabled) access(?:ible)?|accessible room|crutches|no stairs|ground[- ]floor)\b/i.test(
    String(prepared.comment ?? "")
  );
  if (prepared.step_free === true) return true;
  if (prepared.step_free === false) return commentHints;
  return String(prepared.step_free).toLowerCase() === "true" || commentHints;
}

export function roomFitsBooking(room, booking) {
  const prepared = prepareBookingForAllocation(booking) || booking;
  if (!prepared) return false;
  if (requiresStepFree(prepared) && roomFloor(room) !== 1) return false;
  const needed = requiredRoomCapacity(prepared);
  const available = roomCapacity[roomType(room)];
  return needed > 0 && available != null && available >= needed;
}

export function isCleanerInside(value) {
  if (value === true) return true;
  if (value == null || value === false) return false;
  return !["", "false", "no", "0"].includes(String(value).toLowerCase());
}

export function isRoomFree(room) {
  return (room?.occupied_by == null || room?.occupied_by === "") && !isCleanerInside(room?.cleaner_inside);
}

export function isRoomClean(room) {
  return room?.clean === true || String(room?.clean).toLowerCase() === "true";
}

export function occupantMatchesBooking(room, booking) {
  const occupant = String(room?.occupied_by ?? "").trim().toLowerCase();
  return occupant !== "" && (
    occupant === String(bookingId(booking)).trim().toLowerCase() ||
    (booking?.guest != null && occupant === String(booking.guest).trim().toLowerCase())
  );
}

export function commentPreferences(booking) {
  const comment = String(booking?.comment ?? "").toLowerCase();
  const requestedRoom = comment.match(/\b(?:room|rm\.?)\s*#?\s*(\d{3})\b/i);
  const floorMatch = comment.match(/\b(?:floor|storey)\s*(1|2|3|4)\b/i);
  const namedFloor = comment.match(/\b(first|second|third|fourth|ground|top)\s+floor\b/i);
  const namedFloorNumber = { ground: 1, first: 1, second: 2, third: 3, fourth: 4, top: 4 };
  const highFloor = /\b(floor 3 or higher|higher floor|top floor|street noise|away from (?:the )?street)\b/i.test(comment);
  const lowFloor = /\b(scared of heights|nothing above the second|low(?:er)? floor|lowest lev)\b/i.test(comment);
  return {
    requestedRoom: requestedRoom ? Number(requestedRoom[1]) : null,
    preferredFloor: floorMatch
      ? Number(floorMatch[1])
      : namedFloor
        ? namedFloorNumber[namedFloor[1]]
        : null,
    preferHighFloor: highFloor,
    preferLowFloor: lowFloor
  };
}

export function suitableRoom(room, booking, { protectedRooms, reservations, excludeRooms } = {}) {
  if (excludeRooms?.has(String(room.room))) return false;
  if (!isRoomFree(room) || !isRoomClean(room)) return false;
  if (protectedRooms?.has(String(room.room))) return false;
  const reservedFor = reservations?.get(String(room.room));
  if (reservedFor && reservedFor !== String(bookingId(booking))) return false;
  return roomFitsBooking(room, booking);
}

export function chooseRoom(booking, rooms, {
  protectedRooms,
  reservations,
  excludeRooms
} = {}) {
  const prepared = prepareBookingForAllocation(booking);
  if (!prepared) return null;

  const preferences = commentPreferences(prepared);
  let candidates = rooms.filter((room) =>
    suitableRoom(room, prepared, { protectedRooms, reservations, excludeRooms })
  );
  if (!candidates.length) return null;

  const stepFreeGuest = requiresStepFree(prepared);
  // Keep scarce floor-1 rooms for step-free guests whenever another floor works.
  if (!stepFreeGuest) {
    const offFloor1 = candidates.filter((room) => roomFloor(room) !== 1);
    if (offFloor1.length) candidates = offFloor1;
  }

  candidates.sort((a, b) => {
    const aNum = roomNumber(a);
    const bNum = roomNumber(b);
    const previousRoom = Number(prepared.room);
    const aType = roomCapacity[roomType(a)];
    const bType = roomCapacity[roomType(b)];
    const required = requiredRoomCapacity(prepared);
    const aScore = [
      preferences.requestedRoom === aNum ? 0 : 1,
      preferences.preferredFloor === roomFloor(a) ? 0 : 1,
      preferences.preferHighFloor ? (roomFloor(a) >= 3 ? 0 : 1) : 0,
      preferences.preferLowFloor ? (roomFloor(a) <= 2 ? 0 : 1) : 0,
      previousRoom === aNum ? 0 : 1,
      !stepFreeGuest && roomFloor(a) === 1 ? 10 : 0,
      aType - required,
      aNum
    ];
    const bScore = [
      preferences.requestedRoom === bNum ? 0 : 1,
      preferences.preferredFloor === roomFloor(b) ? 0 : 1,
      preferences.preferHighFloor ? (roomFloor(b) >= 3 ? 0 : 1) : 0,
      preferences.preferLowFloor ? (roomFloor(b) <= 2 ? 0 : 1) : 0,
      previousRoom === bNum ? 0 : 1,
      !stepFreeGuest && roomFloor(b) === 1 ? 10 : 0,
      bType - required,
      bNum
    ];
    for (let i = 0; i < aScore.length; i += 1) {
      if (aScore[i] !== bScore[i]) return aScore[i] - bScore[i];
    }
    return 0;
  });
  return candidates[0];
}
