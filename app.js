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

const isCurrentRun = (runId) => currentRun?.id === runId;
const detectors = detectorModule.createDetectors({
  combineSignals: browserUtils.combineSignals,
  isCurrentRun,
  normalizeIP: core.normalizeIP,
  lookupLocation,
  parseCloudflareTrace: core.parseCloudflareTrace,
  safeFetch,
  state: {
    setResultForRun(runId, key, result) {
      if (isCurrentRun(runId) && !currentRun.signal.aborted)
        state.setResult(key, result);
    },
    setLocationForRun(runId, key, location) {
      if (isCurrentRun(runId) && !currentRun.signal.aborted)
        state.setLocation(key, location);
    },
  },
  timeouts: { domestic: 6000, foreign: 7000 },
});

async function checkAll(keys = core.KEYS) {
  if (running) return;
  keys = [...new Set(keys)].filter((key) => core.KEYS.includes(key));
  if (!keys.length) return;
  currentRun?.controller.abort();
  state.stopLocationQueries();
  const controller = new AbortController();
  const run = { id: ++nextRunId, controller, signal: controller.signal };
  currentRun = run;
  running = true;
  state.reset(keys);
  ui.setRunning(true);
  let failed = false;
  try {
    await detectors.checkAllDetectors(run, keys);
  } catch {
    if (!isCurrentRun(run.id) || run.signal.aborted) return;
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
    state.stopLocationQueries();
  } finally {
    if (isCurrentRun(run.id) && running && (!run.signal.aborted || failed)) {
      running = false;
      ui.setRunning(false);
      ui.updateTimestamp();
    }
  }
}

function stopChecking() {
  currentRun?.controller.abort();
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
window.addEventListener("pagehide", () => currentRun?.controller.abort());
window.addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  // A restored page must not retain a cancelled run as its active task.
  running = false;
  void checkAll();
});
void checkAll();
