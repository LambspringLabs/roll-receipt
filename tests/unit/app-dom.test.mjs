/**
 * Runs the real web/bills/app.mjs (and the staged dist bundle's app.mjs) against a minimal
 * in-memory DOM so UI refusal behaviour is covered by `npm test` without a browser.
 * The Chromium suite (`npm run test:browser`) covers real rendering, print, and network.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { sha256Hex } from "../../src/sha256.mjs";
import { stageSite } from "../../scripts/stage-site.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SNAPSHOTS_DIR = path.join(REPO_ROOT, "data", "snapshots");
const SOURCE_APP = path.join(REPO_ROOT, "web", "bills", "app.mjs");

const committedManifest = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS_DIR, "manifest.json"), "utf8"));
const committedSnapshotText = fs.readFileSync(path.join(SNAPSHOTS_DIR, committedManifest.snapshot_file), "utf8");

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.listeners = {};
    this.className = "";
    this.hidden = false;
    this.value = "";
    this.title = "";
    this.ownText = "";
    const classes = new Set();
    this.classList = {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      }
    };
  }
  set textContent(v) {
    this.children = [];
    this.ownText = String(v);
  }
  get textContent() {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  append(...nodes) {
    for (const n of nodes) this.appendChild(n);
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i === -1) throw new Error("removeChild: not a child");
    this.children.splice(i, 1);
    return child;
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k.startsWith("data-")) {
      this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    }
  }
  getAttribute(k) {
    return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  dispatch(type) {
    for (const fn of this.listeners[type] ?? []) fn({ preventDefault() {} });
  }
  findAll(pred, out = []) {
    for (const c of this.children) {
      if (c instanceof FakeElement) {
        if (pred(c)) out.push(c);
        c.findAll(pred, out);
      }
    }
    return out;
  }
}

class FakeText {
  constructor(text) {
    this.textContent = String(text);
  }
}

/**
 * Load a fresh instance of an app.mjs module against a fake DOM and stubbed same-origin fetch.
 */
async function loadApp({ appPath = SOURCE_APP, manifest, snapshotText, search = "", expectedBase }) {
  const byId = new Map();
  const fetched = [];
  const document = {
    body: new FakeElement("body"),
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, new FakeElement("div"));
      return byId.get(id);
    },
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
    querySelectorAll: () => []
  };
  const window = {
    location: { href: `https://example.test/bills/${search}`, search },
    history: { replaceState() {} },
    print() {}
  };
  const saved = {
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    fetch: Object.getOwnPropertyDescriptor(globalThis, "fetch")
  };
  const fetchStub = async (url) => {
    fetched.push(String(url));
    const name = String(url).split("/").pop();
    const body = name === "manifest.json" ? JSON.stringify(manifest) : name === manifest.snapshot_file ? snapshotText : null;
    if (body === null) {
      return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
    }
    return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
  };
  Object.defineProperty(globalThis, "document", { value: document, configurable: true, writable: true });
  Object.defineProperty(globalThis, "window", { value: window, configurable: true, writable: true });
  Object.defineProperty(globalThis, "fetch", { value: fetchStub, configurable: true, writable: true });

  const restore = () => {
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  };

  // Mirror index.html: result panels start hidden, before the module's async init() runs
  for (const id of [
    "integrity-block",
    "refusal-panel",
    "receipt-panel",
    "chain-panel-wrap",
    "chain-panel",
    "chain-refusal-panel",
    "lookup-panel"
  ]) {
    document.getElementById(id).hidden = true;
  }

  try {
    loadApp.counter = (loadApp.counter ?? 0) + 1;
    await import(`${pathToFileURL(appPath).href}?instance=${loadApp.counter}`);
    const ui = {
      cusip: document.getElementById("cusip-input"),
      issue: document.getElementById("issue-input"),
      face: document.getElementById("face-input"),
      customPrice: document.getElementById("custom-price-input"),
      form: document.getElementById("roll-form"),
      refusal: document.getElementById("refusal-panel"),
      receipt: document.getElementById("receipt-panel"),
      integrity: document.getElementById("integrity-block"),
      status: document.getElementById("snapshot-status-text"),
      browseBody: document.getElementById("browse-table-body"),
      browseCount: document.getElementById("browse-count"),
      browseDate: document.getElementById("browse-date-select"),
      tabBrowse: document.getElementById("tab-browse"),
      tabChain: document.getElementById("tab-chain"),
      tabLookup: document.getElementById("tab-lookup"),
      chainPanel: document.getElementById("chain-panel"),
      chainRefusal: document.getElementById("chain-refusal-panel"),
      chainTerm: document.getElementById("chain-term-select"),
      chainYear: document.getElementById("chain-year-select"),
      chainStart: document.getElementById("chain-start-select"),
      chainFace: document.getElementById("chain-face-input"),
      chainCustomPrice: document.getElementById("chain-custom-price-input"),
      chainForm: document.getElementById("chain-form")
    };
    // init() is async: wait until it has rendered a receipt, chain, refusal, or the integrity block
    for (let i = 0; i < 500; i += 1) {
      if (
        !ui.receipt.hidden ||
        !ui.refusal.hidden ||
        !ui.integrity.hidden ||
        !ui.chainPanel.hidden ||
        !ui.chainRefusal.hidden
      ) {
        break;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(
      !ui.receipt.hidden ||
        !ui.refusal.hidden ||
        !ui.integrity.hidden ||
        !ui.chainPanel.hidden ||
        !ui.chainRefusal.hidden,
      "app.mjs init() never rendered a result"
    );
    if (expectedBase) {
      for (const url of fetched) {
        assert.ok(url.startsWith(expectedBase), `fetch "${url}" must start with "${expectedBase}"`);
        assert.equal(url.includes("../"), false, `fetch "${url}" must not escape the bundle`);
      }
    }
    const submit = ({ cusip, issue = "", face = "10000", customPrice = "" }) => {
      ui.cusip.value = cusip;
      ui.issue.value = issue;
      ui.face.value = face;
      ui.customPrice.value = customPrice;
      ui.form.dispatch("submit");
    };
    return { ui, submit, fetched, restore, document };
  } catch (err) {
    restore();
    throw err;
  }
}

function committedApp(extra = {}) {
  return loadApp({ manifest: committedManifest, snapshotText: committedSnapshotText, ...extra });
}

function assertCleanRefusal(ui, code) {
  assert.equal(ui.refusal.hidden, false, "refusal panel must be visible");
  assert.equal(ui.refusal.dataset.refusalCode, code);
  assert.equal(ui.receipt.hidden, true, "receipt panel must be hidden on refusal");
  assert.equal(ui.receipt.children.length, 0, "receipt panel must be empty on refusal");
  assert.equal(ui.receipt.textContent, "");
  assert.equal("receiptId" in ui.receipt.dataset, false, "dataset.receiptId must be cleared on refusal");
  assert.equal(/\$\d/.test(ui.refusal.textContent), false, `refusal rendered a dollar figure: ${ui.refusal.textContent}`);
  assert.ok(ui.refusal.textContent.includes("Not tax advice"));
}

test("UI: default load renders the golden receipt with a 'Copy Shareable Link' button", async () => {
  const app = await committedApp();
  try {
    assert.equal(app.ui.receipt.hidden, false);
    assert.equal(app.ui.receipt.dataset.receiptId, committedManifest.golden_verification.receipt_id);
    const copyBtn = app.ui.receipt.findAll((n) => n.getAttribute("id") === "copy-link-btn")[0];
    assert.equal(copyBtn.textContent, "Copy Shareable Link");
    assert.match(copyBtn.title, /latest verified snapshot/);
    assert.ok(copyBtn.dataset.shareUrl.includes("cusip=912797TC1"));
    assert.ok(copyBtn.dataset.shareUrl.includes("issue=2026-06-25"));
    assert.equal(app.ui.receipt.textContent.includes("Permanent"), false);
    assert.deepEqual(app.fetched, [
      "../../data/snapshots/manifest.json",
      `../../data/snapshots/${committedManifest.snapshot_file}`
    ]);
  } finally {
    app.restore();
  }
});

test("UI: dataset.receiptId is cleared whenever a refusal replaces a rendered receipt", async () => {
  const app = await committedApp();
  try {
    assert.match(app.ui.receipt.dataset.receiptId, /^[0-9a-f]{64}$/);
    for (const scenario of [
      { input: { cusip: "912797TC1", issue: "2026-06-25", face: "150" }, code: "FACE_NOT_MULTIPLE_OF_100" },
      { input: { cusip: "912797TC1" }, code: "AMBIGUOUS_PURCHASE_AUCTION" },
      { input: { cusip: "912797tc1", issue: "2026-06-25" }, code: "CUSIP_CHECK_DIGIT" }
    ]) {
      // Render a receipt first so there is a stale receiptId to clear
      app.submit({ cusip: "912797TC1", issue: "2026-06-25" });
      assert.match(app.ui.receipt.dataset.receiptId, /^[0-9a-f]{64}$/);
      app.submit(scenario.input);
      assertCleanRefusal(app.ui, scenario.code);
    }
    // A later receipt sets it again
    app.submit({ cusip: "912797TC1", issue: "2026-06-25" });
    assert.equal(app.ui.receipt.dataset.receiptId, committedManifest.golden_verification.receipt_id);
    assert.equal("refusalCode" in app.ui.refusal.dataset, false);
  } finally {
    app.restore();
  }
});

test("UI: a singleton reopening with no issue date renders a clean refusal with date guidance and no dollar figures", async () => {
  const pinnedFile = "auctions-2026-12-26.json";
  const pinnedText = fs.readFileSync(path.join(SNAPSHOTS_DIR, pinnedFile), "utf8");
  const pinnedManifest = {
    ...committedManifest,
    snapshot_date: "2026-12-26",
    snapshot_file: pinnedFile,
    sha256: "b8c041eb538420ec8d9b67075de177cf63c4a19d8203f6a85d2fa932f2529b63"
  };
  const app = await loadApp({
    manifest: pinnedManifest,
    snapshotText: pinnedText,
    search: "?cusip=912797RR0&face=10000"
  });
  try {
    assertCleanRefusal(app.ui, "AMBIGUOUS_PURCHASE_AUCTION");
    const text = app.ui.refusal.textContent;
    assert.match(text, /exact purchase issue date/);
    assert.match(text, /2025-11-04/);
    assert.match(text, /Purchase Issue Date field/);

    const note = app.ui.refusal.findAll((n) => n.getAttribute("data-field") === "coverage_note");
    assert.equal(note.length, 1);
    assert.match(note[0].textContent, /may predate this snapshot \(it covers issue dates from 2025-11-01\)/);
    assert.match(note[0].textContent, /do not choose a different date/);

    const buttons = app.ui.refusal.findAll((n) => n.getAttribute("data-pick-issue") !== null);
    assert.equal(buttons.length, 1, "exactly the one snapshot auction is offered");
    assert.equal(buttons[0].getAttribute("data-pick-issue"), "2025-11-04");
    assert.match(buttons[0].textContent, /Reopening/);

    // A purchase date outside the snapshot never falls back to the listed auction
    app.submit({ cusip: "912797RR0", issue: "2025-08-05" });
    assertCleanRefusal(app.ui, "CUSIP_NOT_IN_SNAPSHOT");

    // Explicitly confirming the listed auction builds the receipt for exactly that issue date
    app.submit({ cusip: "912797RR0" });
    const pick = app.ui.refusal.findAll((n) => n.getAttribute("data-pick-issue") !== null)[0];
    pick.dispatch("click");
    assert.equal(app.ui.receipt.hidden, false);
    assert.equal(app.ui.issue.value, "2025-11-04");
    assert.match(app.ui.receipt.textContent, /912797RR0 to 912797RZ2/);
  } finally {
    app.restore();
  }
});

test("UI: the live committed snapshot's singleton reopening (912797MR5) also refuses cleanly", async () => {
  const app = await committedApp({ search: "?cusip=912797MR5&face=10000" });
  try {
    assertCleanRefusal(app.ui, "AMBIGUOUS_PURCHASE_AUCTION");
    assert.equal(app.ui.refusal.findAll((n) => n.getAttribute("data-pick-issue") !== null).length, 1);
    assert.equal(app.ui.refusal.findAll((n) => n.getAttribute("data-field") === "coverage_note").length, 1);
  } finally {
    app.restore();
  }
});

test("UI: a multi-auction CUSIP whose original issue is in the snapshot shows the picker without a coverage note", async () => {
  const app = await committedApp({ search: "?cusip=912797TC1&face=10000" });
  try {
    assertCleanRefusal(app.ui, "AMBIGUOUS_PURCHASE_AUCTION");
    assert.ok(app.ui.refusal.findAll((n) => n.getAttribute("data-pick-issue") !== null).length >= 4);
    assert.equal(app.ui.refusal.findAll((n) => n.getAttribute("data-field") === "coverage_note").length, 0);
  } finally {
    app.restore();
  }
});

test("UI: a single reopening:false row still auto-selects with no issue date", async () => {
  const row = (overrides) => ({
    cusip: "912796BB4",
    security_type: "Bill",
    security_term: "4-Week",
    term_weeks: 4,
    auction_date: "2026-03-05",
    issue_date: "2026-03-10",
    maturity_date: "2026-04-07",
    price_per100: "99.700000",
    reopening: false,
    is_cmb: false,
    pdf_results_filename: "R_20260305_1.pdf",
    pdf_announcement_filename: null,
    source: "synthetic",
    ...overrides
  });
  const snapshotText = JSON.stringify({
    schema_version: "treasury-bills-snapshot/v1",
    snapshot_date: "2026-12-27",
    rows: [
      row({}),
      row({
        cusip: "912796CC1",
        auction_date: "2026-04-02",
        issue_date: "2026-04-07",
        maturity_date: "2026-05-05",
        price_per100: "99.690000",
        pdf_results_filename: "R_20260402_1.pdf"
      })
    ]
  });
  const manifest = { snapshot_date: "2026-12-27", snapshot_file: "auctions-2026-12-27.json", sha256: sha256Hex(snapshotText) };
  const app = await loadApp({ manifest, snapshotText, search: "?cusip=912796BB4&face=10000" });
  try {
    assert.equal(app.ui.refusal.hidden, true);
    assert.equal(app.ui.receipt.hidden, false);
    assert.match(app.ui.receipt.dataset.receiptId, /^[0-9a-f]{64}$/);
    assert.match(app.ui.receipt.textContent, /912796BB4 to 912796CC1/);
    assert.match(app.ui.receipt.textContent, /\$9,970\.00/);
  } finally {
    app.restore();
  }
});

test("UI: the staged build:site bundle's app.mjs loads ./data/snapshots/auctions-current.json and renders the golden receipt", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "roll-receipt-app-"));
  const outDir = path.join(tmp, "bills");
  try {
    stageSite({ outDir });
    const stagedManifest = JSON.parse(
      fs.readFileSync(path.join(outDir, "data", "snapshots", "manifest.json"), "utf8")
    );
    const stagedSnapshotText = fs.readFileSync(
      path.join(outDir, "data", "snapshots", "auctions-current.json"),
      "utf8"
    );
    assert.equal(stagedManifest.snapshot_file, "auctions-current.json");
    const app = await loadApp({
      appPath: path.join(outDir, "app.mjs"),
      manifest: stagedManifest,
      snapshotText: stagedSnapshotText,
      expectedBase: "./data/snapshots/"
    });
    try {
      assert.equal(app.ui.receipt.hidden, false);
      assert.equal(app.ui.receipt.dataset.receiptId, stagedManifest.golden_verification.receipt_id);
      assert.deepEqual(app.fetched, [
        "./data/snapshots/manifest.json",
        "./data/snapshots/auctions-current.json"
      ]);
      app.submit({ cusip: "912797MR5" });
      assertCleanRefusal(app.ui, "AMBIGUOUS_PURCHASE_AUCTION");
    } finally {
      app.restore();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("UI v2: default Browse mode renders rollover table + golden receipt with yields and zero inline styles", async () => {
  const app = await committedApp();
  try {
    assert.equal(app.ui.browseBody.children.length, 12, "initial Browse page shows 12 rows");
    assert.match(app.ui.browseCount.textContent, /Showing 12 of \d+ verified rollovers/);
    assert.equal(app.ui.receipt.hidden, false);

    const yieldDelta = app.ui.receipt.findAll((n) => n.getAttribute("data-field") === "yield_delta")[0];
    assert.equal(yieldDelta.textContent, "+69.9 bps");
    assert.match(app.ui.receipt.textContent, /3\.970% APY/);
    assert.match(app.ui.receipt.textContent, /4\.669% APY/);
    assert.match(app.ui.receipt.textContent, /3\.840% disc/);
    assert.match(app.ui.receipt.textContent, /4\.500% disc/);

    // Clicking the first Browse row renders its verified receipt
    const firstRow = app.ui.browseBody.children[0];
    const [pickedCusip, pickedIssue] = firstRow.dataset.pairKey.split("|");
    firstRow.dispatch("click");
    assert.equal(app.ui.cusip.value, pickedCusip);
    assert.equal(app.ui.issue.value, pickedIssue);
    assert.equal(app.ui.receipt.hidden, false);
    assert.match(app.ui.receipt.textContent, new RegExp(pickedCusip));

    // Strict CSP check: zero inline style attributes rendered in receipt or browse DOM
    const styledNodes = [
      ...app.ui.receipt.findAll((n) => n.getAttribute("style") !== null),
      ...app.ui.browseBody.findAll((n) => n.getAttribute("style") !== null)
    ];
    assert.equal(styledNodes.length, 0, "rendered DOM must contain zero inline style attributes");
  } finally {
    app.restore();
  }
});

test("UI v2: Full-Year Chain mode renders 2026 1099-INT KPIs, Telescoping Identity, hop inspection, and clean refusals", async () => {
  const app = await committedApp({ search: "?mode=chain&term=13&face=10000&year=2026" });
  try {
    assert.equal(app.ui.chainPanel.hidden, false);
    assert.match(app.ui.chainPanel.dataset.chainId, /^[0-9a-f]{64}$/);
    const status = app.ui.chainPanel.findAll((n) => n.getAttribute("data-field") === "telescoping_status")[0];
    assert.equal(status.textContent, "Exact Cent Match");
    const eq = app.ui.chainPanel.findAll((n) => n.getAttribute("data-field") === "telescoping_equation")[0];
    assert.match(eq.textContent, /Total cash \(\$[\d,.]+\) - Total interest \(\$[\d,.]+\) = First cost/);
    assert.equal(app.ui.receipt.hidden, true, "chain load starts without a hop receipt open");

    // Clicking hop 1 opens that hop's verified single-roll receipt below
    const hopRows = app.ui.chainPanel.findAll((n) => n.getAttribute("data-hop-number") !== null);
    assert.ok(hopRows.length >= 4, `expected >=4 13-week hops in 2026, got ${hopRows.length}`);
    hopRows[0].dispatch("click");
    assert.equal(app.ui.receipt.hidden, false);
    assert.match(app.ui.receipt.dataset.receiptId, /^[0-9a-f]{64}$/);

    // Invalid custom first price in chain mode refuses cleanly with zero dollar figures
    app.ui.chainCustomPrice.value = "100.000000";
    app.ui.chainForm.dispatch("submit");
    assert.equal(app.ui.chainPanel.hidden, true);
    assert.equal(app.ui.chainRefusal.hidden, false);
    assert.equal(app.ui.chainRefusal.dataset.refusalCode, "CUSTOM_PRICE_INVALID");
    assert.equal(/\$\d/.test(app.ui.chainRefusal.textContent), false);
  } finally {
    app.restore();
  }
});

test("UI v2: 52-week rollover and custom purchase price override badge + official price display + refusal", async () => {
  const app = await committedApp({ search: "?cusip=912797TC1&issue=2025-12-26&face=10000" });
  try {
    assert.equal(app.ui.receipt.hidden, false);
    assert.match(app.ui.receipt.textContent, /912797TC1 to 912797XL6/);
    assert.equal(
      app.ui.receipt.findAll((n) => n.getAttribute("data-field") === "cash_remaining")[0].textContent,
      "$456.52"
    );
    assert.equal(
      app.ui.receipt.findAll((n) => n.getAttribute("data-field") === "yield_delta")[0].textContent,
      "+122.4 bps"
    );

    // Custom secondary-market purchase price displays unverified badge alongside official auction price
    app.submit({ cusip: "912797TC1", issue: "2026-06-25", face: "10000", customPrice: "98.125" });
    assert.equal(app.ui.receipt.hidden, false);
    const badge = app.ui.receipt.findAll((n) => n.getAttribute("data-field") === "custom_price_badge")[0];
    assert.equal(badge.textContent, "Custom Purchase Price (Unverified)");
    const official = app.ui.receipt.findAll((n) => n.getAttribute("data-field") === "official_old_price")[0];
    assert.equal(official.textContent, "Official: $98.058667");

    // Hostile custom price refuses with CUSTOM_PRICE_INVALID and zero dollar figures
    app.submit({ cusip: "912797TC1", issue: "2026-06-25", face: "10000", customPrice: "100.5" });
    assertCleanRefusal(app.ui, "CUSTOM_PRICE_INVALID");
  } finally {
    app.restore();
  }
});
