"use strict";

const core = globalThis.IPCheckerCore;
const browserUtils = globalThis.IPCheckerBrowserUtils;
const uiModule = globalThis.IPCheckerUI;
const detectorModule = globalThis.IPCheckerDetectors;
if (!core || !browserUtils || !uiModule || !detectorModule) {
  throw new Error("IP Checker dependencies are missing");
}

const ui = uiModule.createUI({ core, toastDurationMs: 2200 });
const state = new ui.AppState();
const safeFetch = browserUtils.createSafeFetch(8000);
const lookupLocation = browserUtils.createGeoLookup({
  safeFetch,
  timeoutMs: 5000,
});
let currentRun = null;
let nextRunId = 0;
let running = false;
const resultRuns = new Map();

function isCurrentRun(runId, key) {
  const owner = key === undefined ? currentRun : resultRuns.get(key);
  return owner?.signal.aborted === false && owner.id === runId;
}

function abortResultRuns() {
  for (const run of new Set(resultRuns.values())) run.controller.abort();
  resultRuns.clear();
}

const detectors = detectorModule.createDetectors({
  combineSignals: browserUtils.combineSignals,
  isCurrentRun,
  normalizeIP: core.normalizeIP,
  lookupLocation,
  parseCloudflareTrace: core.parseCloudflareTrace,
  safeFetch,
  state: {
    setResultForRun(runId, key, result) {
      if (isCurrentRun(runId, key)) state.setResult(key, result);
    },
    setLocationForRun(runId, key, location) {
      if (isCurrentRun(runId, key)) state.setLocation(key, location);
    },
  },
  timeouts: { domestic: 6000, foreign: 7000 },
});

async function checkAll(keys = core.KEYS) {
  if (running) return;
  keys = [...new Set(keys)].filter((key) => core.KEYS.includes(key));
  if (!keys.length) return;
  const previousRuns = new Set(resultRuns.values());
  const controller = new AbortController();
  const run = { id: ++nextRunId, controller, signal: controller.signal };
  // An individual retry leaves the other cards' background lookups running.
  for (const key of keys) resultRuns.set(key, run);
  const retainedRuns = new Set(resultRuns.values());
  for (const previous of previousRuns) {
    if (!retainedRuns.has(previous)) previous.controller.abort();
  }
  currentRun = run;
  running = true;
  state.reset(keys);
  ui.setRunning(true);
  let failed = false;
  try {
    await detectors.checkAllDetectors(run, keys);
  } catch {
    if (!isCurrentRun(run.id)) return;
    failed = true;
    run.controller.abort();
    for (const key of keys) {
      if (state.results[key]?.status === "loading") {
        state.setResult(key, {
          status: "error",
          ip: null,
          message: "检测意外中断",
          note: "已保留完成的结果，可重试未完成项。",
        });
      }
    }
    state.stopLocationQueries(keys);
  } finally {
    if (currentRun === run && running && (!run.signal.aborted || failed)) {
      running = false;
      ui.setRunning(false);
      ui.updateTimestamp();
    }
  }
}

function stopChecking() {
  abortResultRuns();
  running = false;
  state.cancelPending();
  ui.setRunning(false);
  ui.updateTimestamp("停止于");
}

ui.el("refresh-btn").addEventListener("click", () => {
  if (running) stopChecking();
  else void checkAll();
});
ui.el("copy-all-btn").addEventListener("click", () => ui.copyAllIps(state));
ui.el("retry-failed-btn")?.addEventListener("click", () => {
  if (running) return;
  const keys = core.KEYS.filter((key) =>
    ["error", "cancelled"].includes(state.results[key]?.status),
  );
  void checkAll(keys);
});
ui.el("result-grid").addEventListener("click", (event) => {
  const retryButton = event.target.closest(".retry-btn");
  if (retryButton && !running) {
    void checkAll([retryButton.dataset.key]);
    return;
  }
  const copyButton = event.target.closest(".copy-btn");
  if (!copyButton) return;
  const result = state.results[copyButton.dataset.key];
  if (core.isValidIP(result?.ip)) void ui.copyToClipboard(result.ip);
});
window.addEventListener("keydown", (event) => {
  if (
    !running ||
    event.key !== "Escape" ||
    event.defaultPrevented ||
    event.isComposing ||
    event.target?.isContentEditable ||
    event.target?.closest?.("input, textarea, select, [role='textbox']")
  )
    return;
  event.preventDefault();
  stopChecking();
});
function updateConnectionNotice(online) {
  const notice = ui.el("connection-notice");
  if (notice) notice.hidden = online !== false;
}
updateConnectionNotice(typeof navigator === "undefined" ? true : navigator.onLine);
window.addEventListener("offline", () => updateConnectionNotice(false));
window.addEventListener("online", () => updateConnectionNotice(true));
window.addEventListener("pagehide", abortResultRuns);
window.addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  updateConnectionNotice(navigator.onLine);
  state.stopLocationQueries();
  if (!running) return;
  const interrupted = core.KEYS.filter(
    (key) => state.results[key]?.status === "loading",
  );
  running = false;
  if (interrupted.length) void checkAll(interrupted);
  else {
    ui.setRunning(false);
    ui.updateTimestamp();
  }
});
void checkAll();
