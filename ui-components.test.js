"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const core = require("./core.js");
const { KEYS } = core;
const { CARD_DEFINITIONS, getCardDefinitions } = require("./ui-components.js");

// Only model the DOM operations used by the cards and summary. Hiding a focused
// element deliberately blurs it, as browsers can do during a render.
function createDOMFixture() {
  const document = { activeElement: null, hiddenFocus: [] };
  class Element {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.className = "";
      this.dataset = {};
      this.attributes = {};
      this.childNodes = [];
      this._hidden = false;
      this.classList = {
        toggle: (name, enabled) => {
          const names = new Set(this.className.split(/\s+/).filter(Boolean));
          if (enabled) names.add(name);
          else names.delete(name);
          this.className = [...names].join(" ");
        },
      };
    }
    get hidden() {
      return this._hidden;
    }
    set hidden(value) {
      this._hidden = value;
      if (value && document.activeElement === this) {
        document.hiddenFocus.push(this);
        document.activeElement = document.body;
      }
    }
    get textContent() {
      return this.childNodes.map((node) => node.textContent).join("");
    }
    set textContent(value) {
      this.replaceChildren(...(value ? [String(value)] : []));
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node.nodeType === 11) {
          this.childNodes.push(...node.childNodes);
          node.childNodes = [];
        } else {
          this.childNodes.push(
            typeof node === "string" ? document.createTextNode(node) : node,
          );
        }
      }
    }
    replaceChildren(...nodes) {
      this.childNodes = [];
      this.append(...nodes);
    }
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }
    querySelector(selector) {
      for (const node of this.childNodes) {
        if (!(node instanceof Element)) continue;
        const matches = selector.startsWith("#")
          ? node.id === selector.slice(1)
          : node.className.split(/\s+/).includes(selector.slice(1));
        if (matches) return node;
        const descendant = node.querySelector(selector);
        if (descendant) return descendant;
      }
      return null;
    }
    focus(options) {
      document.activeElement = this;
      this.focusOptions = options;
    }
  }
  document.createElement = (tagName) => new Element(tagName);
  document.createElementNS = (_namespace, tagName) => new Element(tagName);
  document.createTextNode = (text) => ({ nodeType: 3, textContent: String(text) });
  document.createDocumentFragment = () => {
    const fragment = new Element("#document-fragment");
    fragment.nodeType = 11;
    return fragment;
  };
  document.body = document.createElement("body");
  document.activeElement = document.body;
  document.getElementById = (id) => document.body.querySelector(`#${id}`);
  const refresh = document.createElement("button");
  refresh.id = "refresh-btn";
  document.body.append(refresh);
  const context = vm.createContext({ document });
  vm.runInContext(fs.readFileSync(require.resolve("./ui-components.js"), "utf8"), context);
  return { document, refresh, components: context.IPCheckerUIComponents };
}

function createCardFixture() {
  const fixture = createDOMFixture();
  const root = fixture.components.createResultCardElement(
    CARD_DEFINITIONS.find((definition) => definition.key === "cf"),
  );
  fixture.document.body.append(root);
  const card = fixture.components.createResultCard({
    root,
    isValidIP: core.isValidIP,
    getLatencyTier: core.getLatencyTier,
  });
  return { ...fixture, root, card };
}

test("card definitions cover each detector exactly once", () => {
  const keys = CARD_DEFINITIONS.map((definition) => definition.key);
  assert.deepEqual(keys, KEYS);
  assert.equal(new Set(keys).size, keys.length);
});

test("grouping metadata identifies the three international detectors", () => {
  const overseasKeys = CARD_DEFINITIONS.filter(
    (definition) => definition.group === "overseas",
  ).map((definition) => definition.key);

  assert.deepEqual(overseasKeys, ["foreign", "google", "cf"]);
});

test("getCardDefinitions preserves requested order", () => {
  const definitions = getCardDefinitions(["cf", "domestic"]);
  assert.deepEqual(
    definitions.map((definition) => definition.key),
    ["cf", "domestic"],
  );
});

test("mounting retains the original domestic card and three overseas cards with icons", () => {
  const { document, components } = createDOMFixture();
  const container = document.createElement("div");
  const cards = components.mountResultCards(container, core.KEYS);
  const domestic = cards.get("domestic");
  const overseas = container.querySelector(".overseas-group");
  assert.ok(domestic.className.split(/\s+/).includes("domestic-card"));
  assert.equal(domestic.querySelector(".card-title").tagName, "H2");
  assert.ok(overseas);
  assert.equal(overseas.attributes["aria-labelledby"], "overseas-card-title");
  assert.equal(overseas.querySelector(".group-title").tagName, "H2");
  assert.equal(overseas.querySelector(".group-title").textContent, "海外服务");
  const list = overseas.querySelector(".result-list");
  assert.deepEqual(list.childNodes.map((card) => card.dataset.key), ["foreign", "google", "cf"]);
  assert.deepEqual(container.childNodes, [domestic, overseas]);
  for (const definition of CARD_DEFINITIONS) {
    const card = cards.get(definition.key);
    const icon = card.querySelector(".card-icon");
    assert.equal(icon.textContent, definition.icon);
    assert.equal(icon.attributes["aria-hidden"], "true");
    assert.equal(card.querySelector(".route-comparison"), null);
    if (definition.key !== "domestic") {
      assert.ok(list.childNodes.includes(card));
      assert.ok(card.className.split(/\s+/).includes("result-item"));
      assert.equal(card.querySelector(".card-title").tagName, "H3");
    }
  }
  assert.equal(container.querySelector(".ip-results"), null);
  assert.equal(container.querySelector(".connection-result"), null);
});

test("an opaque Google response retains its original message without an exit IP or visible copy control", () => {
  const { components } = createDOMFixture();
  const root = components.createResultCardElement(
    CARD_DEFINITIONS.find((definition) => definition.key === "google"),
  );
  const card = components.createResultCard({
    root,
    isValidIP: core.isValidIP,
    getLatencyTier: core.getLatencyTier,
  });
  card.render({
    status: "warn",
    ip: null,
    message: "已收到响应",
    note: "浏览器无法读取响应状态或出口 IP。",
  });
  assert.equal(root.querySelector(".ip-display").textContent, "已收到响应");
  assert.equal(root.querySelector(".card-status").textContent, "有限验证");
  assert.equal(root.querySelector(".ip-family").textContent, "");
  assert.equal(root.querySelector(".ip-family").hidden, true);
  assert.equal(root.querySelector(".copy-btn").hidden, true);
  assert.equal(root.querySelector(".ip-location").hidden, true);
  assert.equal(root.querySelector(".result-note").textContent, "浏览器无法读取响应状态或出口 IP。");
  assert.equal(root.querySelector(".route-comparison"), null);
});

test("getCardDefinitions rejects missing component metadata", () => {
  assert.throws(
    () => getCardDefinitions(["unknown"]),
    /Missing card definition: unknown/,
  );
});

test("background location updates preserve IPv6 nodes, metadata and copy focus", () => {
  const { document, root, card } = createCardFixture();
  const result = {
    ...core.createPendingResult(),
    status: "success",
    ip: "2001:db8::1",
    source: "cloudflare.com",
    latency: 120,
  };
  card.render(result);
  const ip = root.querySelector(".ip-display");
  const copy = root.querySelector(".copy-btn");
  const meta = root.querySelector(".card-meta");
  const ipNodes = [...ip.childNodes];
  const metaNodes = [...meta.childNodes];
  assert.ok(ipNodes.some((node) => node.tagName === "WBR"));
  copy.focus();
  card.renderLocation({ ...result, location: "US · Example network" });
  assert.equal(root.querySelector(".ip-location").textContent, "US · Example network");
  assert.equal(ip.textContent, "2001:db8::1");
  assert.equal(ip.childNodes.length, ipNodes.length);
  ipNodes.forEach((node, index) => assert.equal(ip.childNodes[index], node));
  metaNodes.forEach((node, index) => assert.equal(meta.childNodes[index], node));
  assert.equal(document.activeElement, copy);
  assert.equal(copy.hidden, false);
});

for (const action of ["retry", "copy"]) {
  test(`hiding a focused ${action} button transfers focus to the refresh control`, () => {
    const { document, refresh, root, card } = createCardFixture();
    card.render(
      action === "retry"
        ? { status: "error", ip: null, message: "暂时无法完成检测" }
        : { status: "success", ip: "192.0.2.1", location: "US" },
    );
    const button = root.querySelector(`.${action}-btn`);
    assert.equal(button.hidden, false);
    button.focus();
    card.render(core.createPendingResult());
    assert.equal(button.hidden, true);
    assert.equal(document.hiddenFocus.at(-1), button);
    assert.equal(document.activeElement, refresh);
    assert.equal(refresh.focusOptions.preventScroll, true);
  });
}

test("an ended detection with failures reports responses and incomplete probes accurately", () => {
  const { document, components } = createDOMFixture();
  const root = document.createElement("div");
  for (const id of [
    "summary-status", "summary-description", "summary-time",
    "detection-progress", "progress-caption",
  ]) {
    const element = document.createElement(id === "detection-progress" ? "progress" : "span");
    element.id = id;
    root.append(element);
  }
  const summary = components.createSummary(root);
  summary.render(core.summarizeResults({
    domestic: { status: "success", ip: "192.0.2.1" },
    foreign: { status: "error", ip: null },
    google: { status: "warn", ip: null },
    cf: { status: "error", ip: null },
  }));
  const progress = root.querySelector("#detection-progress");
  assert.equal(progress.value, 4);
  assert.equal(progress.max, 4);
  assert.equal(root.dataset.pending, "false");
  assert.equal(root.querySelector("#progress-caption").textContent, "2 项收到响应 · 2 项未完成");
  const status = root.querySelector("#summary-status");
  assert.equal(status.childNodes[0].textContent, "检测到 1 个出口 IP");
  const badge = status.querySelector(".badge");
  assert.ok(badge.className.split(/\s+/).includes("badge-warn"));
  assert.equal(badge.textContent, "部分失败");
});
