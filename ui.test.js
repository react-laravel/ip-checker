"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const core = require("./core.js");
const { getCardDefinitions } = require("./ui-components.js");

function setup() {
  const elements = new Map();
  const document = {
    activeElement: null,
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, {
          textContent: "",
          disabled: false,
          hidden: false,
          focus() {
            document.activeElement = this;
          },
        });
      }
      return elements.get(id);
    },
  };
  const cards = new Map(core.KEYS.map((key) => [key, {
    key,
    renderCount: 0,
    locationRenderCount: 0,
    ipDisplay: null,
    location: "",
  }]));
  const summary = { renderCount: 0, view: null, timestamp: "12:34:56" };
  const copied = [];
  const components = {
    mountResultCards() {
      return cards;
    },
    createResultCard({ root, isValidIP }) {
      return {
        render(result) {
          root.renderCount++;
          // A full render recreates address content, discarding its selection.
          root.ipDisplay = { text: result.ip || result.message || "正在检测…", selectedText: "" };
          root.location = result.location;
        },
        renderLocation(result) {
          root.locationRenderCount++;
          root.location = isValidIP(result.ip) ? result.location : "";
        },
        setRetryDisabled(disabled) {
          root.retryDisabled = disabled;
        },
      };
    },
    createSummary() {
      return {
        render(result) {
          summary.renderCount++;
          summary.view = result;
        },
        clearTimestamp() {
          summary.timestamp = "";
        },
        updateTimestamp() {},
      };
    },
    createFeedback: () => ({
      copyToClipboard(text, message) {
        copied.push({ text, message });
      },
    }),
    getCardDefinitions,
  };
  const context = vm.createContext({ document, IPCheckerUIComponents: components });
  vm.runInContext(fs.readFileSync(require.resolve("./ui.js"), "utf8"), context);
  const ui = context.IPCheckerUI.createUI({ core, toastDurationMs: 1000 });
  const state = new ui.AppState();
  state.reset();
  return { ui, state, cards, summary, elements, document, copied };
}

test("a late location preserves the selected IP, other cards, and the current overview", () => {
  const { state, cards, summary } = setup();
  state.setResult("foreign", { status: "success", ip: "2001:db8::8" });
  state.setResult("domestic", { status: "success", ip: "192.0.2.8" });
  const foreign = cards.get("foreign");
  foreign.ipDisplay.selectedText = "2001:db8::8";
  const before = new Map([...cards].map(([key, card]) => [key, {
    renderCount: card.renderCount,
    locationRenderCount: card.locationRenderCount,
    ipDisplay: card.ipDisplay,
  }]));
  const overview = summary.view;
  const overviewRenderCount = summary.renderCount;

  state.setLocation("foreign", "台湾 · 台北");

  assert.equal(foreign.location, "台湾 · 台北");
  assert.equal(foreign.ipDisplay.selectedText, "2001:db8::8");
  for (const [key, card] of cards) {
    assert.equal(card.ipDisplay, before.get(key).ipDisplay);
    assert.equal(card.renderCount, before.get(key).renderCount);
    assert.equal(card.locationRenderCount, before.get(key).locationRenderCount + (key === "foreign" ? 1 : 0));
  }
  assert.equal(summary.view, overview);
  assert.equal(summary.renderCount, overviewRenderCount);
});

test("overview preserves completed results and copy availability when failed items are retried", () => {
  const { state, summary, elements } = setup();
  const retry = elements.get("retry-failed-btn");
  const copy = elements.get("copy-all-btn");
  assert.equal(summary.view.finishedCount, 0);
  assert.equal(summary.view.uniqueCount, 0);
  assert.equal(summary.view.pending, true);
  assert.equal(retry.hidden, true);
  assert.equal(copy.disabled, true);

  state.setResult("domestic", { status: "success", ip: "192.0.2.1" });
  assert.equal(summary.view.finishedCount, 1);
  assert.equal(summary.view.uniqueCount, 1);
  assert.equal(copy.disabled, false);
  state.setResult("foreign", { status: "warn", ip: "2001:db8::1" });
  assert.equal(summary.view.finishedCount, 2);
  assert.equal(summary.view.uniqueCount, 2);
  assert.equal(retry.hidden, true);

  state.setResult("google", { status: "error", message: "连接超时" });
  state.setResult("cf", { status: "cancelled", message: "检测已停止" });
  assert.equal(retry.hidden, false);
  assert.equal(summary.view.finishedCount, 4);
  assert.equal(summary.view.failedCount, 1);
  assert.equal(summary.view.cancelledCount, 1);
  assert.equal(summary.view.uniqueCount, 2);

  state.reset(["google", "cf"]);
  assert.equal(retry.hidden, true);
  assert.equal(copy.disabled, false);
  assert.equal(summary.view.finishedCount, 2);
  assert.equal(summary.view.pending, true);
});

test("a warning response without an IP completes the item without enabling copying or retry", () => {
  const { state, summary, elements } = setup();
  state.setResult("google", { status: "warn", message: "服务可访问，未返回 IP" });
  assert.equal(summary.view.finishedCount, 1);
  assert.equal(summary.view.failedCount, 0);
  assert.equal(summary.view.uniqueCount, 0);
  assert.equal(elements.get("copy-all-btn").disabled, true);
  assert.equal(elements.get("retry-failed-btn").hidden, true);
});

test("retrying the last failed card returns focus to the visible refresh action", () => {
  const { state, elements, document } = setup();
  state.setResult("cf", { status: "error", message: "连接超时" });
  const retry = elements.get("retry-failed-btn");
  retry.focus();
  assert.equal(document.activeElement, retry);
  state.reset(["cf"]);
  assert.equal(retry.hidden, true);
  assert.equal(document.activeElement, elements.get("refresh-btn"));
});

test("copy all includes labeled valid IPs and excludes a Google connectivity response", () => {
  const { ui, state, copied } = setup();
  ui.copyAllIps(state);
  assert.equal(copied.length, 0);
  state.setResult("domestic", { status: "success", ip: "192.0.2.1" });
  state.setResult("foreign", { status: "success", ip: "2001:db8::1" });
  state.setResult("google", { status: "warn", message: "服务可访问，未返回 IP" });
  state.setResult("cf", { status: "success", ip: "198.51.100.1" });

  ui.copyAllIps(state);

  assert.deepEqual(copied, [{
    text: "国内: 192.0.2.1\n国际: 2001:db8::1\nCloudflare: 198.51.100.1",
    message: "已复制 3 项 IP 结果",
  }]);
});

test("stopping detection preserves completed IPs and makes only pending items retryable", () => {
  const { state, cards, summary, elements } = setup();
  state.setResult("domestic", { status: "success", ip: "192.0.2.1", countryCode: "TW" });
  state.setResult("google", { status: "warn", message: "服务可访问，未返回 IP" });
  const address = cards.get("domestic").ipDisplay;

  state.cancelPending();

  assert.equal(cards.get("domestic").ipDisplay, address);
  assert.equal(address.text, "192.0.2.1");
  assert.equal(cards.get("domestic").location, "TW");
  assert.equal(cards.get("foreign").ipDisplay.text, "检测已停止");
  assert.equal(cards.get("cf").ipDisplay.text, "检测已停止");
  assert.equal(summary.view.badgeText, "已停止");
  assert.equal(summary.view.finishedCount, 4);
  assert.equal(summary.view.cancelledCount, 2);
  assert.equal(summary.view.uniqueCount, 1);
  assert.equal(summary.view.pending, false);
  assert.equal(elements.get("copy-all-btn").disabled, false);
  assert.equal(elements.get("retry-failed-btn").hidden, false);
});
