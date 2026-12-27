import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

import { sha256Hex } from "../../src/sha256.mjs";
import {
  computeRollReceipt,
  parseTermWeeks,
  validateAuctionRow,
  verifySnapshotText
} from "../../src/pair.mjs";
import {
  DEFAULT_MIN_ROWS,
  FETCH_START_DATE,
  FISCAL_DATA_PAGE_SIZE,
  fetchAllFiscalDataBills,
  linkCheckAllPdfUrls
} from "../../scripts/snapshot.mjs";
import {
  SITE_MANIFEST_NAME,
  STAGED_SNAPSHOT_FILE,
  assertSelfContained,
  rewriteAppSource,
  stageSite
} from "../../scripts/stage-site.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SNAPSHOTS_DIR = path.join(REPO_ROOT, "data", "snapshots");

const manifest = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS_DIR, "manifest.json"), "utf8"));
const committedSnapshotText = fs.readFileSync(path.join(SNAPSHOTS_DIR, manifest.snapshot_file), "utf8");
const committedVerified = verifySnapshotText(committedSnapshotText, manifest.sha256, manifest.snapshot_file);

const PINNED_FILE = "auctions-2026-12-26.json";
const PINNED_SHA256 = "b8c041eb538420ec8d9b67075de177cf63c4a19d8203f6a85d2fa932f2529b63";

function makeRow(overrides = {}) {
  return {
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
    pdf_announcement_filename: "A_20260303_1.pdf",
    source: "synthetic",
    ...overrides
  };
}

function makeSnapshot(rows, extra = {}) {
  const text = JSON.stringify({
    schema_version: "treasury-bills-snapshot/v1",
    snapshot_date: "2026-12-27",
    date_window: { issue_date_start: "2026-03-01", issue_date_end: "2027-02-10" },
    rows,
    ...extra
  });
  return { rawSnapshotText: text, expectedSha256: sha256Hex(text), snapshotFile: "synthetic.json" };
}

const REPLACEMENT_ROW = makeRow({
  cusip: "912796CC1",
  auction_date: "2026-04-02",
  issue_date: "2026-04-07",
  maturity_date: "2026-05-05",
  price_per100: "99.690000",
  pdf_results_filename: "R_20260402_1.pdf",
  pdf_announcement_filename: "A_20260331_1.pdf"
});

function assertNoDollarFigures(refusal, label) {
  assert.equal(/\$\d/.test(JSON.stringify(refusal)), false, `${label}: refusal must contain no dollar figures`);
}

// ---------------------------------------------------------------------------
// Fix 1: P1 silent wrong-auction selection for singleton reopenings
// ---------------------------------------------------------------------------

test("P1: a singleton reopening:true row with omitted issue_date refuses with AMBIGUOUS_PURCHASE_AUCTION", () => {
  const snap = makeSnapshot([makeRow({ reopening: true }), REPLACEMENT_ROW]);
  for (const omitted of [null, undefined, "", "   "]) {
    const res = computeRollReceipt({ ...snap, cusip: "912796BB4", issueDate: omitted, faceCents: 1_000_000n });
    assert.equal(res.ok, false, `issueDate=${JSON.stringify(omitted)} must refuse`);
    assert.equal(res.receipt, null);
    assert.equal(res.refusal.code, "AMBIGUOUS_PURCHASE_AUCTION");
    assert.equal(res.refusal.candidates.length, 1);
    assert.equal(res.refusal.candidates[0].issue_date, "2026-03-10");
    assert.equal(res.refusal.candidates[0].reopening, true);
    assert.deepEqual(res.refusal.available_issue_dates, ["2026-03-10"]);
    assert.equal(res.refusal.earlier_auctions_may_predate_snapshot, true);
    assert.equal(res.refusal.snapshot_issue_date_start, "2026-03-01");
    assert.match(res.refusal.message, /exact purchase issue date/);
    assert.match(res.refusal.message, /issued 2026-03-10/);
    assert.match(res.refusal.message, /may predate snapshot coverage \(issue dates from 2026-03-01\)/);
    assertNoDollarFigures(res.refusal, "singleton reopening");
  }
});

test("P1: supplying the exact issue_date for a singleton reopening succeeds against that auction", () => {
  const snap = makeSnapshot([makeRow({ reopening: true }), REPLACEMENT_ROW]);
  const res = computeRollReceipt({ ...snap, cusip: "912796BB4", issueDate: "2026-03-10", faceCents: 1_000_000n });
  assert.equal(res.ok, true, JSON.stringify(res.refusal));
  assert.equal(res.receipt.old_leg.issue_date, "2026-03-10");
  assert.equal(res.receipt.old_leg.reopening, true);
  assert.equal(res.receipt.new_leg.cusip, "912796CC1");
  assert.equal(res.receipt.amounts.cost_old_cents, "997000");
  assert.equal(res.receipt.amounts.cost_new_cents, "996900");

  // A purchase date the snapshot does not hold never falls back to the lone loaded auction
  const miss = computeRollReceipt({ ...snap, cusip: "912796BB4", issueDate: "2026-02-10", faceCents: 1_000_000n });
  assert.equal(miss.ok, false);
  assert.equal(miss.refusal.code, "CUSIP_NOT_IN_SNAPSHOT");
});

test("P1: a single reopening:false row still auto-selects when issue_date is omitted", () => {
  const snap = makeSnapshot([makeRow({ reopening: false }), REPLACEMENT_ROW]);
  const res = computeRollReceipt({ ...snap, cusip: "912796BB4", faceCents: 1_000_000n });
  assert.equal(res.ok, true, JSON.stringify(res.refusal));
  assert.equal(res.receipt.old_leg.issue_date, "2026-03-10");
  assert.equal(res.receipt.old_leg.reopening, false);
});

test("P1: a missing date_window still refuses and simply omits the coverage start", () => {
  const text = JSON.stringify({
    schema_version: "treasury-bills-snapshot/v1",
    snapshot_date: "2026-12-27",
    rows: [makeRow({ reopening: true }), REPLACEMENT_ROW]
  });
  const res = computeRollReceipt({
    rawSnapshotText: text,
    expectedSha256: sha256Hex(text),
    cusip: "912796BB4",
    faceCents: 1_000_000n
  });
  assert.equal(res.refusal.code, "AMBIGUOUS_PURCHASE_AUCTION");
  assert.equal(res.refusal.snapshot_issue_date_start, null);
  assert.match(res.refusal.message, /may predate snapshot coverage;/);
});

test("P1: when the original issue is in the snapshot, the refusal lists every auction without a predates-coverage claim", () => {
  const original = makeRow({
    security_term: "8-Week",
    term_weeks: 8,
    auction_date: "2026-02-05",
    issue_date: "2026-02-10",
    pdf_results_filename: "R_20260205_1.pdf",
    reopening: false
  });
  const snap = makeSnapshot([original, makeRow({ reopening: true }), REPLACEMENT_ROW]);
  const res = computeRollReceipt({ ...snap, cusip: "912796BB4", faceCents: 1_000_000n });
  assert.equal(res.refusal.code, "AMBIGUOUS_PURCHASE_AUCTION");
  assert.deepEqual(res.refusal.available_issue_dates, ["2026-02-10", "2026-03-10"]);
  assert.equal(res.refusal.earlier_auctions_may_predate_snapshot, false);
  assert.doesNotMatch(res.refusal.message, /may predate/);
});

test("P1 reproduction: 912797RR0 in the pinned 2026-12-26 snapshot (one reopening row) refuses, and the exact issue_date succeeds", () => {
  const pinnedText = fs.readFileSync(path.join(SNAPSHOTS_DIR, PINNED_FILE), "utf8");
  const pinnedArgs = { rawSnapshotText: pinnedText, expectedSha256: PINNED_SHA256, snapshotFile: PINNED_FILE };
  const rows = JSON.parse(pinnedText).rows.filter((r) => r.cusip === "912797RR0");
  assert.equal(rows.length, 1, "pinned snapshot must hold exactly one 912797RR0 row");
  assert.equal(rows[0].reopening, true);

  const refused = computeRollReceipt({ ...pinnedArgs, cusip: "912797RR0", faceCents: 1_000_000n });
  assert.equal(refused.ok, false);
  assert.equal(refused.refusal.code, "AMBIGUOUS_PURCHASE_AUCTION");
  assert.deepEqual(refused.refusal.available_issue_dates, ["2025-11-04"]);
  assert.equal(refused.refusal.earlier_auctions_may_predate_snapshot, true);
  assertNoDollarFigures(refused.refusal, "912797RR0");

  const ok = computeRollReceipt({ ...pinnedArgs, cusip: "912797RR0", issueDate: "2025-11-04", faceCents: 1_000_000n });
  assert.equal(ok.ok, true, JSON.stringify(ok.refusal));
  assert.equal(ok.receipt.old_leg.security_term, "4-Week");
  assert.equal(ok.receipt.new_leg.issue_date, "2025-12-02");
});

test("P1 sweep: no CUSIP with a reopening row is ever auto-selected in the pinned or committed snapshot", () => {
  const pinnedText = fs.readFileSync(path.join(SNAPSHOTS_DIR, PINNED_FILE), "utf8");
  const snapshots = [
    { label: "pinned 2026-12-26", verified: verifySnapshotText(pinnedText, PINNED_SHA256, PINNED_FILE), minSingletons: 11 },
    { label: "committed", verified: committedVerified, minSingletons: 1 }
  ];
  for (const { label, verified, minSingletons } of snapshots) {
    assert.equal(verified.ok, true);
    const byCusip = new Map();
    for (const row of verified.snapshot.rows) {
      if (!byCusip.has(row.cusip)) byCusip.set(row.cusip, []);
      byCusip.get(row.cusip).push(row);
    }
    let singletonReopenings = 0;
    for (const [cusip, rows] of byCusip) {
      const res = computeRollReceipt({ verifiedSnapshot: verified, cusip, faceCents: 1_000_000n });
      if (rows.length > 1 || rows.some((r) => r.reopening)) {
        assert.equal(res.ok, false, `${label}: ${cusip} must not auto-select`);
        assert.equal(res.refusal.code, "AMBIGUOUS_PURCHASE_AUCTION", `${label}: ${cusip}`);
        assert.equal(res.refusal.candidates.length, rows.length, `${label}: ${cusip} candidate count`);
        assertNoDollarFigures(res.refusal, `${label}: ${cusip}`);
        if (rows.length === 1) singletonReopenings += 1;
      } else {
        assert.notEqual(res.refusal?.code, "AMBIGUOUS_PURCHASE_AUCTION", `${label}: ${cusip} is unique`);
      }
    }
    assert.ok(
      singletonReopenings >= minSingletons,
      `${label}: expected >=${minSingletons} singleton reopening CUSIPs, found ${singletonReopenings}`
    );
  }
});

// ---------------------------------------------------------------------------
// Fix 2: full 2026 tax-year coverage
// ---------------------------------------------------------------------------

test("Coverage: fetch window starts 2024-12-01 and the committed snapshot holds every 912797RR0 auction", () => {
  assert.equal(FETCH_START_DATE, "2024-12-01");
  assert.ok(DEFAULT_MIN_ROWS >= 550);
  const snap = committedVerified.snapshot;
  assert.equal(snap.schema_version, "treasury-bills-snapshot/v2");
  assert.equal(snap.date_window.issue_date_start, "2024-12-01");
  assert.ok(snap.rows.length >= 693, `expected >=693 rows, found ${snap.rows.length}`);
  assert.ok(snap.rows[0].issue_date >= "2024-12-01" && snap.rows[0].issue_date <= "2024-12-08");

  const rr0 = snap.rows.filter((r) => r.cusip === "912797RR0").map((r) => `${r.issue_date}|${r.security_term}|${r.reopening}`);
  assert.deepEqual(rr0, ["2025-08-05|17-Week|false", "2025-10-07|8-Week|true", "2025-11-04|4-Week|true"]);
});

test("Coverage: every supported non-CMB bill (4/6/8/13/17/26/52-week) maturing in calendar year 2026 pairs or is only waiting on a published price", () => {
  const rows = committedVerified.snapshot.rows.filter(
    (r) => !r.is_cmb && [4, 6, 8, 13, 17, 26, 52].includes(r.term_weeks) && r.maturity_date.startsWith("2026-")
  );
  assert.ok(rows.length >= 328, `expected >=328 supported rows maturing in 2026, found ${rows.length}`);
  const maturityMonths = new Set(rows.map((r) => r.maturity_date.slice(0, 7)));
  assert.equal(maturityMonths.size, 12, "bills must mature in all 12 months of 2026");
  for (const term of [4, 6, 8, 13, 17, 26]) {
    const januaryMaturity = rows.some((r) => r.term_weeks === term && r.maturity_date < "2026-01-15");
    assert.ok(januaryMaturity, `${term}-week bills maturing in early January 2026 must be covered`);
  }
  assert.ok(
    rows.some((r) => r.term_weeks === 52 && r.maturity_date < "2026-01-31"),
    "52-week bills maturing in January 2026 must be covered"
  );
  for (const row of rows) {
    const res = computeRollReceipt({
      verifiedSnapshot: committedVerified,
      cusip: row.cusip,
      issueDate: row.issue_date,
      faceCents: 1_000_000n
    });
    if (!res.ok) {
      assert.equal(
        res.refusal.code,
        "PRICE_PENDING",
        `${row.cusip}|${row.issue_date} (matures ${row.maturity_date}) refused with ${res.refusal.code}`
      );
    }
  }
});

test("Coverage: manifest records Fiscal Data pagination totals that reconcile with the fetched pages", () => {
  const fd = manifest.sources.fiscaldata_auctions_query;
  assert.ok(fd.query.includes("issue_date:gte:2024-12-01"));
  assert.equal(fd.page_hashes.length, fd.total_pages);
  assert.equal(fd.page_hashes.reduce((n, p) => n + p.rows, 0), fd.total_count);
  assert.equal(fd.row_count, fd.total_count);
  assert.equal(manifest.pdf_link_checks.all_http_200, true);
  assert.equal(manifest.pdf_link_checks.all_content_type_pdf, true);
  assert.ok(manifest.pdf_link_checks.total_checked >= 690);
  assert.ok(manifest.pdf_link_checks.total_checked <= manifest.row_count);
});

// ---------------------------------------------------------------------------
// Fix 3.1: Fiscal Data pagination completeness
// ---------------------------------------------------------------------------

function makePagedFetcher(pages) {
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    const pageNumber = parseInt(/page\[number\]=(\d+)/.exec(url)[1], 10);
    const page = pages[pageNumber - 1];
    if (!page) {
      throw new Error(`unexpected fetch of page ${pageNumber}`);
    }
    return { rawText: JSON.stringify(page), data: page };
  };
  return { fetchJson, calls };
}

function fdRows(n, offset = 0) {
  return Array.from({ length: n }, (_, i) => ({ cusip: `ROW${offset + i}` }));
}

test("Pagination: all pages are fetched and reconciled against total-pages and total-count", async () => {
  const meta = { "total-pages": 3, "total-count": 2005 };
  const { fetchJson, calls } = makePagedFetcher([
    { data: fdRows(1000), meta },
    { data: fdRows(1000, 1000), meta },
    { data: fdRows(5, 2000), meta }
  ]);
  const out = await fetchAllFiscalDataBills("2025-05-01", { fetchJson });
  assert.equal(out.rows.length, 2005);
  assert.equal(out.totalPages, 3);
  assert.equal(out.totalCount, 2005);
  assert.equal(calls.length, 3);
  assert.deepEqual(out.pageHashes.map((p) => [p.page, p.rows]), [[1, 1000], [2, 1000], [3, 5]]);
  assert.ok(calls[0].includes("issue_date:gte:2025-05-01"));
  assert.ok(calls[0].includes(`page[size]=${FISCAL_DATA_PAGE_SIZE}`));
  for (const p of out.pageHashes) {
    assert.match(p.sha256, /^[0-9a-f]{64}$/);
  }
});

test("Pagination: missing or invalid total-pages is never defaulted to 1", async () => {
  const badMetas = [
    undefined,
    null,
    {},
    { "total-count": 5 },
    { "total-pages": null, "total-count": 5 },
    { "total-pages": "1", "total-count": 5 },
    { "total-pages": 0, "total-count": 5 },
    { "total-pages": 1.5, "total-count": 5 },
    { "total-pages": -1, "total-count": 5 }
  ];
  for (const meta of badMetas) {
    const { fetchJson } = makePagedFetcher([{ data: fdRows(5), meta }]);
    await assert.rejects(
      fetchAllFiscalDataBills("2025-05-01", { fetchJson }),
      /missing or invalid meta\["total-pages"\]/,
      `meta=${JSON.stringify(meta)}`
    );
  }
});

test("Pagination: missing or invalid total-count fails closed", async () => {
  for (const meta of [
    { "total-pages": 1 },
    { "total-pages": 1, "total-count": "5" },
    { "total-pages": 1, "total-count": -1 },
    { "total-pages": 1, "total-count": 2.5 }
  ]) {
    const { fetchJson } = makePagedFetcher([{ data: fdRows(5), meta }]);
    await assert.rejects(
      fetchAllFiscalDataBills("2025-05-01", { fetchJson }),
      /missing or invalid meta\["total-count"\]/,
      `meta=${JSON.stringify(meta)}`
    );
  }
});

test("Pagination: total-count mismatch (truncated or padded rows) fails closed", async () => {
  // Classic silent truncation: one page of 1000 rows although 1,200 match the filter
  const truncated = makePagedFetcher([{ data: fdRows(1000), meta: { "total-pages": 1, "total-count": 1200 } }]);
  await assert.rejects(
    fetchAllFiscalDataBills("2025-05-01", { fetchJson: truncated.fetchJson }),
    /row count mismatch: fetched 1000 row\(s\) across 1 page\(s\) but meta\["total-count"\] is 1200/
  );

  // Short final page
  const shortMeta = { "total-pages": 2, "total-count": 1500 };
  const short = makePagedFetcher([
    { data: fdRows(1000), meta: shortMeta },
    { data: fdRows(499, 1000), meta: shortMeta }
  ]);
  await assert.rejects(
    fetchAllFiscalDataBills("2025-05-01", { fetchJson: short.fetchJson }),
    /row count mismatch: fetched 1499 row\(s\) across 2 page\(s\)/
  );

  // More rows than declared
  const padded = makePagedFetcher([{ data: fdRows(6), meta: { "total-pages": 1, "total-count": 5 } }]);
  await assert.rejects(
    fetchAllFiscalDataBills("2025-05-01", { fetchJson: padded.fetchJson }),
    /row count mismatch/
  );
});

test("Pagination: totals that change between pages, oversized pages, and a missing data array fail closed", async () => {
  const drift = makePagedFetcher([
    { data: fdRows(1000), meta: { "total-pages": 2, "total-count": 1500 } },
    { data: fdRows(500, 1000), meta: { "total-pages": 3, "total-count": 2500 } }
  ]);
  await assert.rejects(
    fetchAllFiscalDataBills("2025-05-01", { fetchJson: drift.fetchJson }),
    /pagination totals changed mid-fetch on page 2/
  );

  const oversized = makePagedFetcher([
    { data: fdRows(FISCAL_DATA_PAGE_SIZE + 1), meta: { "total-pages": 1, "total-count": FISCAL_DATA_PAGE_SIZE + 1 } }
  ]);
  await assert.rejects(
    fetchAllFiscalDataBills("2025-05-01", { fetchJson: oversized.fetchJson }),
    /above the requested page size/
  );

  const noData = makePagedFetcher([{ meta: { "total-pages": 1, "total-count": 0 } }]);
  await assert.rejects(
    fetchAllFiscalDataBills("2025-05-01", { fetchJson: noData.fetchJson }),
    /missing data array on page 1/
  );
});

// ---------------------------------------------------------------------------
// Fix 3.2: PDF content-type validation
// ---------------------------------------------------------------------------

function makeHeadFetch(responder) {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init?.method });
    const { status, contentType } = responder(url);
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name) => (name.toLowerCase() === "content-type" ? contentType : null) }
    };
  };
  return { fetchImpl, seen };
}

const PDF_URL = "https://fiscaldata.treasury.gov/static-data/published-reports/auctions-query/results/R_20260622_1.pdf";

test("PDF link check: HTTP 200 with application/pdf passes and records the content type", async () => {
  for (const contentType of ["application/pdf", "application/pdf; charset=binary", "Application/PDF"]) {
    const { fetchImpl, seen } = makeHeadFetch(() => ({ status: 200, contentType }));
    const out = await linkCheckAllPdfUrls([PDF_URL], { fetchImpl });
    assert.deepEqual(out, [{ url: PDF_URL, status: 200, content_type: contentType }]);
    assert.equal(seen[0].method, "HEAD");
  }
  const { fetchImpl } = makeHeadFetch(() => ({ status: 200, contentType: "application/pdf" }));
  assert.deepEqual(await linkCheckAllPdfUrls([], { fetchImpl }), []);
});

test("PDF link check: HTTP 200 with a non-PDF content-type (HTML soft-404) is rejected", async () => {
  for (const contentType of ["text/html; charset=utf-8", "text/html", "application/json", "application/octet-stream", "", null]) {
    const { fetchImpl } = makeHeadFetch(() => ({ status: 200, contentType }));
    await assert.rejects(
      linkCheckAllPdfUrls([PDF_URL], { fetchImpl }),
      /HTTP 200 but content-type .* is not application\/pdf/,
      `content-type=${JSON.stringify(contentType)}`
    );
  }
});

test("PDF link check: one soft-404 among many valid PDFs still fails the whole check, as does any non-200 status", async () => {
  const urls = Array.from({ length: 40 }, (_, i) => PDF_URL.replace("_1.pdf", `_${i + 1}.pdf`));
  const soft404 = makeHeadFetch((url) => ({
    status: 200,
    contentType: url.endsWith("_27.pdf") ? "text/html" : "application/pdf"
  }));
  await assert.rejects(linkCheckAllPdfUrls(urls, { fetchImpl: soft404.fetchImpl }), /R_20260622_27\.pdf/);

  for (const status of [404, 500, 204, 206, 301]) {
    const { fetchImpl } = makeHeadFetch(() => ({ status, contentType: "application/pdf" }));
    await assert.rejects(
      linkCheckAllPdfUrls([PDF_URL], { fetchImpl }),
      new RegExp(`link check failed \\(HTTP ${status}\\)`)
    );
  }
});

// ---------------------------------------------------------------------------
// Fix 3.3: term_weeks consistency guard
// ---------------------------------------------------------------------------

test("Term guard: term_weeks must equal parseTermWeeks(security_term)", () => {
  assert.doesNotThrow(() => validateAuctionRow(makeRow()));
  assert.doesNotThrow(() => validateAuctionRow(makeRow({ security_term: "52-Week", term_weeks: 52 })));
  assert.doesNotThrow(() => validateAuctionRow(makeRow({ security_term: "9-Day", term_weeks: null, is_cmb: true })));
  assert.equal(parseTermWeeks("26-Week"), 26);
  assert.equal(parseTermWeeks("9-Day"), null);

  const mismatches = [
    { security_term: "26-Week", term_weeks: 13 },
    { security_term: "26-Week", term_weeks: null },
    { security_term: "52-Week", term_weeks: 26 },
    { security_term: "9-Day", term_weeks: 4 },
    { security_term: "4 Week", term_weeks: 4 },
    { security_term: "4-Week", term_weeks: 8 }
  ];
  for (const m of mismatches) {
    assert.throws(
      () => validateAuctionRow(makeRow(m), 7),
      /Snapshot row 7 term_weeks .* does not match security_term/,
      JSON.stringify(m)
    );
  }
});

test("Term guard: a hash-valid snapshot with a mismatched term refuses before any pairing", () => {
  // A 26-Week bill mislabelled term_weeks 4 would otherwise pair against the 4-Week replacement
  const snap = makeSnapshot([makeRow({ security_term: "26-Week", term_weeks: 4 }), REPLACEMENT_ROW]);
  const res = computeRollReceipt({ ...snap, cusip: "912796BB4", issueDate: "2026-03-10", faceCents: 1_000_000n });
  assert.equal(res.ok, false);
  assert.equal(res.receipt, null);
  assert.equal(res.refusal.code, "SNAPSHOT_HASH_MISMATCH");
  assert.match(res.refusal.message, /does not match security_term "26-Week"/);
});

test("Term guard: every row of the committed and pinned snapshots satisfies the guard", () => {
  const pinned = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS_DIR, PINNED_FILE), "utf8"));
  for (const rows of [committedVerified.snapshot.rows, pinned.rows]) {
    rows.forEach((row, i) => {
      assert.equal(row.term_weeks, parseTermWeeks(row.security_term));
      assert.doesNotThrow(() => validateAuctionRow(row, i));
    });
  }
});

// ---------------------------------------------------------------------------
// Fix 3.4: ISSUE_DATE_GAP upper bound tightened from +7 to +4 days
// ---------------------------------------------------------------------------

function gapOutcome(replacementIssueDate) {
  // Old bill matures 2026-04-07; the only other same-term bill settles on replacementIssueDate
  const stamp = replacementIssueDate.replaceAll("-", "");
  const snap = makeSnapshot([
    makeRow(),
    makeRow({
      cusip: "912796CC1",
      auction_date: replacementIssueDate,
      issue_date: replacementIssueDate,
      maturity_date: "2026-05-05",
      price_per100: "99.690000",
      pdf_results_filename: `R_${stamp}_1.pdf`
    })
  ]);
  const res = computeRollReceipt({ ...snap, cusip: "912796BB4", issueDate: "2026-03-10", faceCents: 1_000_000n });
  return res.ok ? "OK" : res.refusal.code;
}

test("ISSUE_DATE_GAP: an ordinary +7 day weekly cadence returns NO_REPLACEMENT", () => {
  assert.equal(gapOutcome("2026-04-14"), "NO_REPLACEMENT");
});

test("ISSUE_DATE_GAP: +1..+4 and -1..-3 day offsets refuse as gaps; +5, +6, +7, +8 and -4 are NO_REPLACEMENT", () => {
  const expected = {
    "2026-04-03": "NO_REPLACEMENT", // -4
    "2026-04-04": "ISSUE_DATE_GAP", // -3
    "2026-04-05": "ISSUE_DATE_GAP", // -2
    "2026-04-06": "ISSUE_DATE_GAP", // -1
    "2026-04-07": "OK", //             exact
    "2026-04-08": "ISSUE_DATE_GAP", // +1
    "2026-04-09": "ISSUE_DATE_GAP", // +2
    "2026-04-10": "ISSUE_DATE_GAP", // +3
    "2026-04-11": "ISSUE_DATE_GAP", // +4
    "2026-04-12": "NO_REPLACEMENT", // +5
    "2026-04-13": "NO_REPLACEMENT", // +6
    "2026-04-14": "NO_REPLACEMENT", // +7
    "2026-04-15": "NO_REPLACEMENT" //  +8
  };
  for (const [issueDate, code] of Object.entries(expected)) {
    assert.equal(gapOutcome(issueDate), code, `replacement issued ${issueDate}`);
  }
});

test("ISSUE_DATE_GAP: the Thanksgiving +1 day synthetic fixture still refuses as a gap", () => {
  const fixture = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, "fixtures", "negative", "06_issue_date_gap_thanksgiving_synthetic.json"),
      "utf8"
    )
  );
  const text = JSON.stringify(fixture.inline_snapshot);
  const res = computeRollReceipt({
    rawSnapshotText: text,
    expectedSha256: sha256Hex(text),
    cusip: fixture.input.cusip,
    issueDate: fixture.input.issue_date,
    faceCents: fixture.input.face_cents
  });
  assert.equal(res.refusal.code, "ISSUE_DATE_GAP");
  assert.equal(res.refusal.nearest_issue_date, "2026-11-27");
});

test("ISSUE_DATE_GAP: latest weekly bills in the committed snapshot report NO_REPLACEMENT, never a false gap", () => {
  // Rows maturing before 2027 are immutable history, so this stays stable across future refreshes
  const codes = new Map();
  for (const row of committedVerified.snapshot.rows.filter((r) => r.maturity_date < "2027-01-01")) {
    const res = computeRollReceipt({
      verifiedSnapshot: committedVerified,
      cusip: row.cusip,
      issueDate: row.issue_date,
      faceCents: 1_000_000n
    });
    const code = res.ok ? "OK" : res.refusal.code;
    codes.set(code, (codes.get(code) ?? 0) + 1);
  }
  assert.equal(codes.get("ISSUE_DATE_GAP") ?? 0, 0, "real Treasury data must contain no ISSUE_DATE_GAP rows");
  assert.equal(codes.get("MULTIPLE_REPLACEMENTS") ?? 0, 0);
  assert.ok(codes.get("OK") >= 400, `expected >=400 pairable rows maturing before 2027, found ${codes.get("OK")}`);

  // The newest bill of each weekly term has no replacement yet: NO_REPLACEMENT, not a gap
  const newest26 = committedVerified.snapshot.rows
    .filter((r) => !r.is_cmb && r.term_weeks === 26 && r.price_per100 !== null)
    .reduce((a, b) => (a.issue_date > b.issue_date ? a : b));
  const res = computeRollReceipt({
    verifiedSnapshot: committedVerified,
    cusip: newest26.cusip,
    issueDate: newest26.issue_date,
    faceCents: 1_000_000n
  });
  assert.equal(res.refusal.code, "NO_REPLACEMENT");
});

// ---------------------------------------------------------------------------
// Fix 4.2: self-contained static staging (npm run build:site)
// ---------------------------------------------------------------------------

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

test("build:site stages a self-contained bundle with zero ../ escapes and fixed auctions-current.json snapshot path", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "roll-receipt-site-"));
  const outDir = path.join(tmp, "bills");
  try {
    const { siteManifest } = stageSite({ outDir });
    const files = listFiles(outDir);
    assert.deepEqual(files, [
      "app.mjs",
      "bills.css",
      `data/snapshots/${STAGED_SNAPSHOT_FILE}`,
      "data/snapshots/manifest.json",
      "fonts/OFL.txt",
      "fonts/SourceSans3VF-Upright.woff2",
      "index.html",
      "print.css",
      SITE_MANIFEST_NAME,
      "src/browse.mjs",
      "src/chain.mjs",
      "src/cusip.mjs",
      "src/money.mjs",
      "src/pair.mjs",
      "src/receipt.mjs",
      "src/sha256.mjs",
      "tokens.css"
    ].sort());

    for (const rel of files) {
      if (!/\.(mjs|html|css|json)$/.test(rel)) continue;
      const text = fs.readFileSync(path.join(outDir, rel), "utf8");
      assert.equal(text.includes("../"), false, `staged ${rel} must contain zero "../" escapes`);
    }

    const stagedApp = fs.readFileSync(path.join(outDir, "app.mjs"), "utf8");
    assert.ok(stagedApp.includes('from "./src/pair.mjs";'));
    assert.ok(stagedApp.includes('from "./src/browse.mjs";'));
    assert.ok(stagedApp.includes('from "./src/chain.mjs";'));
    assert.ok(stagedApp.includes('const SNAPSHOT_BASE_URL = "./data/snapshots/";'));

    // Snapshot bytes are identical to the committed SHA-256 verified file under the fixed auctions-current.json name
    const stagedSnapshot = fs.readFileSync(path.join(outDir, "data", "snapshots", STAGED_SNAPSHOT_FILE));
    assert.equal(crypto.createHash("sha256").update(stagedSnapshot).digest("hex"), manifest.sha256);
    assert.equal(siteManifest.snapshot_sha256, manifest.sha256);
    assert.equal(siteManifest.snapshot_file, STAGED_SNAPSHOT_FILE);

    const stagedManifest = JSON.parse(
      fs.readFileSync(path.join(outDir, "data", "snapshots", "manifest.json"), "utf8")
    );
    assert.equal(stagedManifest.snapshot_file, STAGED_SNAPSHOT_FILE);
    assert.equal(stagedManifest.sha256, manifest.sha256);
    assert.equal(stagedManifest.snapshot_date, manifest.snapshot_date);
    assert.equal("raw_provenance_files" in stagedManifest, false, "staged manifest omits unshipped raw_provenance_files");

    // The bundle manifest hashes match the bytes on disk
    assert.equal(siteManifest.file_count, files.length - 1);
    for (const entry of siteManifest.files) {
      const buf = fs.readFileSync(path.join(outDir, entry.path));
      assert.equal(crypto.createHash("sha256").update(buf).digest("hex"), entry.sha256, entry.path);
      assert.equal(buf.length, entry.byte_length, entry.path);
    }

    // The staged engine runs on its own from inside the bundle
    const stagedPair = await import(pathToFileURL(path.join(outDir, "src", "pair.mjs")).href);
    const golden = stagedPair.computeRollReceipt({
      rawSnapshotText: stagedSnapshot.toString("utf8"),
      expectedSha256: stagedManifest.sha256,
      snapshotFile: stagedManifest.snapshot_file,
      cusip: "912797TC1",
      issueDate: "2026-06-25",
      faceCents: 1_000_000n
    });
    assert.equal(golden.ok, true);
    assert.equal(golden.receipt.receipt_id, stagedManifest.golden_verification.receipt_id);

    // Deterministic: a second build into a fresh directory is byte-identical
    const outDir2 = path.join(tmp, "bills-again");
    stageSite({ outDir: outDir2 });
    assert.deepEqual(listFiles(outDir2), files);
    for (const rel of files) {
      assert.ok(
        fs.readFileSync(path.join(outDir, rel)).equals(fs.readFileSync(path.join(outDir2, rel))),
        `non-deterministic staged file ${rel}`
      );
    }

    // Rebuilding over a previous build is allowed and leaves no stale files behind
    fs.writeFileSync(path.join(outDir, "stale.txt"), "stale");
    stageSite({ outDir });
    assert.deepEqual(listFiles(outDir), files);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("build:site leaves web/bills untouched for standalone use and never writes dist into git", () => {
  const sourceApp = fs.readFileSync(path.join(REPO_ROOT, "web", "bills", "app.mjs"), "utf8");
  assert.ok(sourceApp.includes('from "../../src/pair.mjs";'));
  assert.ok(sourceApp.includes('const SNAPSHOT_BASE_URL = "../../data/snapshots/";'));
  const gitignore = fs.readFileSync(path.join(REPO_ROOT, ".gitignore"), "utf8").split(/\r?\n/);
  assert.ok(gitignore.includes("dist/"), ".gitignore must keep dist/ out of the repo");
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.scripts["build:site"], "node scripts/stage-site.mjs");
});

test("build:site fails closed on unexpected app paths, bundle escapes, and unrelated output directories", () => {
  const good =
    'import { a } from "../../src/pair.mjs";\nconst SNAPSHOT_BASE_URL = "../../data/snapshots/";\n';
  assert.equal(
    rewriteAppSource(good),
    'import { a } from "./src/pair.mjs";\nconst SNAPSHOT_BASE_URL = "./data/snapshots/";\n'
  );
  assert.throws(() => rewriteAppSource('const SNAPSHOT_BASE_URL = "../../data/snapshots/";\n'), /expected exactly 1 occurrence/);
  assert.throws(() => rewriteAppSource(`${good}${good}`), /expected exactly 1 occurrence/);
  assert.throws(() => rewriteAppSource(`${good}fetch("../../secrets.json");\n`), /left a "\.\.\/" path escape/);

  const b = (s) => Buffer.from(s, "utf8");
  assert.doesNotThrow(() =>
    assertSelfContained(new Map([["app.mjs", b('import "./src/a.mjs";')], ["src/a.mjs", b("export {};")]]))
  );
  assert.throws(
    () => assertSelfContained(new Map([["app.mjs", b('import "../outside.mjs";')]])),
    /contains a "\.\.\/" path escape/
  );
  assert.throws(
    () => assertSelfContained(new Map([["app.mjs", b('import "./src/missing.mjs";')]])),
    /does not resolve to a staged file/
  );
  assert.throws(
    () => assertSelfContained(new Map([["app.mjs", b('import "https://cdn.example/x.mjs";')]])),
    /external module import/
  );
  assert.throws(
    () => assertSelfContained(new Map([["index.html", b('<script src="/app.mjs"></script>')]])),
    /absolute asset reference path/
  );
  assert.throws(
    () => assertSelfContained(new Map([["tokens.css", b('@font-face { src: url("./fonts/missing.woff2"); }')]])),
    /does not resolve to a staged file/
  );

  // A mistyped --out can never delete a directory that is not a previous build
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "roll-receipt-site-guard-"));
  try {
    fs.writeFileSync(path.join(tmp, "keep-me.txt"), "important");
    assert.throws(() => stageSite({ outDir: tmp }), /refuses to replace non-empty directory/);
    assert.equal(fs.readFileSync(path.join(tmp, "keep-me.txt"), "utf8"), "important");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
