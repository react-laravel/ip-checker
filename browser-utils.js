"use strict";

/**
 * Register browser-side runtime helpers on the global scope.
 * @param {typeof globalThis} globalScope
 */
(function initBrowserUtils(globalScope) {
  /** @typedef {{ ok: boolean, status: number, type: string, text: () => Promise<string> }} FetchResult */
  /**
   * Create a promise that can be resolved from outside the executor.
   * @returns {{ promise: Promise<void>, resolve: () => void }}
   */
  function createDeferred() {
    let resolve;
    const promise = new Promise((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  /**
   * Check whether the current run was explicitly aborted by the app.
   * @param {AbortSignal | undefined} signal
   * @returns {boolean}
   */
  function isRunAborted(signal) {
    return Boolean(signal?.aborted);
  }

  function abortReason(signal) {
    return signal?.reason || new DOMException("Request aborted", "AbortError");
  }

  /**
   * Build an abort signal that expires after the provided timeout.
   * @param {number} ms
   * @returns {{ signal: AbortSignal, clear: () => void }}
   */
  function withTimeout(ms) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    return { signal: controller.signal, clear: () => clearTimeout(timer) };
  }

  const NOOP = () => {};

  /**
   * Merge multiple abort signals into one and expose a release hook so the
   * caller can detach listeners once the composite signal is no longer needed.
   * @param {(AbortSignal | undefined)[]} signals
   * @returns {{ signal: AbortSignal | undefined, release: () => void }}
   */
  function combineSignals(signals) {
    const activeSignals = signals.filter(Boolean);
    if (activeSignals.length === 0) return { signal: undefined, release: NOOP };
    if (activeSignals.length === 1)
      return { signal: activeSignals[0], release: NOOP };

    if (typeof AbortSignal.any === "function") {
      return { signal: AbortSignal.any(activeSignals), release: NOOP };
    }

    const controller = new AbortController();
    const abort = () => controller.abort();
    const attached = [];

    for (const signal of activeSignals) {
      if (signal.aborted) {
        controller.abort();
        break;
      }
      signal.addEventListener("abort", abort);
      attached.push(signal);
    }

    const release = () => {
      for (const signal of attached) {
        signal.removeEventListener("abort", abort);
      }
      attached.length = 0;
    };

    return { signal: controller.signal, release };
  }

  /**
   * Create a fetch wrapper that applies timeout and abort handling consistently.
   * @param {number} defaultTimeoutMs
   * @returns {(url: string, options?: RequestInit, timeoutMs?: number) => Promise<FetchResult>}
   */
  function createSafeFetch(defaultTimeoutMs) {
    /**
     * Run a fetch request with timeout and merged abort signals.
     * @param {string} url
     * @param {RequestInit} [options]
     * @param {number} [timeoutMs]
     * @returns {Promise<FetchResult>}
     */
    return async function safeFetch(
      url,
      options = {},
      timeoutMs = defaultTimeoutMs,
    ) {
      if (isRunAborted(options.signal)) throw abortReason(options.signal);
      const guard = withTimeout(timeoutMs);
      const composite = combineSignals([guard.signal, options.signal]);
      try {
        const response = await fetch(url, {
          ...options,
          signal: composite.signal,
          cache: "no-store",
          credentials: "omit",
          referrerPolicy: "no-referrer",
        });
        // Keep the timeout active until the response body has also arrived.
        const body = await response.text();
        return {
          ok: response.ok,
          status: response.status,
          type: response.type,
          text: async () => body,
        };
      } catch (error) {
        if (guard.signal.aborted && !isRunAborted(options.signal)) {
          throw new DOMException("Request timed out", "TimeoutError");
        }
        throw error;
      } finally {
        guard.clear();
        composite.release();
      }
    };
  }

  /**
   * Create a bounded, short-lived geo cache backed by ipinfo.io. Concurrent
   * callers share the same request and retain independent cancellation.
   * @param {{ safeFetch: (url: string, options?: RequestInit, timeoutMs?: number) => Promise<FetchResult>, timeoutMs: number }} options
   * @returns {(ip: string, signal?: AbortSignal) => Promise<string | null>}
   */
  function createGeoLookup({ safeFetch, timeoutMs }) {
    const geoCache = new Map();
    const pendingLookups = new Map();
    const cacheTtlMs = 5 * 60 * 1000;
    const maxCacheEntries = 128;

    async function fetchLocation(ip, entry) {
      try {
        const res = await safeFetch(
          `https://ipinfo.io/${encodeURIComponent(ip)}/json`,
          { signal: entry.controller.signal },
          timeoutMs,
        );
        if (!res.ok) return null;

        const data = JSON.parse(await res.text());
        if (!data.country) return null;

        const parts = [data.country, data.region, data.city].filter(Boolean);
        const location = data.org
          ? `${parts.join(" ")} · ${data.org}`
          : parts.join(" ");
        // A cancelled request may still finish in a custom fetch implementation.
        if (entry.controller.signal.aborted)
          throw abortReason(entry.controller.signal);
        geoCache.delete(ip);
        geoCache.set(ip, { location, expiresAt: Date.now() + cacheTtlMs });
        if (geoCache.size > maxCacheEntries)
          geoCache.delete(geoCache.keys().next().value);
        return location;
      } catch (error) {
        if (entry.controller.signal.aborted) throw error;
        return null;
      } finally {
        if (pendingLookups.get(ip) === entry) pendingLookups.delete(ip);
      }
    }

    /**
     * Resolve an IP into a compact human-readable location string.
     * @param {string} ip
     * @param {AbortSignal} [signal]
     * @returns {Promise<string | null>}
     */
    return function lookupLocation(ip, signal) {
      if (isRunAborted(signal)) return Promise.reject(abortReason(signal));
      const cached = geoCache.get(ip);
      if (cached?.expiresAt > Date.now()) {
        // Keep the most recently used entries when the cache reaches its limit.
        geoCache.delete(ip);
        geoCache.set(ip, cached);
        return Promise.resolve(cached.location);
      }
      geoCache.delete(ip);

      let entry = pendingLookups.get(ip);
      if (!entry) {
        entry = { controller: new AbortController(), waiters: 0 };
        pendingLookups.set(ip, entry);
        entry.promise = fetchLocation(ip, entry);
      }

      // Each caller can cancel independently. The shared request is cancelled
      // only when no caller still needs it, including during a run restart.
      return new Promise((resolve, reject) => {
        entry.waiters++;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          signal?.removeEventListener("abort", onAbort);
          entry.waiters--;
          if (entry.waiters === 0 && pendingLookups.get(ip) === entry) {
            pendingLookups.delete(ip);
            entry.controller.abort();
          }
        };
        const onAbort = () => {
          release();
          reject(abortReason(signal));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        entry.promise.then(
          (location) => {
            release();
            resolve(location);
          },
          (error) => {
            release();
            reject(error);
          },
        );
      });
    };
  }

  const browserUtils = {
    combineSignals,
    createDeferred,
    createGeoLookup,
    createSafeFetch,
    isRunAborted,
    withTimeout,
  };

  globalScope.IPCheckerBrowserUtils = browserUtils;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = browserUtils;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
