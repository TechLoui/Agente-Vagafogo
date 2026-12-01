"use strict";

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_REFRESH_COOLDOWN_MS = 300000;
const duration = (value, fallback) => Number.isSafeInteger(value) && value > 0 ? value : fallback;
const validVersion = (value) => Array.isArray(value) && value.length === 3 && value[0] > 0
  && Array.from(value).every((part) => Number.isSafeInteger(part) && part >= 0);
const versionKey = (version) => version.join(".");
const copySelection = (selection) => ({ ...selection, version: [...selection.version] });
const unavailable = () => Object.assign(new Error("WA_VERSION_UNAVAILABLE"), { code: "WA_VERSION_UNAVAILABLE" });

/**
 * Resolve the WA protocol version without importing Baileys or touching auth.
 * Clock, timeout and cooldown values use milliseconds; checkedAt is UTC ISO.
 * A rejected numeric version is blocked across both fetch sources for this process.
 */
function createWhatsAppVersionResolver({
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  logger = console,
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  refreshCooldownMs = DEFAULT_REFRESH_COOLDOWN_MS,
} = {}) {
  const fetchers = { baileys: fetchLatestBaileysVersion, wa_web: fetchLatestWaWebVersion };
  const boundedTimeout = duration(timeoutMs, DEFAULT_TIMEOUT_MS);
  const cooldown = duration(refreshCooldownMs, DEFAULT_REFRESH_COOLDOWN_MS);
  const rejectedVersions = new Set();
  let selection = null;
  let cacheUsable = false;
  let currentRejectionKey = null;
  let lastAttempt = null;
  let lastFetchError;
  let inFlight = null;

  const clock = () => {
    const value = Number(now());
    return Number.isFinite(value) && Math.abs(value) <= 8640000000000000 ? value : Date.now();
  };
  const log = (level, message, data) => {
    try { if (typeof logger?.[level] === "function") logger[level](message, data); } catch {}
  };
  const fetchSource = async (source, failures) => {
    let timer;
    const controller = new AbortController();
    let reason;
    try {
      if (typeof fetchers[source] !== "function") reason = "fetcher_unavailable";
      else {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(new Error("VERSION_FETCH_TIMEOUT"), { versionFetchTimeout: true }));
            controller.abort();
          }, boundedTimeout);
        });
        const result = await Promise.race([
          Promise.resolve().then(() => fetchers[source]({ timeout: boundedTimeout, signal: controller.signal })),
          timeout,
        ]);
        // Both library helpers catch their own failures. Their fallback is not a successful fetch.
        if (result?.isLatest !== true) reason = "not_latest";
        else if (!validVersion(result.version)) reason = "invalid_version";
        else if (rejectedVersions.has(versionKey(result.version))) reason = "rejected_version";
        else return { source, version: [...result.version] };
      }
    } catch (error) {
      reason = error?.versionFetchTimeout === true ? "timeout" : "fetch_failed";
    } finally {
      if (timer) clearTimeout(timer);
    }
    failures.push(`${source}:${reason}`);
    lastFetchError = failures.join(";");
    // Only fixed reason codes are logged: Axios errors can contain headers/tokens.
    log("warn", "[WA] Falha ao consultar a versão do protocolo.", { source, reason });
    return null;
  };
  const commit = (candidate) => {
    if (!candidate || rejectedVersions.has(versionKey(candidate.version))) return null;
    selection = { ...candidate, checkedAt: new Date(clock()).toISOString() };
    cacheUsable = true;
    currentRejectionKey = null;
    log("info", "[WA] Versão do protocolo selecionada.", copySelection(selection));
    return copySelection(selection);
  };
  const perform = async (flight) => {
    const attempted = new Set(), candidates = new Map(), failures = [];
    lastFetchError = undefined;
    while (attempted.size < 2) {
      const preferred = flight.preferWeb ? "wa_web" : "baileys";
      const source = !attempted.has(preferred) ? preferred : preferred === "wa_web" ? "baileys" : "wa_web";
      attempted.add(source);
      const candidate = await fetchSource(source, failures);
      if (!candidate) continue;
      candidates.set(source, candidate);
      // A pairing request can arrive while the normal repository fetch is in flight.
      // Finish that request, then try WA before returning the repository candidate.
      if (source === "baileys" && flight.preferWeb && !attempted.has("wa_web")) continue;
      const result = commit(candidate);
      if (result) return result;
    }
    for (const source of flight.preferWeb ? ["wa_web", "baileys"] : ["baileys", "wa_web"]) {
      const result = commit(candidates.get(source));
      if (result) return result;
    }
    cacheUsable = false;
    throw unavailable();
  };

  function resolve({ newPairing = false } = {}) {
    const preferWeb = newPairing === true || currentRejectionKey !== null;
    if (inFlight) {
      if (preferWeb) {
        inFlight.preferWeb = true;
        lastAttempt.preferWeb = true;
      }
      if (currentRejectionKey) {
        inFlight.rejectionKey = currentRejectionKey;
        lastAttempt.rejectionKey = currentRejectionKey;
      }
      return inFlight.promise;
    }
    const instant = clock();
    const elapsed = lastAttempt === null ? Infinity : Math.max(0, instant - lastAttempt.at);
    const newRejection = currentRejectionKey !== null && currentRejectionKey !== lastAttempt?.rejectionKey;
    const newPairingMode = newPairing === true && selection?.source !== "wa_web" && lastAttempt?.preferWeb !== true;
    const force = newRejection || newPairingMode;
    if (cacheUsable && elapsed < cooldown && !force) return Promise.resolve(copySelection(selection));
    if (lastAttempt !== null && elapsed < cooldown && !force) return Promise.reject(unavailable());
    const flight = { preferWeb, rejectionKey: currentRejectionKey, promise: null };
    lastAttempt = { at: instant, preferWeb, rejectionKey: currentRejectionKey };
    inFlight = flight;
    flight.promise = Promise.resolve().then(() => perform(flight)).finally(() => {
      if (inFlight === flight) inFlight = null;
    });
    return flight.promise;
  }

  function rejectCurrentVersion() {
    if (!selection) return;
    rejectedVersions.add(versionKey(selection.version));
    currentRejectionKey = `${selection.source}:${versionKey(selection.version)}`;
    cacheUsable = false;
    lastFetchError = "current:rejected_version";
    if (inFlight) {
      inFlight.preferWeb = true;
      inFlight.rejectionKey = currentRejectionKey;
      lastAttempt.preferWeb = true;
      lastAttempt.rejectionKey = currentRejectionKey;
    }
  }

  function getDiagnostics() {
    return { ...(selection ? copySelection(selection) : {}), ...(lastFetchError ? { lastFetchError } : {}) };
  }
  return { resolve, rejectCurrentVersion, getDiagnostics };
}

module.exports = { createWhatsAppVersionResolver };
