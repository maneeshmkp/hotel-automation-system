export function loadConfig(env = process.env) {
  return {
    baseUrl: String(env.HOTEL_API_URL || "https://ai-interview.azzurrohotels.com/api/hotel/v1").replace(/\/+$/, ""),
    apiKey: env.HOTEL_API_KEY,
    pollIntervalMs: 1_000,
    minRequestIntervalMs: 250,
    defaultGetRetries: 4,
    default503GetRetries: 5,
    defaultRequestTimeoutMs: 6_000,
    arrivalBookingRefreshIntervalMs: 1_000,
    uncertainReplyMaxRetries: 3,
    roomSnapshotMaxAgeMs: 12_000,
    roomSnapshotMaxHotelMinutes: 10,
    messageUrgentRetryMaxAttempts: 6,
    messageUrgentRetryMaxDelayMs: 3_000,
    messageRetryMaxAttempts: 10,
    messageRetryMaxDelayMs: 10_000,
    maxCleaners: 2,
    cleaningDurationMinutes: 30,
    cleaningDeadlineHours: 4,
    maxRepairPeople: 1,
    repairDurationMinutes: 45,
    arrivalWaitMinutes: 30,
    normalMessageReplyMinutes: 120,
    safetyMessageReplyMinutes: 30,
    repairDispatchMinutes: 120
  };
}
