export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseHotelMinute(value) {
  const match = String(value || "").match(/(?:^|T|\s)(\d{1,2}):(\d{2})\b/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

export function backoffDelay(attempt, retryAfterMs = 0, baseMs = 500, maxMs = 30_000) {
  const exponential = Math.min(baseMs * (2 ** attempt), maxMs);
  const jittered = exponential * (0.75 + Math.random() * 0.5);
  return Math.max(Math.round(jittered), retryAfterMs);
}
