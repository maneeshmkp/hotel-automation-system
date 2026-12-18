export function listFrom(data, key) {
  let current = data;
  for (let depth = 0; depth < 6; depth += 1) {
    if (Array.isArray(current)) return current;
    if (Array.isArray(current?.[key])) return current[key];
    current = current?.data;
    if (current == null) break;
  }
  return [];
}

export function eventPayload(event) {
  let payload = event?.data || {};
  for (let depth = 0; depth < 5 && payload?.data && typeof payload.data === "object"; depth += 1) {
    payload = { ...payload, ...payload.data };
  }
  return payload;
}
