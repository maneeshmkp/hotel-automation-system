import { createApiClient } from "./api/client.js";
import { createBookingCache } from "./bookings/cache.js";
import {
  bookingId,
  extractBookingUpdate,
  hasAllocationDetails,
  prepareBookingForAllocation
} from "./bookings/normalize.js";
import { loadConfig } from "./config.js";
import { classifyMessage, replyText, roomMentionedIn } from "./messages/classify.js";
import { parseNoticeRequirements } from "./notices/parse.js";
import {
  chooseRoom,
  isCleanerInside,
  isRoomClean,
  isRoomFree,
  occupantMatchesBooking,
  requiredRoomCapacity,
  requiresStepFree,
  roomFitsBooking,
  roomFloor,
  roomNumber,
  roomType
} from "./rooms/selection.js";
import { eventPayload, listFrom } from "./utils/lists.js";
import { log } from "./utils/log.js";
import { backoffDelay, parseHotelMinute, sleep } from "./utils/time.js";

export function createHotelAutomation(options = {}) {
  const config = { ...loadConfig(options.env || process.env), ...options.config };
  const api = createApiClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    minRequestIntervalMs: config.minRequestIntervalMs,
    defaultGetRetries: config.defaultGetRetries,
    default503GetRetries: config.default503GetRetries,
    defaultRequestTimeoutMs: config.defaultRequestTimeoutMs,
    fetchImpl: options.fetchImpl
  });

  const bookingCache = createBookingCache();
  const pendingArrivals = new Map();
  const assignedArrivals = new Set();
  const pendingRelocations = new Map();
  const processedMessages = new Set();
  const pendingMessages = new Map();
  const activeCleaning = new Set();
  const dirtyRoomOrder = [];
  const repairQueue = [];
  const queuedRepairs = new Set();
  const activeRepairs = new Set();
  const requestedRepairs = new Set();
  const uncertainRepairs = new Map();
  const uncertainRepairRetries = new Map();
  const repairRetryAfter = new Map();
  const reservations = new Map();
  const protectedRooms = new Map();
  const priorityCleanRooms = new Set();
  const processedEventIds = new Set();
  const attemptedMessages = new Set();
  const uncertainReplyRetries = new Map();
  const cleaningRetryAfter = new Map();
  const cleaningRetryCount = new Map();
  const uncertainCleaning = new Set();
  const assignmentRetryAfter = new Map();
  const assignmentRetryCount = new Map();
  const uncertainAssignments = new Map();
  const rejectedAssignmentRooms = new Map();
  const messageRetryCount = new Map();
  const repairRetryCount = new Map();

  let rooms = [];
  let roomsFetchedAt = 0;
  let roomsFetchedHotelMinute = null;
  let eventCursor = options.initialEventCursor ?? 0;
  let currentHotelMinute = null;
  let lastUnknownArrivalRefresh = 0;
  let lastStatusCheck = 0;
  let lastEmptyBookingsLog = 0;
  let eventPollRetryAfter = 0;
  let eventPollRetryCount = 0;
  let eventPollInFlight = false;
  let running = true;
  let failedBookingPages = new Set();
  let bookingsReportIncomplete = false;
  let expectedBookingPages = 1;

  function roomsSnapshotIsFresh() {
    if (!rooms.length || roomsFetchedAt <= 0) return false;
    const maxAgeMs = config.roomSnapshotMaxAgeMs ?? 12_000;
    if (Date.now() - roomsFetchedAt > maxAgeMs) return false;
    const maxHotelMinutes = config.roomSnapshotMaxHotelMinutes ?? 10;
    if (
      currentHotelMinute != null &&
      roomsFetchedHotelMinute != null &&
      currentHotelMinute - roomsFetchedHotelMinute > maxHotelMinutes
    ) {
      return false;
    }
    return true;
  }

  async function tryRefresh(label, refresh) {
    try {
      await refresh();
      return true;
    } catch (error) {
      log(`${label} refresh failed; the automation will continue and retry.`, error.message);
      return false;
    }
  }

  function logIncompleteBookingEvent(type, payload, booking) {
    const pending = [...pendingArrivals.keys()].filter((id) =>
      !hasAllocationDetails(bookingCache.get(String(id)))
    );
    const reportShapeDue = pending.length > 0 && Date.now() - lastEmptyBookingsLog >= 30_000;
    if (hasAllocationDetails(booking) && !reportShapeDue) return;

    const payloadKeys = payload && typeof payload === "object" ? Object.keys(payload) : [];
    const bookingKeys = booking && typeof booking === "object" ? Object.keys(booking) : [];
    if (pending.length > 0) lastEmptyBookingsLog = Date.now();
    log(
      `Booking event ${type} data is incomplete or pending arrivals lack report details; payload keys: [${payloadKeys.join(", ")}], extracted booking keys: [${bookingKeys.join(", ")}], unresolved arrival IDs: [${pending.join(", ")}].`
    );
  }

  function pendingArrivalsNeedDetails() {
    return [...pendingArrivals.keys()].some((id) =>
      !hasAllocationDetails(bookingCache.get(String(id)))
    );
  }

  async function refreshBookings({ critical = false } = {}) {
    const mustCompletePages = critical
      || pendingArrivalsNeedDetails()
      || bookingsReportIncomplete
      || failedBookingPages.size > 0;

    const data = await api.apiRequest("/bookings", mustCompletePages
      ? { maxRetries: 4, max503Retries: 4 }
      : {});
    const report = bookingCache.ingestReport(data);

    // Only fetch extra pages when the API clearly says more exist.
    // A middle-page 503 must mark the report incomplete and must not stop
    // later pages — otherwise missing bookings look nonexistent.
    const pages = Number(data?.pages || data?.page_count || 1);
    const hasMore = data?.has_more === true || data?.more === true;
    const reportedPages = hasMore || (Number.isFinite(pages) && pages > 1)
      ? Math.min(Math.max(1, pages), 4)
      : 1;
    expectedBookingPages = Math.max(expectedBookingPages, reportedPages);

    const pagesToFetch = new Set();
    for (let page = 2; page <= reportedPages; page += 1) pagesToFetch.add(page);
    for (const page of failedBookingPages) {
      if (page >= 2 && page <= Math.max(expectedBookingPages, reportedPages)) {
        pagesToFetch.add(page);
      }
    }

    const orderedPages = [...pagesToFetch].sort((a, b) => {
      const aFailed = failedBookingPages.has(a) ? 0 : 1;
      const bFailed = failedBookingPages.has(b) ? 0 : 1;
      return aFailed - bFailed || a - b;
    });

    const stillFailed = new Set();
    for (const page of orderedPages) {
      try {
        const pageData = await api.apiRequest(`/bookings?page=${page}`, {
          maxRetries: mustCompletePages ? 2 : 1,
          max503Retries: mustCompletePages ? 2 : 1
        });
        bookingCache.ingestReport(pageData);
      } catch (error) {
        stillFailed.add(page);
        log(
          `Bookings page ${page} refresh failed; ${mustCompletePages ? "continuing with remaining pages" : "stopping further pages this cycle"}.`,
          error.message
        );
        if (!mustCompletePages) break;
      }
    }

    failedBookingPages = stillFailed;
    bookingsReportIncomplete = stillFailed.size > 0;
    if (bookingsReportIncomplete) {
      log(
        `Bookings report marked incomplete; failed pages: [${[...stillFailed].sort((a, b) => a - b).join(", ")}]. Missing bookings are not treated as nonexistent.`
      );
    }

    const unresolved = [...pendingArrivals.keys()].filter((id) =>
      !hasAllocationDetails(bookingCache.get(String(id)))
    );
    if (unresolved.length > 0 && Date.now() - lastEmptyBookingsLog >= 15_000) {
      lastEmptyBookingsLog = Date.now();
      log(
        `Pending arrivals still lack allocation details after bookings refresh: [${unresolved.join(", ")}]; page1 count=${report.length}; reportIncomplete=${bookingsReportIncomplete}.`
      );
    }
  }

  async function refreshRooms() {
    const data = await api.apiRequest("/rooms");
    rooms = listFrom(data, "rooms");
    roomsFetchedAt = Date.now();
    const responseMinute = parseHotelMinute(data?.hotel_time);
    roomsFetchedHotelMinute = responseMinute ?? currentHotelMinute;

    for (const room of rooms) {
      const number = String(room.room);
      if (isCleanerInside(room.cleaner_inside)) {
        activeCleaning.add(number);
        uncertainCleaning.delete(number);
      }
      if (isRoomClean(room) && !isCleanerInside(room.cleaner_inside)) {
        activeCleaning.delete(number);
        uncertainCleaning.delete(number);
        cleaningRetryAfter.delete(number);
        cleaningRetryCount.delete(number);
        priorityCleanRooms.delete(number);
        const dirtyIndex = dirtyRoomOrder.indexOf(number);
        if (dirtyIndex >= 0) dirtyRoomOrder.splice(dirtyIndex, 1);
      } else if (
        uncertainCleaning.has(number) &&
        (cleaningRetryAfter.get(number) || 0) <= Date.now() &&
        !isCleanerInside(room.cleaner_inside)
      ) {
        activeCleaning.delete(number);
        uncertainCleaning.delete(number);
      } else if (!isRoomClean(room) && !dirtyRoomOrder.includes(number)) {
        dirtyRoomOrder.push(number);
      }
    }
  }

  function clearAssignmentState(key) {
    const uncertainRoom = uncertainAssignments.get(key);
    if (uncertainRoom != null && reservations.get(String(uncertainRoom)) === key) {
      reservations.delete(String(uncertainRoom));
    }
    uncertainAssignments.delete(key);
    assignmentRetryAfter.delete(key);
    assignmentRetryCount.delete(key);
    rejectedAssignmentRooms.delete(key);
  }

  function excludedRoomsFor(key) {
    return rejectedAssignmentRooms.get(key) || new Set();
  }

  function rememberRejectedRoom(key, room) {
    if (room == null) return;
    const rejected = rejectedAssignmentRooms.get(key) || new Set();
    rejected.add(String(room));
    rejectedAssignmentRooms.set(key, rejected);
  }

  function pickRoomForBooking(booking, key) {
    return chooseRoom(booking, rooms, {
      protectedRooms,
      reservations,
      excludeRooms: excludedRoomsFor(key)
    });
  }

  async function assignArrival(id) {
    const key = String(id);
    if (assignedArrivals.has(key)) {
      pendingArrivals.delete(key);
      return;
    }

    const arrival = pendingArrivals.get(key);
    const arrivalMinute = arrival?.arrivalMinute ?? parseHotelMinute(arrival?.arrivedAt);
    const booking = prepareBookingForAllocation(bookingCache.get(key)) || bookingCache.get(key);
    const occupiedByGuest = booking
      ? rooms.find((room) => occupantMatchesBooking(room, booking))
      : null;

    if (
      !occupiedByGuest &&
      arrivalMinute != null &&
      currentHotelMinute != null &&
      currentHotelMinute - arrivalMinute >= config.arrivalWaitMinutes
    ) {
      pendingArrivals.delete(key);
      clearAssignmentState(key);
      log(`Booking ${id} has passed the 30-minute wait limit without a suitable room; no late assignment will be made.`);
      return;
    }

    if (!hasAllocationDetails(booking)) {
      if (!arrival?.loggedMissingBooking) {
        log(`Booking details for arrival ${id} are missing or incomplete; keeping it pending.`);
        if (arrival) arrival.loggedMissingBooking = true;
      }
      return;
    }

    if (booking.cancelled || String(booking.status || "").toLowerCase() === "cancelled") {
      pendingArrivals.delete(key);
      clearAssignmentState(key);
      return;
    }

    const currentStatus = String(booking.status || "").toLowerCase();
    if (["checked_out", "checked-out", "departed", "no_show", "no-show", "left"].includes(currentStatus)) {
      pendingArrivals.delete(key);
      clearAssignmentState(key);
      return;
    }

    const alreadyAssigned = occupiedByGuest && roomFitsBooking(occupiedByGuest, booking)
      ? occupiedByGuest
      : null;
    if (alreadyAssigned) {
      booking.room = alreadyAssigned.room;
      bookingCache.mergeBooking(booking);
      reservations.set(String(alreadyAssigned.room), key);
      assignedArrivals.add(key);
      pendingArrivals.delete(key);
      clearAssignmentState(key);
      log(`Booking ${id} is already staying in suitable room ${alreadyAssigned.room}; no move needed.`);
      return;
    }

    const uncertainRoomNumber = uncertainAssignments.get(key);
    let room;
    if (uncertainRoomNumber != null) {
      if ((assignmentRetryAfter.get(key) || 0) > Date.now()) return;
      const intendedRoom = rooms.find((item) => String(item.room) === String(uncertainRoomNumber));
      if (!intendedRoom) return;
      if (
        isRoomFree(intendedRoom) &&
        isRoomClean(intendedRoom) &&
        roomFitsBooking(intendedRoom, booking) &&
        !protectedRooms.has(String(intendedRoom.room))
      ) {
        room = intendedRoom;
      } else {
        if (reservations.get(String(uncertainRoomNumber)) === key) {
          reservations.delete(String(uncertainRoomNumber));
        }
        uncertainAssignments.delete(key);
        assignmentRetryAfter.delete(key);
        room = pickRoomForBooking(booking, key);
      }
    } else {
      room = pickRoomForBooking(booking, key);
    }

    if (!room) {
      const arrivalState = pendingArrivals.get(key);
      if (!arrivalState?.loggedNoRoom) {
        const needed = prepareBookingForAllocation(booking) || booking;
        log(
          `No clean, suitable room is available yet for booking ${id}; will keep checking.`,
          {
            room_type: needed?.room_type,
            step_free: requiresStepFree(needed),
            children: needed?.children,
            comment: needed?.comment || "",
            needed_capacity: requiredRoomCapacity(needed),
            free_clean_rooms: rooms
              .filter((item) => isRoomFree(item) && isRoomClean(item) && !protectedRooms.has(String(item.room)))
              .map((item) => `${item.room}:${roomType(item)}:f${roomFloor(item)}`)
          }
        );
        if (arrivalState) arrivalState.loggedNoRoom = true;
      }
      return;
    }
    if ((assignmentRetryAfter.get(key) || 0) > Date.now()) return;

    const previousRoomNumber = occupiedByGuest?.room;
    reservations.set(String(room.room), key);
    try {
      await api.apiRequest("/assign", {
        method: "POST",
        body: JSON.stringify({ booking_id: id, room: room.room })
      });
      if (previousRoomNumber != null && String(previousRoomNumber) !== String(room.room)) {
        reservations.delete(String(previousRoomNumber));
      }
      booking.room = room.room;
      bookingCache.mergeBooking(booking);
      reservations.set(String(room.room), key);
      assignedArrivals.add(key);
      clearAssignmentState(key);
      pendingArrivals.delete(key);
      log(`Assigned room ${room.room} to booking ${id}.`);
    } catch (error) {
      // Room-choice rejection: release reservation and try another room later.
      // Do not abandon the arrival on a single bad room pick.
      if (error.status >= 400 && error.status < 500 && error.status !== 409 && error.status !== 429) {
        if (reservations.get(String(room.room)) === key) reservations.delete(String(room.room));
        uncertainAssignments.delete(key);
        rememberRejectedRoom(key, room.room);
        log(`Room ${room.room} was rejected for booking ${id}; refreshing rooms before another attempt.`, error.message);
        await tryRefresh("Room state after rejected assignment", refreshRooms);
        const nextRoom = pickRoomForBooking(booking, key);
        const attempt = assignmentRetryCount.get(key) || 0;
        assignmentRetryCount.set(key, attempt + 1);
        if (nextRoom && String(nextRoom.room) !== String(room.room)) {
          assignmentRetryAfter.set(key, 0);
          reservations.set(String(nextRoom.room), key);
          try {
            await api.apiRequest("/assign", {
              method: "POST",
              body: JSON.stringify({ booking_id: id, room: nextRoom.room })
            });
            if (previousRoomNumber != null && String(previousRoomNumber) !== String(nextRoom.room)) {
              reservations.delete(String(previousRoomNumber));
            }
            booking.room = nextRoom.room;
            bookingCache.mergeBooking(booking);
            reservations.set(String(nextRoom.room), key);
            assignedArrivals.add(key);
            clearAssignmentState(key);
            pendingArrivals.delete(key);
            log(`Assigned room ${nextRoom.room} to booking ${id} after reconciling a rejected room.`);
            return;
          } catch (retryError) {
            if (reservations.get(String(nextRoom.room)) === key) reservations.delete(String(nextRoom.room));
            if (retryError.status >= 400 && retryError.status < 500 && retryError.status !== 409 && retryError.status !== 429) {
              rememberRejectedRoom(key, nextRoom.room);
            }
            const delay = backoffDelay(attempt + 1, retryError.retryAfterMs || 0, 50, 1_000);
            assignmentRetryAfter.set(key, Date.now() + delay);
            log(`Follow-up room ${nextRoom.room} was also not confirmed for booking ${id}; will retry shortly.`, retryError.message);
            return;
          }
        }
        const delay = backoffDelay(attempt, error.retryAfterMs || 0, 50, 1_000);
        assignmentRetryAfter.set(key, Date.now() + delay);
        return;
      }

      const attempt = assignmentRetryCount.get(key) || 0;
      const retryBase = error.status === 409 ? 2_000 : error.status === 429 ? 500 : 5_000;
      const delay = backoffDelay(attempt, error.retryAfterMs || 0, retryBase);
      assignmentRetryCount.set(key, attempt + 1);
      assignmentRetryAfter.set(key, Date.now() + delay);
      if (error.status === 429 || error.status === 409) {
        if (reservations.get(String(room.room)) === key) reservations.delete(String(room.room));
        uncertainAssignments.delete(key);
      } else {
        uncertainAssignments.set(key, room.room);
      }

      try {
        await refreshRooms();
        const currentRoom = rooms.find((item) =>
          occupantMatchesBooking(item, booking) && roomFitsBooking(item, booking)
        );
        if (currentRoom) {
          booking.room = currentRoom.room;
          bookingCache.mergeBooking(booking);
          reservations.set(String(currentRoom.room), key);
          assignedArrivals.add(key);
          pendingArrivals.delete(key);
          clearAssignmentState(key);
          log(`Assignment for booking ${id} was confirmed from room state after an API error.`);
          return;
        }
      } catch (refreshError) {
        log(`Could not verify the room assignment for booking ${id}.`, refreshError.message);
      }
      log(`Room assignment for booking ${id} was not confirmed; next attempt is delayed ${delay}ms.`, error.message);
    }
  }

  function queueRepair(room, reason) {
    if (room == null) return;
    const key = String(room);
    if (requestedRepairs.has(key) || queuedRepairs.has(key) || activeRepairs.has(key)) return;
    queuedRepairs.add(key);
    repairQueue.push({ room, reason });
    log(`Repair queued for room ${room}: ${reason}`);
  }

  async function startNextRepair() {
    if (activeRepairs.size >= config.maxRepairPeople || repairQueue.length === 0) return;
    const job = repairQueue[0];
    if ((repairRetryAfter.get(String(job.room)) || 0) > Date.now()) return;
    try {
      await api.apiRequest("/repair", {
        method: "POST",
        body: JSON.stringify({ room: job.room })
      });
      repairQueue.shift();
      queuedRepairs.delete(String(job.room));
      activeRepairs.add(String(job.room));
      requestedRepairs.add(String(job.room));
      repairRetryAfter.delete(String(job.room));
      repairRetryCount.delete(String(job.room));
      uncertainRepairs.delete(String(job.room));
      uncertainRepairRetries.delete(String(job.room));
      log(`Repair dispatched to room ${job.room}.`);
    } catch (error) {
      if (error.status === 429 || error.status === 409) {
        const key = String(job.room);
        const attempt = repairRetryCount.get(key) || 0;
        const delay = backoffDelay(attempt, error.retryAfterMs || 0, error.status === 409 ? 2_000 : 500);
        repairRetryCount.set(key, attempt + 1);
        repairRetryAfter.set(key, Date.now() + delay);
        log(`Repair request for room ${job.room} was deferred by the API; it remains queued.`);
        return;
      }

      if (error.status == null || error.status >= 500) {
        repairQueue.shift();
        queuedRepairs.delete(String(job.room));
        activeRepairs.add(String(job.room));
        requestedRepairs.add(String(job.room));
        uncertainRepairs.set(String(job.room), {
          job,
          startedAt: currentHotelMinute,
          retryCount: uncertainRepairRetries.get(String(job.room)) || 0
        });
        log(`Repair request for room ${job.room} has an uncertain outcome; holding the repair-person slot while waiting for completion or the 45-minute job window.`);
        return;
      }

      repairQueue.shift();
      queuedRepairs.delete(String(job.room));
      uncertainRepairRetries.delete(String(job.room));
      log(`Repair request for room ${job.room} was rejected and will not be retried.`, error.message);
    }
  }

  function retryExpiredUncertainRepairs(eventsCaughtUp) {
    if (!eventsCaughtUp || currentHotelMinute == null) return;
    for (const [key, state] of uncertainRepairs) {
      if (state.startedAt == null || currentHotelMinute - state.startedAt < config.repairDurationMinutes) continue;

      uncertainRepairs.delete(key);
      activeRepairs.delete(key);
      requestedRepairs.delete(key);
      if (state.retryCount < 1) {
        uncertainRepairRetries.set(key, state.retryCount + 1);
        queuedRepairs.add(key);
        repairQueue.unshift(state.job);
        log(`No repair completion event arrived within the 45-minute job window for room ${state.job.room}; one retry is queued.`);
      } else {
        log(`Repair outcome for room ${state.job.room} remains unconfirmed after its single retry; it will not be submitted again.`);
      }
    }
  }

  async function startCleaning() {
    const cleaningRooms = new Set(activeCleaning);
    const dirtyFirst = [...rooms].sort((a, b) => {
      const aPriority = priorityCleanRooms.has(String(a.room)) ? 0 : 1;
      const bPriority = priorityCleanRooms.has(String(b.room)) ? 0 : 1;
      if (aPriority !== bPriority) return aPriority - bPriority;
      const aIndex = dirtyRoomOrder.indexOf(String(a.room));
      const bIndex = dirtyRoomOrder.indexOf(String(b.room));
      return (aIndex < 0 ? Number.MAX_SAFE_INTEGER : aIndex) -
        (bIndex < 0 ? Number.MAX_SAFE_INTEGER : bIndex);
    });
    for (const room of dirtyFirst) {
      if (isCleanerInside(room.cleaner_inside)) cleaningRooms.add(String(room.room));
    }
    let cleanersInUse = cleaningRooms.size;

    for (const room of dirtyFirst) {
      if (cleanersInUse >= config.maxCleaners) break;
      const number = String(room.room);
      if (isRoomClean(room) || !isRoomFree(room) || cleaningRooms.has(number)) continue;
      if ((cleaningRetryAfter.get(number) || 0) > Date.now()) continue;

      try {
        await api.apiRequest("/clean", {
          method: "POST",
          body: JSON.stringify({ room: room.room })
        });
        activeCleaning.add(number);
        cleaningRetryAfter.delete(number);
        cleaningRetryCount.delete(number);
        cleaningRooms.add(number);
        cleanersInUse += 1;
        log(`Cleaning started for room ${room.room}.`);
      } catch (error) {
        if (error.status === 429 || error.status === 409) {
          const attempt = cleaningRetryCount.get(number) || 0;
          const delay = backoffDelay(attempt, error.retryAfterMs || 0, error.status === 409 ? 2_000 : 500);
          cleaningRetryCount.set(number, attempt + 1);
          cleaningRetryAfter.set(number, Date.now() + delay);
          try {
            await refreshRooms();
            const current = rooms.find((item) => String(item.room) === number);
            if (current && isCleanerInside(current.cleaner_inside)) {
              activeCleaning.add(number);
              if (!cleaningRooms.has(number)) {
                cleaningRooms.add(number);
                cleanersInUse += 1;
              }
            }
          } catch (refreshError) {
            log(`Could not confirm cleaning status for room ${room.room}.`, refreshError.message);
          }
          continue;
        }

        if (error.status == null || error.status >= 500) {
          const attempt = cleaningRetryCount.get(number) || 0;
          const delay = backoffDelay(attempt, error.retryAfterMs || 0, 5_000);
          cleaningRetryCount.set(number, attempt + 1);
          cleaningRetryAfter.set(number, Date.now() + delay);
          activeCleaning.add(number);
          uncertainCleaning.add(number);
          if (!cleaningRooms.has(number)) {
            cleaningRooms.add(number);
            cleanersInUse += 1;
          }
          try {
            await refreshRooms();
            const current = rooms.find((item) => String(item.room) === number);
            if (current && isCleanerInside(current.cleaner_inside)) {
              activeCleaning.add(number);
              log(`Cleaning room ${room.room} was confirmed after an uncertain API response.`);
            } else if (current && isRoomClean(current)) {
              activeCleaning.delete(number);
              uncertainCleaning.delete(number);
              cleaningRetryAfter.delete(number);
              cleaningRetryCount.delete(number);
            } else {
              log(`Cleaning room ${room.room} has an uncertain outcome; will verify before retrying.`);
            }
          } catch (refreshError) {
            log(`Could not confirm cleaning status for room ${room.room}; retry is delayed.`, refreshError.message);
          }
        } else {
          cleaningRetryAfter.set(number, Date.now() + 60_000);
          log(`Cleaning room ${room.room} was rejected; retry is delayed.`, error.message);
        }
      }
    }
  }

  function roomForBooking(id) {
    const booking = bookingCache.get(String(id));
    const occupiedRoom = rooms.find((room) =>
      booking ? occupantMatchesBooking(room, booking) : String(room.occupied_by) === String(id)
    );
    if (occupiedRoom) return occupiedRoom.room;
    if (booking?.room != null) return booking.room;
    return undefined;
  }

  function messageIsUrgent(classification) {
    return Boolean(classification?.safety || classification?.refund);
  }

  function safetyReplyMinutesRemaining(pending) {
    if (!pending || pending.receivedHotelMinute == null || currentHotelMinute == null) return null;
    return (config.safetyMessageReplyMinutes ?? 30) - (currentHotelMinute - pending.receivedHotelMinute);
  }

  function scheduleMessageRetry(key, payload, {
    classification,
    attempt,
    retryAfterMs = 0,
    uncertain = false
  }) {
    const urgent = messageIsUrgent(classification);
    const existing = pendingMessages.get(key);
    const receivedHotelMinute = existing?.receivedHotelMinute ?? currentHotelMinute;
    let delay;

    if (urgent) {
      const remaining = safetyReplyMinutesRemaining({ receivedHotelMinute });
      const maxMs = config.messageUrgentRetryMaxDelayMs ?? 3_000;
      // Keep safety/refund retries inside the 30-minute hotel deadline.
      if (remaining != null && remaining <= 5) {
        delay = 0;
      } else {
        delay = Math.min(
          backoffDelay(attempt, retryAfterMs || 0, 150, maxMs),
          maxMs
        );
      }
    } else if (uncertain) {
      delay = Math.min(
        backoffDelay(attempt, retryAfterMs || 0, 800, 4_000),
        4_000
      );
    } else {
      const maxMs = config.messageRetryMaxDelayMs ?? 10_000;
      delay = Math.min(
        backoffDelay(attempt, retryAfterMs || 0, 500, Math.max(maxMs, 1)),
        maxMs
      );
    }

    pendingMessages.set(key, {
      payload,
      retryAfter: Date.now() + delay,
      urgent,
      receivedHotelMinute,
      needsReconcile: uncertain
    });
    return delay;
  }

  async function handleMessage(payload, occurredAt = null) {
    const messageId = payload.message_id ?? payload.messageId;
    const id = bookingId(payload);
    const text = payload.text || payload.message || "";
    if (messageId == null || processedMessages.has(String(messageId))) return;
    const key = String(messageId);
    if (attemptedMessages.has(key)) return;
    const pending = pendingMessages.get(key);
    const earlyClassification = classifyMessage(text);
    const receivedHotelMinute = pending?.receivedHotelMinute
      ?? parseHotelMinute(occurredAt)
      ?? parseHotelMinute(payload.occurred_at || payload.hotel_time)
      ?? currentHotelMinute;
    if (pending && pending.retryAfter > Date.now()) {
      // Near the safety deadline, do not let backoff push the reply past 30 hotel minutes.
      const remaining = messageIsUrgent(earlyClassification)
        ? safetyReplyMinutesRemaining({ ...pending, receivedHotelMinute })
        : null;
      if (remaining == null || remaining > 5) return;
    }

    const classification = earlyClassification;
    const urgent = messageIsUrgent(classification);
    pendingMessages.set(key, {
      payload,
      retryAfter: 0,
      urgent,
      receivedHotelMinute,
      needsReconcile: Boolean(pending?.needsReconcile)
    });

    const refreshTasks = [];
    if (id != null && !bookingCache.get(String(id))) {
      refreshTasks.push(tryRefresh(`Booking data for message ${messageId}`, refreshBookings));
    }
    if ((id != null && !bookingCache.get(String(id))) || classification.broken) {
      refreshTasks.push(tryRefresh(`Room data for message ${messageId}`, refreshRooms));
    }
    await Promise.all(refreshTasks);
    const repairRoom = classification.broken
      ? roomMentionedIn(text) ?? roomForBooking(id)
      : null;
    if (repairRoom != null) queueRepair(repairRoom, `guest message ${messageId}`);

    // Reconcile uncertain outcomes first: a prior POST may already have been
    // accepted. already-replied responses mark success without a duplicate body.
    const reconciling = Boolean(pendingMessages.get(key)?.needsReconcile);
    attemptedMessages.add(key);
    try {
      await api.apiRequest("/reply", {
        method: "POST",
        body: JSON.stringify({
          message_id: messageId,
          text: replyText(classification, repairRoom != null),
          topics: classification.topics,
          escalate: classification.escalate
        })
      });
      processedMessages.add(key);
      pendingMessages.delete(key);
      messageRetryCount.delete(key);
      uncertainReplyRetries.delete(key);
      log(reconciling
        ? `Reconciled reply for message ${messageId}; prior uncertain POST is confirmed.`
        : `Replied to guest message ${messageId}.`);
    } catch (error) {
      log(`Could not reply to message ${messageId}.`, error.message);
      if ((error.status === 400 || error.status === 409) && error.alreadyReplied) {
        processedMessages.add(key);
        pendingMessages.delete(key);
        messageRetryCount.delete(key);
        uncertainReplyRetries.delete(key);
        log(`Reply to message ${messageId} was already accepted; treating the duplicate-reply response as reconciliation.`);
        return;
      }
      if (error.status === 429) {
        attemptedMessages.delete(key);
        const attempt = messageRetryCount.get(key) || 0;
        const maxAttempts = urgent
          ? (config.messageUrgentRetryMaxAttempts ?? 6)
          : (config.messageRetryMaxAttempts ?? 10);
        if (attempt >= maxAttempts) {
          pendingMessages.delete(key);
          messageRetryCount.delete(key);
          log(`Reply retries for message ${messageId} stopped after ${attempt} rate-limit delays to avoid indefinite postponement.`);
          return;
        }
        messageRetryCount.set(key, attempt + 1);
        scheduleMessageRetry(key, payload, {
          classification,
          attempt,
          retryAfterMs: error.retryAfterMs || 0
        });
        return;
      }
      if ([500, 502, 503, 504].includes(error.status) || error.status == null) {
        // M101 was abandoned after one 503 pair; reconcile via already-replied
        // before further posts, and keep safety delays inside the 30-minute window.
        const retries = uncertainReplyRetries.get(key) || 0;
        const maxUncertain = urgent
          ? Math.max(config.uncertainReplyMaxRetries ?? 3, config.messageUrgentRetryMaxAttempts ?? 6)
          : (config.uncertainReplyMaxRetries ?? 3);
        if (retries < maxUncertain) {
          uncertainReplyRetries.set(key, retries + 1);
          attemptedMessages.delete(key);
          const delay = scheduleMessageRetry(key, payload, {
            classification,
            attempt: retries,
            retryAfterMs: error.retryAfterMs || 0,
            uncertain: true
          });
          log(
            `Reply outcome for message ${messageId} is uncertain; reconciliation retry ${retries + 1}/${maxUncertain} scheduled in ${delay}ms. The API permits only one reply per message.`
          );
        } else {
          pendingMessages.delete(key);
          log(`Reply outcome for message ${messageId} remains uncertain after ${maxUncertain} reconciliation retries; it will not be posted again.`);
        }
        return;
      }
      pendingMessages.delete(key);
      log(`Reply for message ${messageId} was not retried because the API response was not a safe transient outcome.`);
    }
  }

  function findBookingForRoom(room) {
    return bookingCache.values().find((booking) => occupantMatchesBooking(room, booking));
  }

  function protectRoom(room, expiresAt) {
    const key = String(room);
    if (!protectedRooms.has(key)) {
      protectedRooms.set(key, expiresAt);
      return;
    }
    const existingExpiry = protectedRooms.get(key);
    protectedRooms.set(
      key,
      existingExpiry == null || expiresAt == null
        ? null
        : Math.max(existingExpiry, expiresAt)
    );
  }

  async function handleNotice(text, occurredAt) {
    const parsed = parseNoticeRequirements(text, { currentHotelMinute, occurredAt });
    log(`Notice received: ${parsed.notice}`);

    if (parsed.requiresVacantRooms) {
      const outstanding = parsed.numbers.some((number) => {
        const room = rooms.find((item) => roomNumber(item) === number);
        return !room || !isRoomFree(room) || !isRoomClean(room);
      });
      const noticeStillNeedsAction =
        parsed.expiresAt == null ||
        parsed.now == null ||
        parsed.expiresAt > parsed.now ||
        outstanding;

      if (noticeStillNeedsAction) {
        const effectiveExpiry = parsed.expiresAt != null && parsed.now != null && parsed.expiresAt <= parsed.now
          ? parsed.now + Math.max(parsed.duration ?? 60, 60)
          : parsed.expiresAt;
        for (const number of parsed.numbers) {
          const key = String(number);
          protectRoom(key, effectiveExpiry);
          priorityCleanRooms.add(key);
          const room = rooms.find((item) => roomNumber(item) === number);
          if (room && !isRoomFree(room)) {
            let booking = findBookingForRoom(room);
            if (!booking) {
              await tryRefresh(`Booking data for notice room ${number}`, refreshBookings);
              booking = findBookingForRoom(room);
            }
            if (booking) {
              pendingRelocations.set(String(booking.booking_id), {
                bookingId: booking.booking_id,
                targetRoom: key,
                retryAt: 0
              });
            } else {
              log(`Could not identify the booking occupying inspection room ${number}.`);
            }
          }
        }
        log(`Notice rooms protected: ${parsed.numbers.join(", ")}; keep them empty as required until ${effectiveExpiry ?? "further notice"}.`);
      } else {
        log("Ignoring an inspection notice whose deadline and required hold period have already passed.");
      }
    }

    for (const number of parsed.numbers) {
      if (parsed.needsRepair) queueRepair(number, "hotel notice");
      if (parsed.needsCleaning) {
        const room = rooms.find((item) => roomNumber(item) === number);
        if (room && !isRoomClean(room)) priorityCleanRooms.add(String(number));
      }
    }
  }

  async function processProtectedRooms() {
    for (const [roomNumberKey, expiresAt] of protectedRooms) {
      if (expiresAt != null && currentHotelMinute != null && currentHotelMinute >= expiresAt) {
        protectedRooms.delete(roomNumberKey);
        priorityCleanRooms.delete(roomNumberKey);
        log(`Inspection hold ended for room ${roomNumberKey}.`);
        continue;
      }

      const room = rooms.find((item) => String(item.room) === roomNumberKey);
      if (!room || isRoomFree(room)) continue;
      let booking = findBookingForRoom(room);
      if (!booking) {
        await tryRefresh(`Booking data for inspection room ${roomNumberKey}`, refreshBookings);
        booking = findBookingForRoom(room);
      }
      if (booking && !pendingRelocations.has(String(booking.booking_id))) {
        pendingRelocations.set(String(booking.booking_id), {
          bookingId: booking.booking_id,
          targetRoom: roomNumberKey,
          retryAt: 0
        });
      }
    }

    for (const [key, relocation] of pendingRelocations) {
      if (!protectedRooms.has(relocation.targetRoom) || relocation.retryAt > Date.now()) continue;
      const booking = prepareBookingForAllocation(bookingCache.get(String(relocation.bookingId)))
        || bookingCache.get(String(relocation.bookingId));
      const alreadyMoved = booking && rooms.find((room) =>
        String(room.room) !== relocation.targetRoom &&
        occupantMatchesBooking(room, booking) &&
        roomFitsBooking(room, booking)
      );
      if (alreadyMoved) {
        booking.room = alreadyMoved.room;
        bookingCache.mergeBooking(booking);
        reservations.set(String(alreadyMoved.room), String(booking.booking_id));
        pendingRelocations.delete(key);
        log(`Booking ${booking.booking_id} is already in suitable room ${alreadyMoved.room}; no additional move needed.`);
        continue;
      }

      const currentRoom = rooms.find((room) =>
        String(room.room) === relocation.targetRoom && booking && occupantMatchesBooking(room, booking)
      );
      if (!booking || !currentRoom) {
        pendingRelocations.delete(key);
        continue;
      }

      const replacement = chooseRoom(booking, rooms, { protectedRooms, reservations });
      if (!replacement) {
        const delay = backoffDelay(relocation.retryCount || 0, 0, 1_000);
        relocation.retryCount = (relocation.retryCount || 0) + 1;
        relocation.retryAt = Date.now() + delay;
        log(`Waiting for a clean, suitable room before moving booking ${booking.booking_id} out of room ${relocation.targetRoom}.`);
        continue;
      }

      try {
        await api.apiRequest("/assign", {
          method: "POST",
          body: JSON.stringify({ booking_id: booking.booking_id, room: replacement.room })
        });
        reservations.delete(relocation.targetRoom);
        reservations.set(String(replacement.room), String(booking.booking_id));
        booking.room = replacement.room;
        bookingCache.mergeBooking(booking);
        pendingRelocations.delete(key);
        log(`Moved booking ${booking.booking_id} from inspection room ${relocation.targetRoom} to room ${replacement.room}.`);
      } catch (error) {
        if (error.status >= 400 && error.status < 500 && error.status !== 409 && error.status !== 429) {
          pendingRelocations.delete(key);
          log(`Notice reassignment for booking ${booking.booking_id} was rejected.`, error.message);
          continue;
        }
        const retryBase = error.status === 409 ? 2_000 : error.status === 429 ? 500 : 5_000;
        const delay = backoffDelay(relocation.retryCount || 0, error.retryAfterMs || 0, retryBase);
        relocation.retryCount = (relocation.retryCount || 0) + 1;
        relocation.retryAt = Date.now() + delay;
        log(`Could not move booking ${booking.booking_id} out of inspection room ${relocation.targetRoom}; will retry.`, error.message);
      }
    }
  }

  function isFinished(status) {
    const value = String(status?.status || status?.state || "").toLowerCase();
    return status?.finished === true || status?.complete === true || status?.day_finished === true ||
      ["finished", "complete", "completed", "done"].includes(value);
  }

  async function refreshStatus() {
    const status = await api.apiRequest("/status");
    lastStatusCheck = Date.now();
    const hotelMinute = parseHotelMinute(status.hotel_time);
    if (hotelMinute != null) currentHotelMinute = hotelMinute;
    if (isFinished(status)) {
      log("The hotel day is finished.");
      running = false;
    }
    return status;
  }

  async function processEvent(event) {
    const type = String(event?.type || "").toLowerCase();
    const payload = eventPayload(event);

    if (type === "booking.created" || type === "booking.changed") {
      const update = extractBookingUpdate(payload);
      if (update) bookingCache.mergeEventBooking(update);
      const id = bookingId(update) ?? bookingId(payload);
      logIncompleteBookingEvent(type, payload, id == null ? null : bookingCache.get(String(id)));
    } else if (type === "booking.cancelled") {
      const id = bookingId(payload) ?? bookingId(extractBookingUpdate(payload));
      if (id != null) {
        bookingCache.markCancelled(id);
        pendingArrivals.delete(String(id));
        clearAssignmentState(String(id));
      }
    } else if (type === "guest.arrived") {
      const update = extractBookingUpdate(payload);
      const id = bookingId(payload) ?? bookingId(update);
      if (id != null) {
        if (update) bookingCache.mergeEventBooking(update);
        pendingArrivals.set(String(id), {
          id,
          arrivedAt: event.occurred_at,
          arrivalMinute: parseHotelMinute(event.occurred_at) ?? currentHotelMinute
        });
        if (!hasAllocationDetails(bookingCache.get(String(id)))) {
          logIncompleteBookingEvent(type, payload, bookingCache.get(String(id)));
        }
      }
    } else if (type === "guest.checked_out") {
      const update = extractBookingUpdate(payload);
      if (update) bookingCache.mergeEventBooking(update);
      const room = payload.room ?? update?.room;
      const number = String(room);
      reservations.delete(number);
      if (!dirtyRoomOrder.includes(number)) dirtyRoomOrder.push(number);
      const id = bookingId(payload) ?? bookingId(update);
      const booking = id != null
        ? bookingCache.get(String(id))
        : bookingCache.values().find((item) => String(item.room) === number);
      if (booking) {
        booking.status = "checked_out";
        bookingCache.mergeEventBooking({
          booking_id: booking.booking_id,
          status: "checked_out",
          room: booking.room ?? room
        });
      }
    } else if (type === "message.received") {
      await handleMessage(payload, event.occurred_at);
    } else if (type === "cleaning.finished") {
      activeCleaning.delete(String(payload.room));
      uncertainCleaning.delete(String(payload.room));
      cleaningRetryAfter.delete(String(payload.room));
      cleaningRetryCount.delete(String(payload.room));
      const room = rooms.find((item) => String(item.room) === String(payload.room));
      if (room) room.clean = true;
      priorityCleanRooms.delete(String(payload.room));
      const dirtyIndex = dirtyRoomOrder.indexOf(String(payload.room));
      if (dirtyIndex >= 0) dirtyRoomOrder.splice(dirtyIndex, 1);
      log(`Cleaning finished for room ${payload.room}.`);
    } else if (type === "repair.finished") {
      activeRepairs.delete(String(payload.room));
      requestedRepairs.delete(String(payload.room));
      uncertainRepairs.delete(String(payload.room));
      uncertainRepairRetries.delete(String(payload.room));
      repairRetryAfter.delete(String(payload.room));
      repairRetryCount.delete(String(payload.room));
      const finishedRoom = String(payload.room);
      for (let index = repairQueue.length - 1; index >= 0; index -= 1) {
        if (String(repairQueue[index].room) === finishedRoom) repairQueue.splice(index, 1);
      }
      queuedRepairs.delete(finishedRoom);
      log(`Repair finished for room ${payload.room}.`);
    } else if (type === "notice") {
      await handleNotice(payload.text || payload.notice || "", event.occurred_at);
    }
  }

  function resolveNextCursor(data, events) {
    if (data?.next != null && data.next !== "") return data.next;
    if (data?.next_after != null && data.next_after !== "") return data.next_after;
    if (data?.cursor != null && data.cursor !== "") return data.cursor;
    const last = events[events.length - 1];
    return last?.event_id ?? last?.id ?? eventCursor;
  }

  async function pollEventsOnce() {
    if (Date.now() < eventPollRetryAfter) return false;

    for (let page = 0; page < 5; page += 1) {
      let data;
      try {
        data = await api.apiRequest(`/events?after=${encodeURIComponent(eventCursor)}`, {
          maxRetries: 1,
          max503Retries: 2,
          requestTimeoutMs: 5_000
        });
      } catch (error) {
        if (error.status === 410) {
          let status = null;
          try {
            status = await refreshStatus();
          } catch (statusError) {
            log("Hotel status after event-cursor expiration refresh failed; the automation will continue and retry.", statusError.message);
          }
          if (!running || (status && isFinished(status))) return false;

          await tryRefresh("Booking data after event-cursor expiration", refreshBookings);
          await tryRefresh("Room data after event-cursor expiration", refreshRooms);
          // Only rebase to 0 when the day is still running and the cursor is stale.
          if (String(eventCursor) !== "0") {
            log(`Event cursor ${eventCursor} expired; rebasing to the documented initial cursor and replaying events safely.`);
            eventCursor = 0;
            eventPollRetryAfter = 0;
            eventPollRetryCount = 0;
          } else {
            const delay = backoffDelay(eventPollRetryCount, 0, 1_000, 3_000);
            eventPollRetryCount += 1;
            eventPollRetryAfter = Date.now() + delay;
            log(`Event API returned 410; refreshed hotel state and will retry event polling in ${delay}ms.`);
          }
          return false;
        }

        const transient = api.isTransientStatus(error.status);
        if (!transient) throw error;

        const baseMs = error.status === 503 ? 1_500 : 1_000;
        const maxMs = error.status === 503 ? 8_000 : 4_000;
        const delay = backoffDelay(eventPollRetryCount, error.retryAfterMs || 0, baseMs, maxMs);
        eventPollRetryCount += 1;
        eventPollRetryAfter = Date.now() + delay;
        log(`Event polling failed without advancing the cursor; other hotel work will continue and events will be retried in ${delay}ms.`, error.message);
        return false;
      }

      eventPollRetryAfter = 0;
      eventPollRetryCount = 0;
      const events = listFrom(data, "events");
      if (events.length === 0) {
        if (data?.next != null) eventCursor = data.next;
        return true;
      }

      for (const event of events) {
        const id = event.event_id ?? event.id;
        if (id != null) {
          const key = String(id);
          if (!processedEventIds.has(key)) {
            try {
              await processEvent(event);
            } catch (error) {
              log(`Event ${key} could not be processed; retaining the cursor for a safe retry.`, error.message);
              return false;
            }
            processedEventIds.add(key);
          }
          continue;
        }
        try {
          await processEvent(event);
        } catch (error) {
          log("An event without an ID could not be processed; the event batch will be retried.", error.message);
          return false;
        }
      }

      // Advance only after the full page was processed successfully.
      eventCursor = resolveNextCursor(data, events);
      if (events.length < 50) return true;
    }
    return false;
  }

  async function pollEvents() {
    if (eventPollInFlight) return false;
    eventPollInFlight = true;
    try {
      return await pollEventsOnce();
    } finally {
      eventPollInFlight = false;
    }
  }

  async function runCycle() {
    const eventsCaughtUp = await pollEvents();
    if (!running) return;
    retryExpiredUncertainRepairs(eventsCaughtUp);

    const missingArrivalDetails = pendingArrivalsNeedDetails();
    let bookingRefresh = null;
    if (
      (missingArrivalDetails || bookingsReportIncomplete) &&
      Date.now() - lastUnknownArrivalRefresh >= config.arrivalBookingRefreshIntervalMs
    ) {
      lastUnknownArrivalRefresh = Date.now();
      bookingRefresh = tryRefresh(
        missingArrivalDetails ? "Pending arrival booking data" : "Incomplete bookings report",
        () => refreshBookings({ critical: true })
      );
    }

    const roomStateReady = await tryRefresh("Current room state", refreshRooms);
    const canUseRoomSnapshot = roomStateReady || roomsSnapshotIsFresh();
    // Use the last snapshot only while it is still fresh — never assign from stale occupancy.
    if (canUseRoomSnapshot) {
      if (roomStateReady) {
        try {
          await processProtectedRooms();
        } catch (error) {
          log("Inspection-room processing failed; it will be retried.", error.message);
        }
      } else {
        log("Using the last fresh room snapshot after a temporary /rooms failure.");
      }
      for (const { id } of pendingArrivals.values()) {
        try {
          await assignArrival(id);
        } catch (error) {
          log(`Arrival processing for booking ${id} failed; it remains pending.`, error.message);
        }
      }
      if (roomStateReady) await startCleaning();
    } else if (!roomStateReady) {
      log("Room snapshot is missing or stale after /rooms failure; assignment waits for a fresh refresh.");
    }

    if (bookingRefresh && await bookingRefresh) {
      const detailsNowAvailable = [...pendingArrivals.values()].some(({ id }) =>
        hasAllocationDetails(bookingCache.get(String(id)))
      );
      if (detailsNowAvailable && await tryRefresh("Room state after booking refresh", refreshRooms)) {
        for (const { id } of pendingArrivals.values()) {
          try {
            await assignArrival(id);
          } catch (error) {
            log(`Arrival processing for booking ${id} failed; it remains pending.`, error.message);
          }
        }
      }
    }

    // Safety / refund messages first so the 30-minute safety deadline is less likely to slip under API load.
    const pending = [...pendingMessages.values()].sort((a, b) => {
      const aClass = classifyMessage(a.payload?.text || a.payload?.message || "");
      const bClass = classifyMessage(b.payload?.text || b.payload?.message || "");
      const aScore = (a.urgent || aClass.safety ? 0 : 2) + (aClass.refund ? 1 : 2);
      const bScore = (b.urgent || bClass.safety ? 0 : 2) + (bClass.refund ? 1 : 2);
      return aScore - bScore;
    });
    for (const { payload } of pending) await handleMessage(payload);
    await startNextRepair();

    if (Date.now() - lastStatusCheck >= 5_000) {
      await tryRefresh("Hotel status", refreshStatus);
    }
  }

  async function start() {
    if (!config.apiKey) {
      throw new Error("Missing HOTEL_API_KEY. Add it to your .env file before starting.");
    }

    log(`Starting hotel automation for ${config.baseUrl}`);
    let initialized = false;
    let cycleRetryAttempt = 0;
    while (running) {
      const startedAt = Date.now();
      let failureDelay = 0;
      try {
        if (!initialized) {
          await tryRefresh("Initial booking data", refreshBookings);
          await tryRefresh("Initial room state", refreshRooms);
          await tryRefresh("Initial hotel status", refreshStatus);
          initialized = true;
        }
        if (running) await runCycle();
        cycleRetryAttempt = 0;
      } catch (error) {
        if (error.status === 401 || error.status === 403) {
          log(`Hotel API rejected the configured credentials (HTTP ${error.status}); check them locally. No credential value is logged.`);
        } else if (error.status === 410) {
          log("Hotel API reports the day is over (HTTP 410). Stopping automation.");
          running = false;
        } else {
          log("Hotel API work failed; the program will retry.", error.message);
        }
        failureDelay = backoffDelay(cycleRetryAttempt);
        cycleRetryAttempt += 1;
      }
      const remaining = config.pollIntervalMs - (Date.now() - startedAt);
      if (running) await sleep(Math.max(remaining, failureDelay));
    }
  }

  function stop() {
    running = false;
  }

  return {
    start,
    stop,
    runCycle,
    pollEvents,
    processEvent,
    assignArrival,
    handleMessage,
    handleNotice,
    refreshBookings,
    refreshRooms,
    refreshStatus,
    startCleaning,
    startNextRepair,
    getState: () => ({
      eventCursor,
      currentHotelMinute,
      running,
      rooms: [...rooms],
      bookings: bookingCache.values(),
      pendingArrivals: [...pendingArrivals.keys()],
      assignedArrivals: [...assignedArrivals],
      protectedRooms: [...protectedRooms.entries()],
      activeCleaning: [...activeCleaning],
      activeRepairs: [...activeRepairs],
      processedMessages: [...processedMessages],
      pendingMessages: [...pendingMessages.keys()],
      processedEventIds: [...processedEventIds],
      reservations: [...reservations.entries()],
      dirtyRoomOrder: [...dirtyRoomOrder],
      repairQueue: [...repairQueue],
      roomsSnapshotFresh: roomsSnapshotIsFresh(),
      bookingsReportIncomplete,
      failedBookingPages: [...failedBookingPages].sort((a, b) => a - b),
      expectedBookingPages
    }),
    bookingCache,
    api,
    config
  };
}
