/**
 * In-memory hotel API used by automated tests.
 * Mimics the Azzurro assessment endpoints closely enough to exercise automation logic.
 */

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function roomTypeFromNumber(room) {
  const last = Number(room) % 10;
  if (last === 1 || last === 2) return "single";
  if (last === 3 || last === 4) return "double";
  return "family";
}

export function buildDefaultRooms() {
  const rooms = [];
  for (const floor of [1, 2, 3, 4]) {
    for (const ending of [1, 2, 3, 4, 5]) {
      const room = floor * 100 + ending;
      rooms.push({
        room,
        floor,
        type: roomTypeFromNumber(room),
        occupied_by: null,
        clean: true,
        cleaner_inside: false
      });
    }
  }
  return rooms;
}

export function createMockHotelApi(options = {}) {
  const state = {
    hotelTime: options.hotelTime || "08:00",
    finished: options.finished || false,
    rooms: options.rooms ? clone(options.rooms) : buildDefaultRooms(),
    bookings: new Map(),
    events: [],
    nextEventSeq: 1,
    replies: new Map(),
    assignments: [],
    cleaningJobs: [],
    repairJobs: [],
    activeCleaners: new Set(),
    activeRepair: null,
    requestLog: [],
    failPlan: options.failPlan || {},
    rejectRooms: options.rejectRooms || new Set(),
    bookingsRefreshHour: null,
    bookingsSnapshot: [],
    bookingsPageSize: options.bookingsPageSize || null
  };

  function hotelMinute() {
    const [h, m] = state.hotelTime.split(":").map(Number);
    return h * 60 + m;
  }

  function setHotelTime(value) {
    state.hotelTime = value;
  }

  function advanceHotelMinutes(minutes) {
    const next = hotelMinute() + minutes;
    const h = Math.floor(next / 60);
    const m = next % 60;
    state.hotelTime = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  function pushEvent(type, data) {
    const event = {
      event_id: `E${state.nextEventSeq}`,
      type,
      occurred_at: state.hotelTime,
      data: clone(data)
    };
    state.nextEventSeq += 1;
    state.events.push(event);
    return event;
  }

  function upsertBooking(booking) {
    const id = String(booking.booking_id);
    const current = state.bookings.get(id) || {};
    const merged = { ...current, ...booking, booking_id: id };
    state.bookings.set(id, merged);
    return merged;
  }

  function refreshBookingsSnapshot() {
    state.bookingsSnapshot = [...state.bookings.values()].map(clone);
    state.bookingsRefreshHour = Math.floor(hotelMinute() / 60);
  }

  function maybeRefreshBookingsByHour() {
    const hour = Math.floor(hotelMinute() / 60);
    if (state.bookingsRefreshHour !== hour) refreshBookingsSnapshot();
  }

  function findRoom(number) {
    return state.rooms.find((room) => String(room.room) === String(number));
  }

  function parseBody(init) {
    if (!init?.body) return {};
    return typeof init.body === "string" ? JSON.parse(init.body) : init.body;
  }

  function shouldFail(method, path, endpoint = path) {
    const barePath = path.split("?")[0];
    const keyFull = `${method} ${endpoint}`;
    const keyBare = `${method} ${barePath}`;
    const plan =
      state.failPlan[keyFull] ||
      state.failPlan[endpoint] ||
      state.failPlan[keyBare] ||
      state.failPlan[barePath] ||
      state.failPlan[method];
    if (!plan || !plan.length) return null;
    // Uncertain POST outcomes are applied inside the handler first, then 5xx.
    if (
      method === "POST" &&
      (barePath === "/assign" || barePath === "/reply") &&
      plan[0]?.applyBeforeFail
    ) {
      return null;
    }
    return plan.shift();
  }

  function jsonResponse(status, body, headers = {}) {
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get(name) {
          const value = headers[name] ?? headers[String(name).toLowerCase()];
          return value == null ? null : String(value);
        }
      },
      async text() {
        return JSON.stringify(body);
      },
      async json() {
        return body;
      }
    };
  }

  async function handleRequest(url, init = {}) {
    const method = String(init.method || "GET").toUpperCase();
    const parsed = new URL(url, "http://mock.local");
    const path = parsed.pathname.replace(/^\/api\/hotel\/v1/, "") || parsed.pathname;
    const endpoint = `${path}${parsed.search}`;
    state.requestLog.push({ method, path, endpoint, body: init.body });

    const failure = shouldFail(method, path, endpoint);
    if (failure) {
      const status = failure.status || 503;
      const headers = {};
      if (failure.retryAfter != null) headers["Retry-After"] = failure.retryAfter;
      return jsonResponse(status, failure.body || { error: `mock ${status}` }, headers);
    }

    if (method === "GET" && path === "/status") {
      return jsonResponse(200, {
        finished: state.finished,
        ends_at: "22:00",
        hotel_time: state.hotelTime
      });
    }

    if (method === "GET" && path === "/rooms") {
      return jsonResponse(200, { rooms: clone(state.rooms), hotel_time: state.hotelTime });
    }

    if (method === "GET" && path === "/bookings") {
      maybeRefreshBookingsByHour();
      const page = Math.max(1, Number(parsed.searchParams.get("page") || 1) || 1);
      const pageSize = state.bookingsPageSize;
      if (pageSize && pageSize > 0) {
        const pages = Math.max(1, Math.ceil(state.bookingsSnapshot.length / pageSize));
        const start = (page - 1) * pageSize;
        const slice = state.bookingsSnapshot.slice(start, start + pageSize);
        return jsonResponse(200, {
          bookings: clone(slice),
          hotel_time: state.hotelTime,
          pages
        });
      }
      return jsonResponse(200, {
        bookings: clone(state.bookingsSnapshot),
        hotel_time: state.hotelTime,
        pages: 1
      });
    }

    if (method === "GET" && path === "/events") {
      if (state.finished) {
        return jsonResponse(410, { error: "The hotel day is over." });
      }
      const after = parsed.searchParams.get("after") ?? "0";
      let startIndex = 0;
      if (after !== "0") {
        const idx = state.events.findIndex((event) => String(event.event_id) === String(after));
        startIndex = idx >= 0 ? idx + 1 : 0;
      }
      const page = state.events.slice(startIndex, startIndex + 50);
      const next = page.length
        ? page[page.length - 1].event_id
        : after === "0" && state.events.length === 0
          ? 0
          : after;
      return jsonResponse(200, {
        events: clone(page),
        next,
        hotel_time: state.hotelTime
      });
    }

    if (method === "POST" && path === "/assign") {
      const body = parseBody(init);
      const booking = state.bookings.get(String(body.booking_id));
      const room = findRoom(body.room);
      if (!booking || !room) {
        return jsonResponse(400, { error: "invalid assignment" });
      }
      if (state.rejectRooms?.has(String(body.room))) {
        return jsonResponse(400, { error: `room ${body.room} rejected` });
      }
      if (room.occupied_by && room.occupied_by !== body.booking_id) {
        return jsonResponse(409, { error: "room occupied" });
      }

      const applyAssignment = () => {
        for (const item of state.rooms) {
          if (item.occupied_by === body.booking_id) item.occupied_by = null;
        }
        room.occupied_by = body.booking_id;
        booking.room = room.room;
        booking.status = "in_house";
        state.assignments.push({ booking_id: body.booking_id, room: room.room, at: state.hotelTime });
      };

      // Support uncertain POST outcomes: apply server-side, then return 5xx.
      const pendingFailure = state.failPlan["POST /assign"]?.[0];
      if (pendingFailure?.applyBeforeFail) {
        state.failPlan["POST /assign"].shift();
        applyAssignment();
        const headers = {};
        if (pendingFailure.retryAfter != null) headers["Retry-After"] = pendingFailure.retryAfter;
        return jsonResponse(pendingFailure.status || 503, pendingFailure.body || { error: "uncertain" }, headers);
      }

      applyAssignment();
      return jsonResponse(200, { ok: true, hotel_time: state.hotelTime });
    }

    if (method === "POST" && path === "/clean") {
      const body = parseBody(init);
      const room = findRoom(body.room);
      if (!room) return jsonResponse(400, { error: "unknown room" });
      if (room.occupied_by) return jsonResponse(400, { error: "occupied" });
      if (state.activeCleaners.size >= 2) return jsonResponse(409, { error: "no cleaners" });
      room.cleaner_inside = true;
      state.activeCleaners.add(String(room.room));
      state.cleaningJobs.push({ room: room.room, at: state.hotelTime });
      return jsonResponse(200, { ok: true, hotel_time: state.hotelTime });
    }

    if (method === "POST" && path === "/repair") {
      const body = parseBody(init);
      const room = findRoom(body.room);
      if (!room) return jsonResponse(400, { error: "unknown room" });
      if (state.activeRepair) return jsonResponse(409, { error: "busy" });
      state.activeRepair = String(room.room);
      state.repairJobs.push({ room: room.room, at: state.hotelTime });
      return jsonResponse(200, { ok: true, hotel_time: state.hotelTime });
    }

    if (method === "POST" && path === "/reply") {
      const body = parseBody(init);
      const messageId = String(body.message_id);
      if (state.replies.has(messageId)) {
        return jsonResponse(400, { error: "already has a reply" });
      }

      const pendingFailure = state.failPlan["POST /reply"]?.[0];
      if (pendingFailure?.applyBeforeFail) {
        state.failPlan["POST /reply"].shift();
        state.replies.set(messageId, clone(body));
        const headers = {};
        if (pendingFailure.retryAfter != null) headers["Retry-After"] = pendingFailure.retryAfter;
        return jsonResponse(
          pendingFailure.status || 503,
          pendingFailure.body || { error: "uncertain" },
          headers
        );
      }

      state.replies.set(messageId, clone(body));
      return jsonResponse(200, { ok: true, hotel_time: state.hotelTime });
    }

    return jsonResponse(404, { error: `unknown endpoint ${method} ${path}` });
  }

  // Mutable wrapper so tests can intercept requests after the hotel runtime is created.
  const api = {
    fetchImpl: async (url, init) => handleRequest(url, init)
  };

  return {
    state,
    get fetchImpl() {
      return api.fetchImpl;
    },
    set fetchImpl(fn) {
      api.fetchImpl = fn;
    },
    handleRequest,
    setHotelTime,
    advanceHotelMinutes,
    refreshBookingsSnapshot,
    upsertBooking,
    pushEvent,
    findRoom,
    completeCleaning(roomNumber) {
      const room = findRoom(roomNumber);
      if (!room) return;
      room.cleaner_inside = false;
      room.clean = true;
      state.activeCleaners.delete(String(roomNumber));
      pushEvent("cleaning.finished", { room: Number(roomNumber) });
    },
    completeRepair(roomNumber) {
      state.activeRepair = null;
      pushEvent("repair.finished", { room: Number(roomNumber) });
    },
    checkout(bookingId, roomNumber) {
      const room = findRoom(roomNumber);
      if (room) {
        room.occupied_by = null;
        room.clean = false;
      }
      const booking = state.bookings.get(String(bookingId));
      if (booking) booking.status = "checked_out";
      pushEvent("guest.checked_out", { booking_id: bookingId, room: Number(roomNumber) });
    },
    createBooking(booking, { emitEvent = true, refreshReport = false } = {}) {
      const saved = upsertBooking(booking);
      if (emitEvent) pushEvent("booking.created", clone(saved));
      if (refreshReport) refreshBookingsSnapshot();
      return saved;
    },
    arrive(bookingId, extra = {}) {
      return pushEvent("guest.arrived", { booking_id: bookingId, ...extra });
    }
  };
}
