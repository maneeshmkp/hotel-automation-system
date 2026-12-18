import { parseHotelMinute } from "../utils/time.js";

export function noticeDuration(notice) {
  const minuteMatch = notice.match(/\bfor\s+(\d+)\s+minutes?\b/i);
  if (minuteMatch) return Number(minuteMatch[1]);
  const hourMatch = notice.match(/\bfor\s+(a|an|one|two|three|four|\d+)\s+hours?\b/i);
  if (!hourMatch) return null;
  const hours = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4 }[hourMatch[1].toLowerCase()] ?? Number(hourMatch[1]);
  return hours * 60;
}

export function extractRoomNumbers(notice) {
  const found = new Set();
  const references = /\brooms?\s*#?\s*[1-4]0[1-5](?:\s*(?:,|and|&)\s*(?:rooms?\s*)?#?\s*[1-4]0[1-5])*/gi;
  for (const reference of notice.matchAll(references)) {
    for (const number of reference[0].matchAll(/\b([1-4]0[1-5])\b/g)) {
      found.add(Number(number[1]));
    }
  }
  return [...found];
}

export function parseNoticeRequirements(text, { currentHotelMinute, occurredAt } = {}) {
  const notice = String(text || "");
  const numbers = extractRoomNumbers(notice);
  const lower = notice.toLowerCase();
  const requiresVacantRooms =
    /\b(empty|vacant|unoccupied|clear|unavailable|out of service|do not use)\b/i.test(notice) &&
    /\b(must|need|should|keep|remain|stay|by|until|through|at|reserved|blocked|unavailable|out of service|do not use)\b/i.test(notice);

  const now = currentHotelMinute ?? parseHotelMinute(occurredAt);
  const deadlineMatch = notice.match(/\b(?:at|by|before|until|through)\s+(\d{1,2}):(\d{2})\b/i);
  const deadline = deadlineMatch ? parseHotelMinute(`${deadlineMatch[1]}:${deadlineMatch[2]}`) : now;
  const duration = noticeDuration(notice);
  const keepVacant = /\b(stay|remain|keep|hold|way for)\b/i.test(notice);
  const holdDuration = duration ?? (keepVacant || !deadlineMatch ? 60 : 0);
  const expiresAt = deadline == null ? null : deadline + holdDuration;

  return {
    notice,
    numbers,
    lower,
    requiresVacantRooms,
    now,
    deadline,
    duration,
    holdDuration,
    expiresAt,
    needsRepair: /\b(repair|broken|fault|not working|leak|maintenance|damaged|hot water|heating|air conditioning)\b/.test(lower),
    needsCleaning: /\b(clean|cleaning|dirty|housekeeping)\b/.test(lower)
  };
}
