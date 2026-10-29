"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  combineSignals,
  createDeferred,
  createGeoLookup,
  createSafeFetch,
  isRunAborted,
  withTimeout,
} = require("./browser-utils.js");

test("createDeferred resolves externally", async () => {
  const deferred = createDeferred();
  let resolved = false;
  deferred.promise.then(() => {
    resolved = true;
  });
  deferred.resolve();
  await deferred.promise;
  assert.equal(resolved, true);
});

test("isRunAborted reflects the signal state", () => {
  const controller = new AbortController();
  assert.equal(isRunAborted(controller.signal), false);
  controller.abort();
  assert.equal(isRunAborted(controller.signal), true);
  assert.equal(isRunAborted(undefined), false);
});

test("withTimeout aborts after the configured delay", async () => {
  const guard = withTimeout(5);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(guard.signal.aborted, true);
  guard.clear();
});

test("withTimeout clear() prevents the abort", async () => {
  const guard = withTimeout(5);
  guard.clear();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(guard.signal.aborted, false);
});

test("combineSignals returns undefined signal when no inputs", () => {
  const { signal, release } = combineSignals([undefined, null]);
  assert.equal(signal, undefined);
  release();
});

test("combineSignals passes a single signal through", () => {
  const controller = new AbortController();
  const { signal, release } = combineSignals([controller.signal, undefined]);
  assert.equal(signal, controller.signal);
  release();
});

test("combineSignals aborts when any input aborts", () => {
  const a = new AbortController();
  const b = new AbortController();
  const { signal, release } = combineSignals([a.signal, b.signal]);
  assert.equal(signal.aborted, false);
  b.abort();
  assert.equal(signal.aborted, true);
  release();
});

test("combineSignals starts aborted if any input is already aborted", () => {
  const a = new AbortController();
  a.abort();
  const b = new AbortController();
  const { signal, release } = combineSignals([a.signal, b.signal]);
  assert.equal(signal.aborted, true);
  release();
});

test("createSafeFetch rethrows TimeoutError when the timer fires first", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (_url, options) =>
    new Promise((_resolve, reject) => {
      options.signal?.addEventListener("abort", () =>
        reject(new DOMException("aborted", "AbortError")),
      );
    });
  try {
    const safeFetch = createSafeFetch(5);
    await assert.rejects(
      () => safeFetch("https://example.invalid"),
      (error) => error.name === "TimeoutError",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("createSafeFetch propagates external abort without rewriting the error", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (_url, options) =>
    new Promise((_resolve, reject) => {
      options.signal?.addEventListener("abort", () =>
        reject(new DOMException("aborted", "AbortError")),
      );
    });
  try {
    const safeFetch = createSafeFetch(1000);
    const controller = new AbortController();
    const pending = safeFetch("https://example.invalid", {
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(pending, (error) => error.name === "AbortError");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("safeFetch deadline covers a stalled response body", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, { signal }) => ({
    ok: true,
    status: 200,
    type: "basic",
    text: () =>
      new Promise((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        ),
      ),
  });
  try {
    await assert.rejects(createSafeFetch(10)("https://example.invalid"), {
      name: "TimeoutError",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("safeFetch returns the body and omits credentials and referrer", async () => {
  const originalFetch = globalThis.fetch;
  let options;
  globalThis.fetch = async (_url, received) => {
    options = received;
    return { ok: true, status: 200, type: "cors", text: async () => "1.2.3.4" };
  };
  try {
    const response = await createSafeFetch(20)("https://example.invalid");
    assert.equal(await response.text(), "1.2.3.4");
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.equal(options.cache, "no-store");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("safeFetch does not start a request when its caller already aborted", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
  };
  try {
    const controller = new AbortController();
    const reason = new Error("cancelled by caller");
    controller.abort(reason);
    await assert.rejects(
      createSafeFetch(20)("https://example.invalid", {
        signal: controller.signal,
      }),
      (error) => error === reason,
    );
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const geoResponse = (country = "US") => ({
  ok: true,
  text: async () => JSON.stringify({ country, region: "California", city: "LA" }),
});

test("geo lookup coalesces concurrent requests for one IP and caches the result", async () => {
  const deferred = createDeferred();
  let requests = 0;
  const lookup = createGeoLookup({
    safeFetch: () => {
      requests++;
      return deferred.promise;
    },
    timeoutMs: 100,
  });
  const first = lookup("203.0.113.7");
  const second = lookup("203.0.113.7");
  assert.equal(requests, 1);
  deferred.resolve(geoResponse());
  assert.deepEqual(await Promise.all([first, second]), [
    "US California LA",
    "US California LA",
  ]);
  assert.equal(await lookup("203.0.113.7"), "US California LA");
  assert.equal(requests, 1);
});

test("cancelling one geo subscriber keeps the shared lookup available to others", async () => {
  const deferred = createDeferred();
  let sharedSignal;
  const lookup = createGeoLookup({
    safeFetch: (_url, { signal }) => {
      sharedSignal = signal;
      return deferred.promise;
    },
    timeoutMs: 100,
  });
  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = lookup("203.0.113.7", firstController.signal);
  const second = lookup("203.0.113.7", secondController.signal);
  firstController.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(sharedSignal.aborted, false);
  deferred.resolve(geoResponse());
  assert.equal(await second, "US California LA");
});

test("cancelling every geo subscriber aborts the request and permits an immediate restart", async () => {
  const requests = [];
  const lookup = createGeoLookup({
    safeFetch: (_url, { signal }) => {
      const deferred = createDeferred();
      requests.push({ signal, deferred });
      return deferred.promise;
    },
    timeoutMs: 100,
  });
  const controller = new AbortController();
  const first = lookup("203.0.113.7", controller.signal);
  const sameRun = lookup("203.0.113.7", controller.signal);
  assert.equal(requests.length, 1);
  controller.abort();
  await Promise.all([
    assert.rejects(first, { name: "AbortError" }),
    assert.rejects(sameRun, { name: "AbortError" }),
  ]);
  assert.equal(requests[0].signal.aborted, true);

  const second = lookup("203.0.113.7");
  assert.equal(requests.length, 2);
  // An old fetch that ignores cancellation must not populate the cache or
  // delete a newer lookup that is still in flight.
  requests[0].deferred.resolve(geoResponse("OLD"));
  await Promise.resolve();
  await Promise.resolve();
  const third = lookup("203.0.113.7");
  assert.equal(requests.length, 2);
  requests[1].deferred.resolve(geoResponse("NEW"));
  assert.deepEqual(await Promise.all([second, third]), [
    "NEW California LA",
    "NEW California LA",
  ]);
});

test("geo lookup rejects an aborted caller even when the IP is already cached", async () => {
  let requests = 0;
  const lookup = createGeoLookup({
    safeFetch: async () => {
      requests++;
      return geoResponse();
    },
    timeoutMs: 100,
  });
  await lookup("203.0.113.7");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(lookup("203.0.113.7", controller.signal), {
    name: "AbortError",
  });
  assert.equal(requests, 1);
});

test("failed geo requests remain retryable", async () => {
  let requests = 0;
  const lookup = createGeoLookup({
    safeFetch: async () => (++requests === 1 ? { ok: false } : geoResponse()),
    timeoutMs: 100,
  });
  assert.equal(await lookup("203.0.113.7"), null);
  assert.equal(await lookup("203.0.113.7"), "US California LA");
  assert.equal(requests, 2);
});

test("geo cache expires so a long-lived page can refresh location data", async () => {
  const originalNow = Date.now;
  let now = 1000;
  let requests = 0;
  Date.now = () => now;
  try {
    const lookup = createGeoLookup({
      safeFetch: async () => {
        requests++;
        return geoResponse();
      },
      timeoutMs: 100,
    });
    await lookup("203.0.113.7");
    now += 4 * 60 * 1000;
    await lookup("203.0.113.7");
    assert.equal(requests, 1);
    now += 60 * 1000;
    await lookup("203.0.113.7");
    assert.equal(requests, 2);
  } finally {
    Date.now = originalNow;
  }
});

test("geo cache evicts the least recently used entry when it reaches its limit", async () => {
  let requests = 0;
  const lookup = createGeoLookup({
    safeFetch: async () => {
      requests++;
      return geoResponse();
    },
    timeoutMs: 100,
  });
  for (let index = 0; index < 128; index++) await lookup(`203.0.113.${index}`);
  await lookup("203.0.113.0");
  await lookup("203.0.113.128");
  await lookup("203.0.113.0");
  assert.equal(requests, 129);
  await lookup("203.0.113.1");
  assert.equal(requests, 130);
});
