import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import { computeRollReceipt } from "../../src/pair.mjs";
import { STAGED_SNAPSHOT_FILE, stageSite } from "../../scripts/stage-site.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const STRICT_CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png"
};

function findExistingChromiumExecutable() {
  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const msPlaywright = path.join(localAppData, "ms-playwright");
    if (fs.existsSync(msPlaywright)) {
      const dirs = fs.readdirSync(msPlaywright).sort().reverse();
      for (const dir of dirs) {
        for (const rel of [
          path.join(dir, "chrome-win64", "chrome.exe"),
          path.join(dir, "chrome-win", "chrome.exe"),
          path.join(dir, "chrome-headless-shell-win64", "chrome-headless-shell.exe")
        ]) {
          const full = path.join(msPlaywright, rel);
          if (fs.existsSync(full)) {
            candidates.push(full);
          }
        }
      }
    }
  }
  const homeCache = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(homeCache)) {
    for (const dir of fs.readdirSync(homeCache).sort().reverse()) {
      for (const rel of [
        path.join(dir, "chrome-linux", "chrome"),
        path.join(dir, "chrome-headless-shell-linux64", "chrome-headless-shell")
      ]) {
        const full = path.join(homeCache, rel);
        if (fs.existsSync(full)) {
          candidates.push(full);
        }
      }
    }
  }
  return candidates[0] ?? null;
}

export async function launchChromium() {
  try {
    return await chromium.launch({ headless: true });
  } catch (err) {
    const fallback = findExistingChromiumExecutable();
    if (!fallback) {
      throw err;
    }
    return await chromium.launch({ headless: true, executablePath: fallback });
  }
}

export function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url, "http://127.0.0.1");
      let relPath = decodeURIComponent(urlObj.pathname);
      if (relPath.endsWith("/")) {
        relPath += "index.html";
      }
      const resolved = path.resolve(rootDir, "." + relPath);
      if (!resolved.startsWith(rootDir) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }
      const ext = path.extname(resolved).toLowerCase();
      const headers = {
        "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
        "X-Content-Type-Options": "nosniff"
      };
      if (ext === ".html") {
        headers["Content-Security-Policy"] = STRICT_CSP;
      }
      res.writeHead(200, headers);
      fs.createReadStream(resolved).pipe(res);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

/**
 * Pure-Node PDF page counter and per-font ToUnicode-aware text extractor for Chromium-generated PDFs.
 * Zero external dependencies.
 */
function inspectChromiumPdf(pdfBuffer) {
  const latin = pdfBuffer.toString("latin1");

  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g) ?? [];
  const pageCount = pageMatches.length;

  const objects = new Map();
  const objRe = /(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g;
  let objMatch;
  while ((objMatch = objRe.exec(latin)) !== null) {
    const objNum = parseInt(objMatch[1], 10);
    const body = objMatch[2];
    const objStartOffset = objMatch.index + objMatch[0].indexOf(body);
    let streamText = null;
    const streamPos = body.indexOf("stream");
    if (streamPos !== -1) {
      let sStart = streamPos + 6;
      if (body[sStart] === "\r" && body[sStart + 1] === "\n") sStart += 2;
      else if (body[sStart] === "\n") sStart += 1;
      const sEnd = body.indexOf("endstream", sStart);
      if (sEnd !== -1) {
        const rawSlice = pdfBuffer.subarray(objStartOffset + sStart, objStartOffset + sEnd);
        try {
          streamText = zlib.inflateSync(rawSlice).toString("latin1");
        } catch {
          streamText = rawSlice.toString("latin1");
        }
      }
    }
    objects.set(objNum, { body, streamText });
  }

  function parseCMap(cmapText) {
    const map = new Map();
    if (!cmapText || !cmapText.includes("begincmap")) return map;
    for (const block of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        const src = pair[1].toUpperCase();
        const dstHex = pair[2];
        let str = "";
        for (let i = 0; i < dstHex.length; i += 4) {
          str += String.fromCharCode(parseInt(dstHex.slice(i, i + 4), 16));
        }
        map.set(src, str);
      }
    }
    for (const block of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      const bfrangeText = block[1];
      for (const entry of bfrangeText.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        const startCode = parseInt(entry[1], 16);
        const endCode = parseInt(entry[2], 16);
        let dstCode = parseInt(entry[3], 16);
        const width = entry[1].length;
        for (let c = startCode; c <= endCode; c += 1) {
          const key = c.toString(16).toUpperCase().padStart(width, "0");
          map.set(key, String.fromCharCode(dstCode));
          dstCode += 1;
        }
      }
      for (const entry of bfrangeText.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g)) {
        const startCode = parseInt(entry[1], 16);
        const width = entry[1].length;
        const dstCodes = Array.from(entry[3].matchAll(/<([0-9A-Fa-f]+)>/g), (m) => m[1]);
        for (let idx = 0; idx < dstCodes.length; idx += 1) {
          const key = (startCode + idx).toString(16).toUpperCase().padStart(width, "0");
          const dstHex = dstCodes[idx];
          let str = "";
          for (let i = 0; i < dstHex.length; i += 4) {
            str += String.fromCharCode(parseInt(dstHex.slice(i, i + 4), 16));
          }
          map.set(key, str);
        }
      }
    }
    return map;
  }

  const fontMaps = new Map();
  for (const { body } of objects.values()) {
    const fontBlockMatch = /\/Font\s*<<([\s\S]*?)>>/.exec(body);
    if (!fontBlockMatch) continue;
    for (const ref of fontBlockMatch[1].matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) {
      const fontName = ref[1];
      const fontObjNum = parseInt(ref[2], 10);
      const fontObj = objects.get(fontObjNum);
      if (!fontObj) continue;
      const toUniMatch = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(fontObj.body);
      if (!toUniMatch) continue;
      const cmapObj = objects.get(parseInt(toUniMatch[1], 10));
      if (cmapObj && cmapObj.streamText) {
        fontMaps.set(fontName, parseCMap(cmapObj.streamText));
      }
    }
  }

  const extractedChunks = [];
  for (const { streamText } of objects.values()) {
    if (!streamText || !streamText.includes("BT") || !streamText.includes("ET")) continue;
    let activeMap = null;
    for (const bt of streamText.matchAll(/BT([\s\S]*?)ET/g)) {
      const body = bt[1];
      let lineBuf = "";
      const opRe = /(\/(F\d+)\s+[\d.]+\s+Tf|\[[\s\S]*?\]\s*TJ|<[0-9A-Fa-f]+>\s*Tj|\((?:\\.|[^\\)])*\)\s*Tj)/g;
      for (const op of body.matchAll(opRe)) {
        const token = op[1];
        if (op[2]) {
          activeMap = fontMaps.get(op[2]) ?? null;
          continue;
        }
        if (token.endsWith("TJ") || token.endsWith("Tj")) {
          for (const hexMatch of token.matchAll(/<([0-9A-Fa-f]+)>/g)) {
            const hex = hexMatch[1].toUpperCase();
            if (activeMap && activeMap.size > 0) {
              const step = hex.length % 4 === 0 ? 4 : 2;
              for (let i = 0; i < hex.length; i += step) {
                const code = hex.slice(i, i + step);
                lineBuf += activeMap.get(code) ?? "";
              }
            }
          }
          for (const litMatch of token.matchAll(/\(((?:\\.|[^\\)])*)\)/g)) {
            lineBuf += litMatch[1].replace(/\\([()\\])/g, "$1");
          }
        }
      }
      if (lineBuf.trim().length > 0) {
        extractedChunks.push(lineBuf);
      }
    }
  }

  return {
    pageCount,
    extractedText: extractedChunks.join("\n")
  };
}

export async function runBrowserSuite() {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "data", "snapshots", "manifest.json"), "utf8")
  );
  const loadedSnapshot = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "data", "snapshots", manifest.snapshot_file), "utf8")
  );
  const pendingRepl = loadedSnapshot.rows.find(
    (r) => !r.is_cmb && r.term_weeks !== null && r.price_per100 === null
  );
  const livePendingOld = pendingRepl
    ? loadedSnapshot.rows.find(
        (old) =>
          !old.is_cmb &&
          old.term_weeks === pendingRepl.term_weeks &&
          old.maturity_date === pendingRepl.issue_date &&
          old.price_per100 !== null
      )
    : null;
  const { server, origin } = await startStaticServer(REPO_ROOT);
  const browser = await launchChromium();
  let passed = 0;

  try {
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();

    const externalRequests = [];
    const failedResponses = [];
    const pageErrors = [];
    const cspErrors = [];

    page.on("request", (req) => {
      const reqUrl = req.url();
      if (!reqUrl.startsWith(origin) && !reqUrl.startsWith("data:") && !reqUrl.startsWith("blob:")) {
        externalRequests.push(reqUrl);
      }
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        failedResponses.push(`${res.status()} ${res.url()}`);
      }
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error" && /Content Security Policy|CSP/i.test(msg.text())) {
        cspErrors.push(msg.text());
      }
    });

    // 1. Default Mode 1 (Browse Rollovers) + Featured Golden Receipt + Strict CSP + Zero External Requests
    await page.goto(`${origin}/web/bills/`, { waitUntil: "networkidle" });
    await page.waitForSelector("#receipt-panel:not([hidden])");
    await page.waitForSelector("#browse-table-body tr");

    assert.deepEqual(externalRequests, [], `Unexpected external requests: ${externalRequests.join(", ")}`);
    assert.deepEqual(failedResponses, [], `Unexpected HTTP errors: ${failedResponses.join(", ")}`);
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(", ")}`);
    assert.deepEqual(cspErrors, [], `CSP violations detected: ${cspErrors.join(", ")}`);

    // Browse table shows 12 initial rows and supports term filtering + row click -> receipt
    assert.equal(await page.locator("#browse-table-body tr").count(), 12);
    assert.equal(await page.getAttribute("#tab-browse", "aria-selected"), "true");

    // Pre-loaded golden receipt includes exact amounts + APY/discount rates + signed bps delta
    assert.equal(await page.textContent('[data-field="cost_old"]'), "$9,805.87");
    assert.equal(await page.textContent('[data-field="cost_new"]'), "$9,772.50");
    assert.equal(await page.textContent('[data-field="interest_earned"]'), "$194.13");
    assert.equal(await page.textContent('[data-field="cash_remaining"]'), "$227.50");
    assert.equal(await page.textContent('[data-field="replacement_delta"]'), "+$33.37");
    assert.equal(await page.textContent('[data-field="yield_delta"]'), "+69.9 bps");
    assert.equal(await page.textContent('[data-field="snapshot_sha256"]'), manifest.sha256);

    const receiptText = await page.textContent("#receipt-panel");
    assert.ok(receiptText.includes("912797TC1"));
    assert.ok(receiptText.includes("912797XN2"));
    assert.ok(receiptText.includes("3.970% APY"));
    assert.ok(receiptText.includes("4.669% APY"));
    assert.ok(receiptText.includes("3.840% disc"));
    assert.ok(receiptText.includes("4.500% disc"));
    assert.ok(receiptText.includes("Not tax advice"));

    // Filter Browse table to 52-Week, verify all rows are 52-Week, click first row and verify URL + receipt update
    await page.click('[data-term-filter="52"]');
    const count52 = await page.locator("#browse-table-body tr").count();
    assert.ok(count52 >= 10 && count52 <= 12, `Expected 10..12 initial 52-Week rows, got ${count52}`);
    const first52Pair = await page.getAttribute("#browse-table-body tr:first-child", "data-pair-key");
    await page.click("#browse-table-body tr:first-child");
    assert.ok(page.url().includes(`cusip=${first52Pair.split("|")[0]}`));
    assert.equal(await page.textContent('[data-field="cash_remaining"]'), "$456.52");
    assert.equal(await page.textContent('[data-field="yield_delta"]'), "+122.4 bps");

    // Reset filter to All, switch to Lookup tab, test dirty edit invariant on Copy Shareable Link
    await page.click('[data-term-filter="all"]');
    await page.click("#tab-lookup");
    await page.fill("#cusip-input", "912797TC1");
    await page.fill("#issue-input", "2026-06-25");
    await page.fill("#face-input", "10000");
    await page.click("#compute-btn");
    await page.waitForSelector("#receipt-panel:not([hidden])");

    await page.fill("#face-input", "99900");
    const shareUrlAttr = await page.getAttribute("#copy-link-btn", "data-share-url");
    assert.ok(
      shareUrlAttr.includes("face=10000"),
      `Copy Shareable Link must use rendered receipt face (10000), got: ${shareUrlAttr}`
    );
    await page.fill("#face-input", "10000");
    assert.equal((await page.textContent("#copy-link-btn")).trim(), "Copy Shareable Link");

    passed += 1;
    console.log("[BROWSER PASS] 1. Browse mode, 52-week row click, golden receipt yields, and strict CSP verified");

    // 2. Interactive forced purchase-auction picker on reopening + zero dollar figures on refusal
    await page.fill("#cusip-input", "912797TC1");
    await page.fill("#issue-input", "");
    await page.fill("#face-input", "10000");
    await page.click("#compute-btn");
    await page.waitForSelector('#refusal-panel[data-refusal-code="AMBIGUOUS_PURCHASE_AUCTION"]');

    const refusalTextReopen = await page.textContent("#refusal-panel");
    const hiddenReceiptText = await page.textContent("#receipt-panel");
    assert.equal(/\$\d/.test(refusalTextReopen), false, "Refusal panel must render zero dollar figures");
    assert.equal(hiddenReceiptText.trim(), "", "Receipt panel must be empty on refusal");
    assert.ok(refusalTextReopen.includes(manifest.sha256), "Refusal panel must retain snapshot SHA-256");
    assert.ok(refusalTextReopen.includes("Not tax advice"), "Refusal panel must retain disclaimer");

    const pickerCount = await page.locator("#purchase-auction-picker button").count();
    assert.ok(pickerCount >= 4, `Expected >=4 reopening picker buttons, got ${pickerCount}`);

    await page.click('[data-pick-issue="2026-06-25"]');
    await page.waitForSelector("#receipt-panel:not([hidden])");
    assert.equal(await page.textContent('[data-field="cash_remaining"]'), "$227.50");
    passed += 1;
    console.log("[BROWSER PASS] 2. Reopening picker refuses with zero dollars then resolves on selection");

    // 3. Hostile inputs, custom purchase price override + badge, and refusal codes (zero dollars)
    const refusalScenarios = [
      { cusip: "912797tc1", issue: "2026-06-25", face: "10000", custom: "", expected: "CUSIP_CHECK_DIGIT" },
      { cusip: "912797TC1", issue: "2026-06-25", face: "150", custom: "", expected: "FACE_NOT_MULTIPLE_OF_100" },
      { cusip: "912797TC1", issue: "2026-06-25", face: "$150.5", custom: "", expected: "FACE_NOT_MULTIPLE_OF_100" },
      { cusip: "912797VA2", issue: "2026-11-24", face: "10000", custom: "", expected: "CMB_EXCLUDED" },
      { cusip: "912797TC1", issue: "2026-06-25", face: "10000", custom: "100.000000", expected: "CUSTOM_PRICE_INVALID" }
    ];
    if (livePendingOld) {
      refusalScenarios.push({
        cusip: livePendingOld.cusip,
        issue: livePendingOld.issue_date,
        face: "10000",
        custom: "",
        expected: "PRICE_PENDING"
      });
    }
    // Open collapsible custom price section once so #custom-price-input is visible
    await page.click("#custom-price-details summary");
    for (const s of refusalScenarios) {
      await page.fill("#cusip-input", s.cusip);
      await page.fill("#issue-input", s.issue);
      await page.fill("#face-input", s.face);
      await page.fill("#custom-price-input", s.custom);
      await page.click("#compute-btn");
      await page.waitForSelector(`#refusal-panel[data-refusal-code="${s.expected}"]`);
      const refText = await page.textContent("#refusal-panel");
      const recText = await page.textContent("#receipt-panel");
      assert.equal(/\$\d/.test(refText), false, `Refusal ${s.expected} rendered dollar amount: ${refText}`);
      assert.equal(recText.trim(), "", `Receipt panel not empty on refusal ${s.expected}`);
    }

    // Valid secondary-market custom purchase price shows unverified badge + official auction price
    await page.fill("#cusip-input", "912797TC1");
    await page.fill("#issue-input", "2026-06-25");
    await page.fill("#face-input", "10000");
    await page.fill("#custom-price-input", "98.125");
    await page.click("#compute-btn");
    await page.waitForSelector('[data-field="custom_price_badge"]');
    assert.equal(await page.textContent('[data-field="custom_price_badge"]'), "Custom Purchase Price (Unverified)");
    assert.equal(await page.textContent('[data-field="official_old_price"]'), "Official: $98.058667");
    assert.equal(await page.textContent('[data-field="effective_old_price"]'), "$98.125000");
    const customReceiptId = await page.getAttribute("#receipt-panel", "data-receipt-id");
    assert.notEqual(customReceiptId, manifest.golden_verification.receipt_id);
    await page.click("#custom-price-clear");
    await page.waitForSelector("#receipt-panel:not([hidden])");
    assert.equal(await page.locator('[data-field="custom_price_badge"]').count(), 0);
    passed += 1;
    console.log("[BROWSER PASS] 3. Refusals (incl. CUSTOM_PRICE_INVALID & PRICE_PENDING) + custom secondary-market badge verified");

    // 4. Mode 2: Full-Year Auto-Roll Chain (1099-INT Box 3), Telescoping Identity, CSV Download & Hop Inspection
    await page.click("#tab-chain");
    await page.waitForSelector("#chain-panel:not([hidden])");
    assert.equal(await page.textContent('[data-field="telescoping_status"]'), "Exact Cent Match");
    assert.match(await page.textContent('[data-field="telescoping_equation"]'), /Total cash \(\$[\d,.]+\) - Total interest/);
    const hopCount13 = await page.locator("tr[data-hop-number]").count();
    assert.ok(hopCount13 >= 4, `Expected >=4 13-week hops in 2026, got ${hopCount13}`);

    // Switch to 4-Week 2026 chain (~13 rolls) and download CSV via Blob under strict CSP
    await page.selectOption("#chain-term-select", "4");
    await page.waitForSelector("#chain-panel:not([hidden])");
    const hopCount4 = await page.locator("tr[data-hop-number]").count();
    assert.ok(hopCount4 >= 12, `Expected >=12 4-week hops in 2026, got ${hopCount4}`);
    const chainShare = await page.getAttribute("#chain-copy-btn", "data-share-url");
    assert.ok(chainShare.includes("mode=chain") && chainShare.includes("term=4") && chainShare.includes("year=2026"));

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.click("#chain-csv-btn")
    ]);
    assert.match(download.suggestedFilename(), /^lambspring-tbill-chain-4w-2026-\d{4}-\d{2}-\d{2}\.csv$/);
    const csvPath = await download.path();
    const csvContent = fs.readFileSync(csvPath, "utf8");
    const csvLines = csvContent.trim().split(/\r?\n/);
    assert.equal(csvLines.length, hopCount4 + 1, "CSV line count must equal header + hops");
    assert.ok(csvLines[0].startsWith("hop_number,tax_year,settlement_date,"));
    assert.equal(csvContent.includes("$"), false, "CSV numeric fields must not contain $ symbols");

    // Click hop 1 to inspect its verified single-roll receipt below
    await page.click('tr[data-hop-number="1"]');
    await page.waitForSelector("#receipt-panel:not([hidden])");
    assert.match(await page.getAttribute("#receipt-panel", "data-receipt-id"), /^[0-9a-f]{64}$/);

    // Verify early stop-reason banner on full-history chain (hits PRICE_PENDING or NO_REPLACEMENT)
    await page.selectOption("#chain-year-select", "all");
    await page.waitForSelector(".stop-reason-banner[data-stop-reason]");
    const stopCode = await page.getAttribute(".stop-reason-banner", "data-stop-reason");
    assert.ok(["PRICE_PENDING", "NO_REPLACEMENT"].includes(stopCode), `Unexpected stop code: ${stopCode}`);

    // Direct ?mode=chain deep link loads directly into Chain mode
    await page.goto(`${origin}/web/bills/?mode=chain&term=26&face=25000&year=2026`, { waitUntil: "networkidle" });
    await page.waitForSelector("#chain-panel:not([hidden])");
    assert.equal(await page.getAttribute("#tab-chain", "aria-selected"), "true");
    assert.ok((await page.textContent(".chain-subtitle")).includes("$25,000.00 face"));
    passed += 1;
    console.log("[BROWSER PASS] 4. Full-Year Chain (1099-INT), Telescoping Identity, Blob CSV download, hop inspection & deep link verified");

    // 5. Real Chromium page.pdf() + Letter-width print layout + WCAG >= 17:1 contrast audit
    await page.goto(`${origin}/web/bills/?cusip=912797TC1&issue=2026-06-25&face=10000`, { waitUntil: "networkidle" });
    await page.waitForSelector("#receipt-panel:not([hidden])");

    await page.setViewportSize({ width: 739, height: 1000 });
    await page.emulateMedia({ media: "print" });

    const printAudit = await page.evaluate(() => {
      function parseRgb(str) {
        const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(str);
        if (!m) return null;
        return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
      }
      function effectiveBg(node) {
        let cur = node;
        while (cur) {
          const bg = parseRgb(getComputedStyle(cur).backgroundColor);
          if (bg && bg.a > 0.05) return bg;
          cur = cur.parentElement;
        }
        return { r: 255, g: 255, b: 255, a: 1 };
      }
      function relLum({ r, g, b }) {
        const ch = [r, g, b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
      }
      function contrast(fg, bg) {
        const l1 = relLum(fg);
        const l2 = relLum(bg);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }

      const selectorsToAudit = [
        '[data-field="interest_earned"]',
        '[data-field="cash_remaining"]',
        '[data-field="replacement_delta"]',
        '[data-field="yield_delta"]',
        '[data-field="receipt_id"]',
        '[data-field="snapshot_sha256"]',
        'table.legs-table th',
        '.identity-equation',
        '.disclaimer-bar',
        '.pdf-url-print'
      ];
      const contrasts = {};
      for (const sel of selectorsToAudit) {
        const node = document.querySelector(sel);
        const fg = parseRgb(getComputedStyle(node).color);
        const bg = effectiveBg(node);
        contrasts[sel] = Number(contrast(fg, bg).toFixed(2));
      }

      const cusipLineCounts = Array.from(document.querySelectorAll("td.col-cusip")).map((td) => {
        const range = document.createRange();
        range.selectNodeContents(td);
        return { text: td.textContent.trim(), rects: range.getClientRects().length };
      });

      const tableWrap = document.querySelector(".legs-table-wrap");
      const table = document.querySelector("table.legs-table");
      const tableOverflowPx = table.getBoundingClientRect().right - tableWrap.getBoundingClientRect().right;
      const controlsDisplay = getComputedStyle(document.querySelector(".controls-card")).display;
      const tabsDisplay = getComputedStyle(document.querySelector(".mode-tabs")).display;

      return { contrasts, cusipLineCounts, tableOverflowPx, controlsDisplay, tabsDisplay };
    });

    assert.equal(printAudit.controlsDisplay, "none", "Controls must be hidden in print mode");
    assert.equal(printAudit.tabsDisplay, "none", "Mode tabs must be hidden in print mode");
    assert.ok(
      printAudit.tableOverflowPx <= 2,
      `Legs table overflows print container by ${printAudit.tableOverflowPx}px`
    );
    for (const c of printAudit.cusipLineCounts) {
      assert.equal(c.rects, 1, `CUSIP ${c.text} split across ${c.rects} lines in print layout`);
    }
    const minContrast = Math.min(...Object.values(printAudit.contrasts));
    for (const [sel, ratio] of Object.entries(printAudit.contrasts)) {
      assert.ok(ratio >= 17, `Print contrast ratio for ${sel} is ${ratio}:1 (minimum 17:1)`);
    }

    const pdfBuf = await page.pdf({ format: "Letter", printBackground: true });
    const pdfInfo = inspectChromiumPdf(pdfBuf);
    assert.equal(pdfInfo.pageCount, 1, `Printed PDF must be exactly 1 page, got ${pdfInfo.pageCount} pages`);

    const compactPdfText = pdfInfo.extractedText.replace(/\s+/g, " ");
    const requiredPdfSubstrings = [
      "912797TC1",
      "912797XN2",
      "$9,805.87",
      "$9,772.50",
      "$194.13",
      "$227.50",
      "+$33.37",
      "+69.9 bps",
      "3.970%",
      "4.669%",
      manifest.sha256,
      manifest.golden_verification.receipt_id,
      "https://fiscaldata.treasury.gov/static-data/published-reports/auctions-query/results/R_20260622_1.pdf",
      "https://fiscaldata.treasury.gov/static-data/published-reports/auctions-query/results/R_20261221_2.pdf",
      "Not tax advice"
    ];
    for (const needle of requiredPdfSubstrings) {
      assert.ok(
        compactPdfText.includes(needle),
        `Generated 1-page PDF text missing intact substring "${needle}". Extracted: ${compactPdfText.slice(0, 900)}`
      );
    }

    await page.emulateMedia({ media: "screen" });
    await page.setViewportSize({ width: 1280, height: 900 });
    passed += 1;
    console.log(
      `[BROWSER PASS] 5. Real Chromium PDF is 1 page, >=17:1 contrast everywhere (min=${minContrast}:1), intact CUSIPs, yields & both full PDF URLs`
    );

    // 6. Embed mode + Thanksgiving 2026 holiday deep link + embedded refusal provenance check
    await page.goto(
      `${origin}/web/bills/?embed=1&cusip=912797SU2&issue=2026-05-28&face=10000`,
      { waitUntil: "networkidle" }
    );
    await page.waitForSelector("#receipt-panel:not([hidden])");
    const headerDisplay = await page.evaluate(() => getComputedStyle(document.querySelector(".site-header")).display);
    assert.equal(headerDisplay, "none", "Embed mode must hide outer header");
    assert.equal(await page.textContent('[data-field="interest_earned"]'), "$185.54");
    assert.equal(await page.textContent('[data-field="cash_remaining"]'), "$218.21");
    assert.equal(await page.textContent('[data-field="replacement_delta"]'), "+$32.67");

    await page.goto(
      `${origin}/web/bills/?embed=1&cusip=912797TC1&issue=2026-06-25&face=150`,
      { waitUntil: "networkidle" }
    );
    await page.waitForSelector('#refusal-panel[data-refusal-code="FACE_NOT_MULTIPLE_OF_100"]');
    const embedRefText = await page.textContent("#refusal-panel");
    assert.equal(/\$\d/.test(embedRefText), false, "Embedded refusal must render zero dollar figures");
    assert.ok(embedRefText.includes(manifest.snapshot_date), "Embedded refusal missing snapshot date");
    assert.ok(embedRefText.includes(manifest.sha256), "Embedded refusal missing snapshot SHA-256");
    assert.ok(embedRefText.includes("Not tax advice"), "Embedded refusal missing disclaimer");
    passed += 1;
    console.log("[BROWSER PASS] 6. Embed mode Thanksgiving deep link and embedded refusal provenance verified");

    // 7. Tampering with 1 byte of the snapshot blocks the entire UI
    const tamperPage = await context.newPage();
    tamperPage.on("request", (req) => {
      const reqUrl = req.url();
      if (!reqUrl.startsWith(origin) && !reqUrl.startsWith("data:") && !reqUrl.startsWith("blob:")) {
        externalRequests.push(reqUrl);
      }
    });
    await tamperPage.route(`**/data/snapshots/${manifest.snapshot_file}`, async (route) => {
      const original = fs.readFileSync(
        path.join(REPO_ROOT, "data", "snapshots", manifest.snapshot_file),
        "utf8"
      );
      const tampered = original.replace("98.058667", "98.058668");
      await route.fulfill({
        status: 200,
        contentType: "application/json; charset=utf-8",
        body: tampered
      });
    });

    await tamperPage.goto(`${origin}/web/bills/`, { waitUntil: "networkidle" });
    await tamperPage.waitForSelector("#integrity-block:not([hidden])");

    const tamperState = await tamperPage.evaluate(() => ({
      workspaceHidden: document.getElementById("calculator-workspace").hidden,
      integrityCode: document.getElementById("integrity-code").textContent.trim(),
      visibleText: document.body.innerText
    }));
    assert.equal(tamperState.workspaceHidden, true, "Tampered snapshot must hide/block calculator workspace");
    assert.equal(tamperState.integrityCode, "SNAPSHOT_HASH_MISMATCH");
    assert.equal(/\$\d/.test(tamperState.visibleText), false, "Tampered UI block must show zero dollar figures");
    await tamperPage.close();
    passed += 1;
    console.log("[BROWSER PASS] 7. 1-byte tampered snapshot blocks UI with SNAPSHOT_HASH_MISMATCH and zero dollars");

    // 8. P1: singleton reopening (912797MR5 in v2 2024-12-01+ window) refuses cleanly and clears stale receipt id
    const singletonRows = new Map();
    for (const r of loadedSnapshot.rows) {
      if (!singletonRows.has(r.cusip)) singletonRows.set(r.cusip, []);
      singletonRows.get(r.cusip).push(r);
    }
    const singleton = Array.from(singletonRows.values())
      .filter((rows) => rows.length === 1 && rows[0].reopening && !rows[0].is_cmb && rows[0].term_weeks !== null)
      .map((rows) => rows[0])
      .find((r) => r.cusip === "912797MR5");
    assert.ok(singleton, "Committed v2 snapshot must contain singleton reopening 912797MR5");

    await page.goto(`${origin}/web/bills/?mode=lookup`, { waitUntil: "networkidle" });
    await page.waitForSelector("#receipt-panel:not([hidden])");
    assert.match(await page.getAttribute("#receipt-panel", "data-receipt-id"), /^[0-9a-f]{64}$/);

    await page.fill("#cusip-input", singleton.cusip);
    await page.fill("#issue-input", "");
    await page.fill("#face-input", "10000");
    await page.click("#compute-btn");
    await page.waitForSelector('#refusal-panel[data-refusal-code="AMBIGUOUS_PURCHASE_AUCTION"]');
    assert.equal(await page.getAttribute("#receipt-panel", "data-receipt-id"), null);
    assert.equal(await page.isVisible("#receipt-panel"), false);
    assert.equal((await page.textContent("#receipt-panel")).trim(), "");
    const singletonRefText = await page.innerText("#refusal-panel");
    assert.equal(/\$\d/.test(singletonRefText), false);
    assert.ok(singletonRefText.includes("exact purchase issue date"));
    assert.ok(singletonRefText.includes(singleton.issue_date));
    assert.equal(await page.locator("#purchase-auction-picker button").count(), 1);
    assert.equal(await page.isVisible('#purchase-auction-picker [data-field="coverage_note"]'), true);

    await page.fill("#issue-input", "2024-06-06");
    await page.click("#compute-btn");
    await page.waitForSelector('#refusal-panel[data-refusal-code="CUSIP_NOT_IN_SNAPSHOT"]');
    assert.equal(/\$\d/.test(await page.innerText("#refusal-panel")), false);

    await page.fill("#issue-input", "");
    await page.click("#compute-btn");
    await page.click(`[data-pick-issue="${singleton.issue_date}"]`);
    await page.waitForSelector("#receipt-panel:not([hidden])");
    assert.equal(await page.inputValue("#issue-input"), singleton.issue_date);
    assert.equal((await page.textContent('tr[data-leg="old"] td.col-cusip')).trim(), singleton.cusip);
    passed += 1;
    console.log("[BROWSER PASS] 8. Singleton reopening (912797MR5) refuses cleanly, clears receipt id, and resolves on confirmation");

    // 9. $10,000,000 face + mobile 390px zero horizontal overflow + 1-page Letter PDF
    const bigExpected = computeRollReceipt({
      rawSnapshotText: fs.readFileSync(path.join(REPO_ROOT, "data", "snapshots", manifest.snapshot_file), "utf8"),
      expectedSha256: manifest.sha256,
      snapshotFile: manifest.snapshot_file,
      cusip: "912797TC1",
      issueDate: "2026-06-25",
      faceDollars: "10000000"
    });
    assert.equal(bigExpected.ok, true);

    await page.goto(`${origin}/web/bills/?cusip=912797TC1&issue=2026-06-25&face=10000000`, {
      waitUntil: "networkidle"
    });
    await page.waitForSelector("#receipt-panel:not([hidden])");
    assert.equal(await page.textContent('[data-field="cost_old"]'), "$9,805,866.70");
    assert.equal(await page.textContent('[data-field="cost_new"]'), "$9,772,500.00");
    assert.equal(await page.textContent('[data-field="interest_earned"]'), "$194,133.30");
    assert.equal(await page.textContent('[data-field="cash_remaining"]'), "$227,500.00");
    assert.equal(await page.textContent('[data-field="replacement_delta"]'), "+$33,366.70");
    assert.equal(await page.textContent('[data-field="receipt_id"]'), bigExpected.receipt.receipt_id);

    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const audit = await page.evaluate(() => ({
        docOverflowPx: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        tiles: Array.from(document.querySelectorAll(".summary-value")).map((node) => ({
          field: node.getAttribute("data-field"),
          overflowPx: node.scrollWidth - node.clientWidth,
          pastTilePx: node.getBoundingClientRect().right - node.parentElement.getBoundingClientRect().right
        }))
      }));
      assert.ok(audit.docOverflowPx <= 1, `Document overflows at ${viewport.width}px by ${audit.docOverflowPx}px`);
      for (const o of audit.tiles) {
        assert.ok(
          o.overflowPx <= 1 && o.pastTilePx <= 1,
          `$10,000,000 ${o.field} overflows its tile at ${viewport.width}px: ${JSON.stringify(o)}`
        );
      }
    }

    // Mobile 390px check on Browse and Chain modes (zero document horizontal overflow)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${origin}/web/bills/`, { waitUntil: "networkidle" });
    await page.waitForSelector("#browse-table-body tr");
    const browseMobOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    assert.ok(browseMobOverflow <= 1, `Browse mode overflows 390px viewport by ${browseMobOverflow}px`);

    await page.click("#tab-chain");
    await page.waitForSelector("#chain-panel:not([hidden])");
    const chainMobOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    assert.ok(chainMobOverflow <= 1, `Chain mode overflows 390px viewport by ${chainMobOverflow}px`);

    // $10,000,000 1-page Letter print audit
    await page.goto(`${origin}/web/bills/?cusip=912797TC1&issue=2026-06-25&face=10000000`, {
      waitUntil: "networkidle"
    });
    await page.waitForSelector("#receipt-panel:not([hidden])");
    await page.setViewportSize({ width: 739, height: 1000 });
    await page.emulateMedia({ media: "print" });
    const bigPrintAudit = await page.evaluate(() => {
      const tableWrap = document.querySelector(".legs-table-wrap");
      const table = document.querySelector("table.legs-table");
      const moneyLineCounts = Array.from(
        document.querySelectorAll("td.col-money, .summary-value")
      ).map((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return { text: node.textContent.trim(), rects: range.getClientRects().length };
      });
      return {
        tableOverflowPx: table.getBoundingClientRect().right - tableWrap.getBoundingClientRect().right,
        pageOverflowPx: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        moneyLineCounts
      };
    });
    assert.ok(bigPrintAudit.tableOverflowPx <= 2, `$10M table overflows print by ${bigPrintAudit.tableOverflowPx}px`);
    assert.ok(bigPrintAudit.pageOverflowPx <= 2, `$10M page overflows print by ${bigPrintAudit.pageOverflowPx}px`);
    for (const m of bigPrintAudit.moneyLineCounts) {
      assert.equal(m.rects, 1, `Money value ${m.text} wrapped across ${m.rects} lines in print layout`);
    }
    const bigPdf = inspectChromiumPdf(await page.pdf({ format: "Letter", printBackground: true }));
    assert.equal(bigPdf.pageCount, 1, `$10,000,000 receipt PDF must be 1 page, got ${bigPdf.pageCount}`);
    const bigPdfText = bigPdf.extractedText.replace(/\s+/g, " ");
    for (const needle of [
      "$10,000,000.00",
      "$9,805,866.70",
      "$9,772,500.00",
      "$194,133.30",
      "$227,500.00",
      "+$33,366.70",
      bigExpected.receipt.receipt_id,
      manifest.sha256,
      "Not tax advice"
    ]) {
      assert.ok(bigPdfText.includes(needle), `$10M PDF missing intact substring "${needle}"`);
    }
    await page.emulateMedia({ media: "screen" });
    await page.setViewportSize({ width: 1280, height: 900 });
    passed += 1;
    console.log("[BROWSER PASS] 9. $10,000,000 face, mobile 390px zero-overflow across all modes, and 1-page Letter PDF verified");

    // 10. build:site bundle served from its own root fetches auctions-current.json + all v2 assets with zero escapes
    const stageTmp = fs.mkdtempSync(path.join(os.tmpdir(), "roll-receipt-stage-"));
    const stagedDir = path.join(stageTmp, "bills");
    stageSite({ outDir: stagedDir });
    const stagedManifest = JSON.parse(
      fs.readFileSync(path.join(stagedDir, "data", "snapshots", "manifest.json"), "utf8")
    );
    const staged = await startStaticServer(stagedDir);
    try {
      const stagedPage = await context.newPage();
      const stagedRequests = [];
      const stagedFailures = [];
      const stagedErrors = [];
      const stagedCsp = [];
      stagedPage.on("request", (req) => stagedRequests.push(req.url()));
      stagedPage.on("response", (res) => {
        if (res.status() >= 400) stagedFailures.push(`${res.status()} ${res.url()}`);
      });
      stagedPage.on("pageerror", (err) => stagedErrors.push(err.message));
      stagedPage.on("console", (msg) => {
        if (msg.type() === "error" && /Content Security Policy|CSP/i.test(msg.text())) {
          stagedCsp.push(msg.text());
        }
      });

      await stagedPage.goto(`${staged.origin}/`, { waitUntil: "networkidle" });
      await stagedPage.waitForSelector("#receipt-panel:not([hidden])");
      await stagedPage.waitForSelector("#browse-table-body tr");
      assert.deepEqual(stagedFailures, [], `Staged bundle HTTP errors: ${stagedFailures.join(", ")}`);
      assert.deepEqual(stagedErrors, [], `Staged bundle page errors: ${stagedErrors.join(", ")}`);
      assert.deepEqual(stagedCsp, [], `Staged bundle CSP errors: ${stagedCsp.join(", ")}`);
      for (const reqUrl of stagedRequests) {
        assert.ok(
          reqUrl.startsWith(`${staged.origin}/`) || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:"),
          `Staged bundle made a request outside its own root: ${reqUrl}`
        );
      }
      const stagedPaths = stagedRequests.map((u) => new URL(u).pathname).sort();
      for (const needed of [
        "/app.mjs",
        "/bills.css",
        "/tokens.css",
        "/src/pair.mjs",
        "/src/browse.mjs",
        "/src/chain.mjs",
        "/data/snapshots/manifest.json",
        `/data/snapshots/${STAGED_SNAPSHOT_FILE}`
      ]) {
        assert.ok(stagedPaths.includes(needed), `Staged bundle never requested ${needed}: ${stagedPaths.join(", ")}`);
      }
      assert.equal(await stagedPage.textContent('[data-field="cash_remaining"]'), "$227.50");
      assert.equal(await stagedPage.textContent('[data-field="snapshot_sha256"]'), stagedManifest.sha256);
      assert.equal(
        await stagedPage.textContent('[data-field="receipt_id"]'),
        stagedManifest.golden_verification.receipt_id
      );

      // Chain mode works identically in the staged bundle
      await stagedPage.click("#tab-chain");
      await stagedPage.waitForSelector("#chain-panel:not([hidden])");
      assert.equal(await stagedPage.textContent('[data-field="telescoping_status"]'), "Exact Cent Match");

      // Embedded singleton reopening refusal works identically in staged bundle
      await stagedPage.goto(`${staged.origin}/?embed=1&cusip=${singleton.cusip}&face=10000`, {
        waitUntil: "networkidle"
      });
      await stagedPage.waitForSelector('#refusal-panel[data-refusal-code="AMBIGUOUS_PURCHASE_AUCTION"]');
      assert.equal(/\$\d/.test(await stagedPage.innerText("#refusal-panel")), false);
      await stagedPage.close();
    } finally {
      staged.server.close();
      fs.rmSync(stageTmp, { recursive: true, force: true });
    }
    passed += 1;
    console.log("[BROWSER PASS] 10. build:site bundle serves auctions-current.json + all v2 modes under strict CSP with zero escapes");

    assert.deepEqual(externalRequests, [], `External requests detected across full suite: ${externalRequests.join(", ")}`);
    assert.deepEqual(cspErrors, [], `CSP errors detected across full suite: ${cspErrors.join(", ")}`);

    await context.close();
  } finally {
    await browser.close();
    server.close();
  }

  console.log(`[test:browser] ALL ${passed} browser test groups passed (strict CSP, zero external network requests).`);
}
