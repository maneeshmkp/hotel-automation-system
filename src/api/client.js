import { log } from "../utils/log.js";
import { backoffDelay, sleep } from "../utils/time.js";

const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

export function responseIndicatesAlreadyReplied(data) {
  const text = typeof data === "string" ? data : JSON.stringify(data || {});
  return /\balready\b.{0,50}\b(reply|replied|respond|answered)\b|\b(reply|replied|respond|answered)\b.{0,50}\balready\b|once per message|only once/i.test(text);
}

export function createApiClient({
  baseUrl,
  apiKey,
  minRequestIntervalMs = 250,
  defaultGetRetries = 4,
  default503GetRetries = 5,
  defaultRequestTimeoutMs = 6_000,
  fetchImpl = globalThis.fetch
} = {}) {
  let lastRequestAt = 0;
  let requestQueue = Promise.resolve();

  async function performApiRequest(endpoint, options = {}) {
    const method = String(options.method || "GET").toUpperCase();
    const timeoutMs = options.requestTimeoutMs ?? defaultRequestTimeoutMs;
    const fetchOptions = { ...options };
    delete fetchOptions.maxRetries;
    delete fetchOptions.max503Retries;
    delete fetchOptions.requestTimeoutMs;

    const delay = minRequestIntervalMs - (Date.now() - lastRequestAt);
    if (delay > 0) await sleep(delay);
    lastRequestAt = Date.now();

    const response = await fetchImpl(`${baseUrl}${endpoint}`, {
      ...fetchOptions,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...options.headers
      },
      signal: AbortSignal.timeout(timeoutMs)
    });

    const text = await response.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text };
      }
    }

    if (!response.ok) {
      const error = new Error(`HTTP ${response.status} for ${method} ${endpoint}`);
      error.status = response.status;
      error.responseData = data;
      error.alreadyReplied = responseIndicatesAlreadyReplied(data);
      const retryAfterHeader = response.headers.get("Retry-After");
      const retryAfterSeconds = Number(retryAfterHeader);
      if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
        error.retryAfterMs = retryAfterSeconds * 1_000;
      } else if (retryAfterHeader) {
        const retryAfterDate = Date.parse(retryAfterHeader);
        if (Number.isFinite(retryAfterDate)) {
          error.retryAfterMs = Math.max(0, retryAfterDate - Date.now());
        }
      }
      throw error;
    }
    return data;
  }

  function apiRequest(endpoint, options = {}) {
    const method = String(options.method || "GET").toUpperCase();
    const configuredRetries = options.maxRetries;
    const maxRetries = method === "GET"
      ? Math.max(0, Math.floor(configuredRetries ?? defaultGetRetries))
      : 0;
    const max503Retries = method === "GET"
      ? Math.max(0, Math.floor(options.max503Retries ??
        (configuredRetries == null ? default503GetRetries : maxRetries)))
      : 0;

    return (async () => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          const request = requestQueue.then(
            () => performApiRequest(endpoint, options),
            () => performApiRequest(endpoint, options)
          );
          requestQueue = request.then(() => undefined, () => undefined);
          return await request;
        } catch (error) {
          // HTTP 410 is permanent for this hotel day — never retry as transient.
          if (error.status === 410) throw error;

          const transient = error.status == null || TRANSIENT_STATUSES.has(error.status);
          const retryLimit = error.status === 503 ? max503Retries : maxRetries;
          if (method !== "GET" || !transient || attempt >= retryLimit) throw error;

          const baseMs = error.status === 503 ? 1_500 : 500;
          const maxMs = error.status === 503 ? 12_000 : 6_000;
          const backoffMs = backoffDelay(attempt, error.retryAfterMs || 0, baseMs, maxMs);
          log(`${method} ${endpoint} temporarily failed; retrying in ${backoffMs}ms (attempt ${attempt + 1}/${retryLimit}).`);
          await sleep(backoffMs);
        }
      }
    })();
  }

  return {
    apiRequest,
    isTransientStatus(status) {
      return status == null || TRANSIENT_STATUSES.has(status);
    }
  };
}
