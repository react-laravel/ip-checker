"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const core = require("./core.js");
const flush = () => new Promise(setImmediate);

function setup({ online = true, missingElements = [], detectorError } = {}) {
  const events = {};
  const pending = [];
  let currentState;
  let displayedRunning;
  let dependencies;
  const timestamps = [];
  const elements = new Map();
  const ui = {
    el(id) {
      if (missingElements.includes(id)) return null;
      if (!elements.has(id))
        elements.set(id, {
          addEventListener(type, callback) {
            events[`${id}:${type}`] = callback;
          },
        });
      return elements.get(id);
    },
    AppState: class {
      constructor() {
        this.results = {};
        currentState = this;
      }
      reset(keys) {
        keys.forEach((key) => {
          this.results[key] = core.createPendingResult();
        });
      }
      setResult(key, result) {
        this.results[key] = result;
      }
      setLocation(key, location) {
        this.results[key].location = location;
      }
      stopLocationQueries() {}
      cancelPending() {
        Object.values(this.results).forEach((result) => {
          if (result.status === "loading") result.status = "cancelled";
        });
      }
    },
    setRunning(value) {
      displayedRunning = value;
    },
    updateTimestamp(prefix) {
      timestamps.push(prefix);
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve("./app.js"), "utf8"), {
    AbortController,
    IPCheckerCore: core,
    IPCheckerBrowserUtils: {
      createSafeFetch: () => {},
      createGeoLookup: () => {},
    },
    IPCheckerUI: { createUI: () => ui },
    IPCheckerDetectors: {
      createDetectors(options) {
        dependencies = options;
        return {
          checkAllDetectors(run, keys) {
            if (detectorError) throw detectorError;
            let resolve;
            let reject;
            const promise = new Promise((res, rej) => {
              resolve = res;
              reject = rej;
            });
            const deferred = { promise, resolve, reject };
            pending.push({ run, keys, deferred });
            return deferred.promise;
          },
        };
      },
    },
    window: {
      addEventListener(type, callback) {
        events[type] = callback;
      },
    },
    navigator: { onLine: online },
  });
  return {
    events,
    pending,
    elements,
    timestamps,
    get results() {
      return currentState.results;
    },
    get running() {
      return displayedRunning;
    },
    publish(index, key, ip) {
      dependencies.state.setResultForRun(pending[index].run.id, key, {
        status: "success",
        ip,
      });
    },
    publishResult(index, key, result) {
      dependencies.state.setResultForRun(pending[index].run.id, key, result);
    },
    publishLocation(index, key, location) {
      dependencies.state.setLocationForRun(pending[index].run.id, key, location);
    },
  };
}

test("stop retains completed IPs and late callbacks cannot overwrite a new run", async () => {
  const app = setup();
  app.publish(0, "domestic", "192.0.2.1");
  app.events["refresh-btn:click"]();
  assert.equal(app.pending[0].run.signal.aborted, true);
  assert.equal(app.results.domestic.ip, "192.0.2.1");
  assert.equal(app.results.foreign.status, "cancelled");
  assert.equal(app.running, false);
  app.events["refresh-btn:click"]();
  app.publish(1, "domestic", "192.0.2.2");
  app.publish(0, "domestic", "192.0.2.99");
  app.pending[0].deferred.resolve();
  await flush();
  assert.equal(app.results.domestic.ip, "192.0.2.2");
  assert.equal(app.running, true);
  app.pending[1].deferred.resolve();
  await flush();
  assert.equal(app.running, false);
});

test("restoring a cached page resumes only interrupted probes", () => {
  const app = setup();
  app.publish(0, "domestic", "192.0.2.1");
  app.events.pagehide();
  assert.equal(app.pending[0].run.signal.aborted, true);
  app.events.pageshow({ persisted: true });
  assert.equal(app.pending.length, 2);
  assert.deepEqual(Array.from(app.pending[1].keys), ["foreign", "google", "cf"]);
  assert.equal(app.results.domestic.ip, "192.0.2.1");
  assert.equal(app.pending[1].run.signal.aborted, false);
  assert.equal(app.running, true);
  app.events.pageshow({ persisted: false });
  assert.equal(app.pending.length, 2);
});

test("returning to a cached page preserves stopped and finished results", async () => {
  for (const stopped of [true, false]) {
    const app = setup();
    app.publish(0, "domestic", "192.0.2.1");
    if (stopped) {
      app.events["refresh-btn:click"]();
    } else {
      app.publish(0, "foreign", "192.0.2.2");
      app.publish(0, "cf", "192.0.2.3");
      app.publishResult(0, "google", { status: "warn" });
    }
    app.pending[0].deferred.resolve();
    await flush();
    const savedResults = { ...app.results };
    app.events.pagehide();
    app.events.pageshow({ persisted: true });
    assert.equal(app.pending.length, 1);
    assert.deepEqual(app.results, savedResults);
    assert.equal(app.running, false);
  }
});

test("single retry keeps completed results and only schedules the selected probe", async () => {
  const app = setup();
  app.publish(0, "foreign", "192.0.2.1");
  app.pending[0].deferred.resolve();
  await flush();
  app.events["result-grid:click"]({
    target: { closest: () => ({ dataset: { key: "domestic" } }) },
  });
  assert.deepEqual(Array.from(app.pending[1].keys), ["domestic"]);
  assert.equal(app.results.foreign.ip, "192.0.2.1");
  assert.equal(app.results.domestic.status, "loading");
});

test("batch retry restarts only failed or cancelled probes and preserves completed data", async () => {
  const app = setup();
  app.publish(0, "foreign", "192.0.2.1");
  app.publishResult(0, "google", {
    status: "warn",
    ip: null,
    message: "已收到响应",
  });
  app.publishResult(0, "domestic", { status: "error", ip: null });
  app.events["refresh-btn:click"]();
  assert.equal(app.results.cf.status, "cancelled");
  app.events["retry-failed-btn:click"]();
  assert.deepEqual(Array.from(app.pending[1].keys), ["domestic", "cf"]);
  assert.equal(app.results.foreign.ip, "192.0.2.1");
  assert.equal(app.results.google.status, "warn");
  assert.equal(app.results.domestic.status, "loading");
  app.events["retry-failed-btn:click"]();
  assert.equal(app.pending.length, 2);
  app.pending[0].deferred.resolve();
  await flush();
  assert.equal(app.running, true);
});

test("batch retry with no incomplete probes does not abort or schedule a run", async () => {
  const app = setup();
  for (const key of core.KEYS) app.publish(0, key, "192.0.2.1");
  app.pending[0].deferred.resolve();
  await flush();
  app.events["retry-failed-btn:click"]();
  assert.equal(app.pending.length, 1);
  assert.equal(app.pending[0].run.signal.aborted, false);
});

test("an unrelated retry lets a completed card finish locating its IP", async () => {
  const app = setup();
  app.publish(0, "foreign", "192.0.2.1");
  app.publishResult(0, "domestic", { status: "error" });
  app.pending[0].deferred.resolve();
  await flush();
  app.events["retry-failed-btn:click"]();
  assert.deepEqual(Array.from(app.pending[1].keys), ["domestic"]);
  assert.equal(app.pending[0].run.signal.aborted, false);
  app.publishLocation(0, "foreign", "Current location");
  assert.equal(app.results.foreign.location, "Current location");
  app.publishLocation(0, "domestic", "Outdated location");
  assert.equal(app.results.domestic.location, "");

  app.events.pagehide();
  assert.equal(app.pending[0].run.signal.aborted, true);
  assert.equal(app.pending[1].run.signal.aborted, true);
});

test("invalid retry keys cannot reset results or start a detection", async () => {
  const app = setup();
  app.publish(0, "foreign", "192.0.2.1");
  app.pending[0].deferred.resolve();
  await flush();
  app.events["result-grid:click"]({
    target: { closest: () => ({ dataset: { key: "unknown" } }) },
  });
  assert.equal(app.pending.length, 1);
  assert.equal(app.pending[0].run.signal.aborted, false);
  assert.equal(app.results.foreign.ip, "192.0.2.1");
});

test("unexpected detector rejection preserves completed results and allows retry", async () => {
  const app = setup();
  app.publish(0, "foreign", "192.0.2.1");
  app.pending[0].deferred.reject(new Error("Unexpected detector failure"));
  await flush();
  assert.equal(app.running, false);
  assert.equal(app.pending[0].run.signal.aborted, true);
  assert.equal(app.results.foreign.ip, "192.0.2.1");
  assert.equal(app.results.domestic.status, "error");
  assert.equal(app.results.domestic.message, "检测意外中断");
  app.publish(0, "domestic", "192.0.2.99");
  assert.equal(app.results.domestic.status, "error");
  app.events["retry-failed-btn:click"]();
  assert.deepEqual(Array.from(app.pending[1].keys), ["domestic", "google", "cf"]);
  assert.equal(app.running, true);
});

test("synchronous detector failure restores controls and reports incomplete probes", () => {
  const app = setup({ detectorError: new Error("Cannot schedule probes") });
  assert.equal(app.running, false);
  assert.equal(app.results.domestic.status, "error");
  assert.equal(app.results.cf.status, "error");
  assert.equal(app.timestamps.length, 1);
});

test("late rejection and location callbacks cannot change a replacement run", async () => {
  const app = setup();
  app.events["refresh-btn:click"]();
  app.events["refresh-btn:click"]();
  app.publish(1, "domestic", "192.0.2.2");
  app.publishLocation(1, "domestic", "Current location");
  app.publishLocation(0, "domestic", "Outdated location");
  app.pending[0].deferred.reject(new Error("Old run failed"));
  await flush();
  assert.equal(app.running, true);
  assert.equal(app.results.domestic.ip, "192.0.2.2");
  assert.equal(app.results.domestic.location, "Current location");
  assert.deepEqual(app.timestamps, ["停止于"]);
});

test("Escape stops detection while preserving completed IPs", () => {
  const app = setup();
  let prevented = false;
  app.publish(0, "foreign", "192.0.2.1");
  app.events.keydown({
    key: "Escape",
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(app.running, false);
  assert.equal(app.results.foreign.ip, "192.0.2.1");
  assert.equal(app.results.domestic.status, "cancelled");
});

test("Escape respects editing, IME composition and handled keyboard events", () => {
  const app = setup();
  for (const extra of [
    { target: { closest: () => ({}) } },
    { target: { isContentEditable: true } },
    { isComposing: true },
    { defaultPrevented: true },
  ]) {
    app.events.keydown({
      key: "Escape",
      preventDefault() {
        assert.fail("Editing Escape must remain available to the input");
      },
      ...extra,
    });
  }
  assert.equal(app.running, true);
  assert.equal(app.pending[0].run.signal.aborted, false);
});

test("offline notices preserve results and reconnect does not schedule another run", () => {
  const app = setup({ online: false });
  const notice = app.elements.get("connection-notice");
  assert.equal(notice.hidden, false);
  app.publish(0, "foreign", "192.0.2.1");
  app.events.online();
  assert.equal(notice.hidden, true);
  assert.equal(app.pending.length, 1);
  app.events.offline();
  assert.equal(notice.hidden, false);
  assert.equal(app.results.foreign.ip, "192.0.2.1");
  assert.equal(app.pending[0].run.signal.aborted, false);
});

test("optional retry and connection UI does not prevent detection startup", () => {
  const app = setup({ missingElements: ["retry-failed-btn", "connection-notice"] });
  assert.equal(app.pending.length, 1);
  app.events.offline();
  app.events.online();
  assert.equal(app.pending.length, 1);
});
