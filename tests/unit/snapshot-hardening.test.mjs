import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sha256Hex } from "../../src/sha256.mjs";

import {
  FETCH_START_DATE,
  addDaysIso,
  assertMonotonicPriorSnapshot,
  getEasternDateString,
  loadPriorSnapshotRows,
  normalizeFiscalDataRow,
  normalizeTreasuryDirectRow,
  parseCliArgs,
  reconcileSources,
  runOfflineVerify,
  writeSnapshotSafely
} from "../../scripts/snapshot.mjs";
import { isValidCalendarDate, validateAuctionRow } from "../../src/pair.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

function makeSampleFdRow(overrides = {}) {
  return {
    cusip: "912797TC1",
    security_type: "Bill",
    security_term: "26-Week",
    auction_date: "2026-06-22",
    issue_date: "2026-06-25",
    maturity_date: "2026-12-24",
    price_per100: "98.058667",
    high_investment_rate: "3.970000",
    high_discnt_rate: "3.840000",
    reopening: "Yes",
    cash_management_bill_cmb: "No",
    pdf_filenm_comp_results: "R_20260622_1.pdf",
    pdf_filenm_announcemt: "A_20260618_3.pdf",
    ...overrides
  };
}

function makeSampleTdRow(overrides = {}) {
  return {
    cusip: "912797TC1",
    securityType: "Bill",
    securityTerm: "26-Week",
    competitiveAuctionCloseDate: "2026-06-22T00:00:00",
    issueDate: "2026-06-25T00:00:00",
    maturityDate: "2026-12-24T00:00:00",
    highPrice: "98.058667",
    investmentRate: "3.970",
    highRate: "3.840",
    reopening: "Yes",
    cashManagementBill: "No",
    treasuryAuctionResultsPressReleaseFileName: "R_20260622_1.pdf",
    treasuryOfferingAnnouncementPressReleaseFileName: "A_20260618_3.pdf",
    ...overrides
  };
}

test("Snapshot regression: missing competitiveAuctionCloseDate or auction_date fails closed (never falls back to issueDate)", () => {
  assert.throws(
    () =>
      normalizeTreasuryDirectRow(
        makeSampleTdRow({
          cusip: "912797XN2",
          competitiveAuctionCloseDate: "",
          issueDate: "2026-12-24T00:00:00",
          maturityDate: "2027-06-24T00:00:00",
          highPrice: "97.725000",
          reopening: "No"
        })
      ),
    /Missing required date field competitiveAuctionCloseDate/
  );

  assert.throws(
    () =>
      normalizeTreasuryDirectRow(
        makeSampleTdRow({
          competitiveAuctionCloseDate: undefined
        })
      ),
    /Missing required date field competitiveAuctionCloseDate/
  );

  assert.throws(
    () =>
      normalizeFiscalDataRow(
        makeSampleFdRow({
          auction_date: null
        })
      ),
    /Missing required date field auction_date/
  );
});

test("Snapshot regression: conflicting auction_date between Fiscal Data and TreasuryDirect fails closed", () => {
  const fdRow = normalizeFiscalDataRow(
    makeSampleFdRow({ auction_date: "2026-06-23", pdf_filenm_comp_results: "R_20260623_1.pdf" })
  );
  const tdRow = normalizeTreasuryDirectRow(makeSampleTdRow({ competitiveAuctionCloseDate: "2026-06-22T00:00:00" }));

  assert.throws(
    () => reconcileSources([fdRow], [tdRow], { minRows: 1 }),
    /Cross-source metadata mismatch/
  );
});

test("Snapshot hardening: dropped TreasuryDirect rows, duplicate TD rows, and row-count floor fail closed", () => {
  const fd1 = normalizeFiscalDataRow(makeSampleFdRow());
  const td1 = normalizeTreasuryDirectRow(makeSampleTdRow());
  const td2 = normalizeTreasuryDirectRow(
    makeSampleTdRow({
      cusip: "912797XN2",
      competitiveAuctionCloseDate: "2026-12-21T00:00:00",
      issueDate: "2026-12-24T00:00:00",
      maturityDate: "2027-06-24T00:00:00",
      highPrice: "97.725000",
      reopening: "No",
      treasuryAuctionResultsPressReleaseFileName: "R_20261221_2.pdf",
      treasuryOfferingAnnouncementPressReleaseFileName: "A_20261217_3.pdf"
    })
  );

  // Dropped row from TreasuryDirect fails closed
  assert.throws(
    () => reconcileSources([fd1], [td2], { minRows: 1 }),
    /Missing Fiscal Data row in TreasuryDirect/
  );

  // Duplicate TreasuryDirect row fails closed (can never fabricate fiscaldata+treasurydirect)
  assert.throws(
    () => reconcileSources([fd1], [td1, td2, { ...td2 }], { minRows: 1 }),
    /Duplicate \(cusip, issue_date\) in TreasuryDirect/
  );

  // Row-count floor catches truncated upstream responses
  assert.throws(
    () => reconcileSources([fd1], [td1, td2], { minRows: 10 }),
    /fell below required floor 10/
  );

  // Valid reconciliation labels FD+TD row as dual-source and TD-only row as treasurydirect
  const ok = reconcileSources([fd1], [td1, td2], { minRows: 2 });
  assert.equal(ok.rows.length, 2);
  const byCusip = new Map(ok.rows.map((r) => [r.cusip, r]));
  assert.equal(byCusip.get("912797TC1").source, "fiscaldata+treasurydirect");
  assert.equal(byCusip.get("912797XN2").source, "treasurydirect");
});

test("Snapshot regression: default snapshot date uses America/New_York clock, derives FETCH_END_DATE dynamically, and refuses differing overwrites", () => {
  // 2027-01-06 02:30 UTC is still 2027-01-05 21:30 EST in America/New_York
  const estEvening = new Date("2027-01-06T02:30:00Z");
  assert.equal(getEasternDateString(estEvening), "2027-01-05");
  const parsedDefault = parseCliArgs([], estEvening);
  assert.equal(parsedDefault.snapshotDate, "2027-01-05");
  assert.equal(addDaysIso(parsedDefault.snapshotDate, 45), "2027-02-19");

  // Explicit --date YYYY-MM-DD and --date=YYYY-MM-DD both work
  assert.equal(parseCliArgs(["--date", "2027-01-12"]).snapshotDate, "2027-01-12");
  assert.equal(parseCliArgs(["--date=2027-01-15", "--allow-overwrite"]).allowOverwrite, true);

  // Simulate writing auctions-2027-01-05.json in a temp directory
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "roll-receipt-snap-"));
  try {
    const baseSnapshot = {
      schema_version: "treasury-bills-snapshot/v1",
      snapshot_date: "2027-01-05",
      generated_at_utc: "2027-01-05T15:00:00.000Z",
      row_count: 1,
      rows: [normalizeTreasuryDirectRow(makeSampleTdRow())]
    };

    const first = writeSnapshotSafely({
      snapshotsDir: tmpDir,
      snapshotDate: "2027-01-05",
      snapshot: baseSnapshot,
      allowOverwrite: false
    });
    assert.equal(first.snapshotFilename, "auctions-2027-01-05.json");
    assert.ok(fs.existsSync(path.join(tmpDir, "auctions-2027-01-05.json")));

    // Identical semantic snapshot (only generated_at_utc changed) preserves existing file bytes cleanly
    const repeatSame = writeSnapshotSafely({
      snapshotsDir: tmpDir,
      snapshotDate: "2027-01-05",
      snapshot: { ...baseSnapshot, generated_at_utc: "2027-01-05T18:00:00.000Z" },
      allowOverwrite: false
    });
    assert.equal(repeatSame.snapshotSha256, first.snapshotSha256);

    // Differing snapshot content without --allow-overwrite MUST refuse and leave original file intact
    const differingSnapshot = {
      ...baseSnapshot,
      generated_at_utc: "2027-01-05T19:00:00.000Z",
      rows: [normalizeTreasuryDirectRow(makeSampleTdRow({ highPrice: "98.058668" }))]
    };
    assert.throws(
      () =>
        writeSnapshotSafely({
          snapshotsDir: tmpDir,
          snapshotDate: "2027-01-05",
          snapshot: differingSnapshot,
          allowOverwrite: false
        }),
      /Refusing to overwrite existing snapshot auctions-2027-01-05\.json/
    );
    assert.equal(fs.readFileSync(first.snapshotPath, "utf8"), first.snapshotText);

    // Passing allowOverwrite: true explicitly replaces it
    const replaced = writeSnapshotSafely({
      snapshotsDir: tmpDir,
      snapshotDate: "2027-01-05",
      snapshot: differingSnapshot,
      allowOverwrite: true
    });
    assert.notEqual(replaced.snapshotSha256, first.snapshotSha256);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Offline verifier fails closed when a committed raw provenance file is tampered", () => {
  const srcSnapshotsDir = path.join(REPO_ROOT, "data", "snapshots");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "roll-receipt-raw-"));
  try {
    fs.cpSync(srcSnapshotsDir, tmpDir, { recursive: true });
    // Sanity: clean copy passes
    runOfflineVerify(tmpDir);

    // Tamper 1 byte in raw/treasurydirect-912797XN2.json
    const rawFile = path.join(tmpDir, "raw", "treasurydirect-912797XN2.json");
    const orig = fs.readFileSync(rawFile, "utf8");
    const tampered = orig.replace("97.725000", "97.725001");
    assert.notEqual(orig, tampered);
    fs.writeFileSync(rawFile, tampered, "utf8");

    assert.throws(
      () => runOfflineVerify(tmpDir),
      /Raw provenance SHA-256 mismatch/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Monotonicity regression: dropping 60 post-2026-10-20 TreasuryDirect-only rows fails closed against prior committed snapshot", () => {
  const prior = loadPriorSnapshotRows(path.join(REPO_ROOT, "data", "snapshots"));
  assert.ok(prior && prior.rows.length >= 385);

  const postLagRows = prior.rows.filter((r) => r.issue_date > "2026-10-20");
  assert.ok(postLagRows.length >= 60, `Expected >=60 post-2026-10-20 rows, found ${postLagRows.length}`);
  const dropSet = new Set(postLagRows.slice(0, 60).map((r) => `${r.cusip}|${r.issue_date}`));
  const truncated = prior.rows.filter((r) => !dropSet.has(`${r.cusip}|${r.issue_date}`));

  assert.throws(
    () => assertMonotonicPriorSnapshot(prior.rows, truncated),
    /Refusing snapshot build: 60 previously observed \(cusip, issue_date\) auction\(s\) disappeared/
  );
});

test("Monotonicity regression: dropping 2 rows of 912797WH6 (2026-11-03, 2026-12-01) fails closed naming both keys", () => {
  const prior = loadPriorSnapshotRows(path.join(REPO_ROOT, "data", "snapshots"));
  const wh6Drop = new Set(["912797WH6|2026-11-03", "912797WH6|2026-12-01"]);
  const hasBoth = prior.rows.filter((r) => wh6Drop.has(`${r.cusip}|${r.issue_date}`)).length;
  assert.equal(hasBoth, 2, "Committed snapshot must contain both 912797WH6 rows (2026-11-03 and 2026-12-01)");

  const dropped = prior.rows.filter((r) => !wh6Drop.has(`${r.cusip}|${r.issue_date}`));
  assert.throws(
    () => assertMonotonicPriorSnapshot(prior.rows, dropped),
    (err) =>
      err instanceof Error &&
      err.message.includes("2 previously observed") &&
      err.message.includes("912797WH6|2026-11-03") &&
      err.message.includes("912797WH6|2026-12-01")
  );
});

test("Calendar regression: impossible calendar dates (0000-00-00, 2026-02-30, 2025-02-29) fail closed", () => {
  for (const badDate of ["0000-00-00", "2026-02-30", "2025-02-29", "2026-13-01", "2026-04-31"]) {
    assert.equal(isValidCalendarDate(badDate), false, `Expected invalid date ${badDate}`);
    assert.throws(
      () => normalizeTreasuryDirectRow(makeSampleTdRow({ competitiveAuctionCloseDate: `${badDate}T00:00:00` })),
      /Invalid Gregorian calendar date/
    );
    assert.throws(
      () => normalizeFiscalDataRow(makeSampleFdRow({ auction_date: badDate })),
      /Invalid Gregorian calendar date/
    );
    assert.throws(
      () => validateAuctionRow({ ...normalizeTreasuryDirectRow(makeSampleTdRow()), auction_date: badDate }),
      /missing valid Gregorian auction_date/
    );
  }
  // Valid leap day is accepted
  assert.equal(isValidCalendarDate("2028-02-29"), true);
});

test("PDF provenance regression: missing results PDF filename on priced row or mismatched PDF date fails closed", () => {
  assert.throws(
    () =>
      normalizeTreasuryDirectRow(
        makeSampleTdRow({
          highPrice: "98.058667",
          treasuryAuctionResultsPressReleaseFileName: ""
        })
      ),
    /Priced row missing required results PDF filename/
  );

  assert.throws(
    () =>
      normalizeFiscalDataRow(
        makeSampleFdRow({
          price_per100: "98.058667",
          pdf_filenm_comp_results: null
        })
      ),
    /Priced row missing required results PDF filename/
  );

  assert.throws(
    () =>
      normalizeTreasuryDirectRow(
        makeSampleTdRow({
          competitiveAuctionCloseDate: "2026-06-22T00:00:00",
          treasuryAuctionResultsPressReleaseFileName: "R_20260623_1.pdf"
        })
      ),
    /does not match auction_date/
  );

  assert.throws(
    () =>
      validateAuctionRow({
        ...normalizeTreasuryDirectRow(makeSampleTdRow()),
        pdf_results_filename: null
      }),
    /priced but missing required pdf_results_filename/
  );
});

test("Atomic write regression: failed pre-commit golden check on --allow-overwrite never clobbers existing snapshot", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "roll-receipt-atomic-"));
  try {
    const goodSnapshot = {
      schema_version: "treasury-bills-snapshot/v1",
      snapshot_date: "2027-01-05",
      generated_at_utc: "2027-01-05T15:00:00.000Z",
      row_count: 1,
      rows: [normalizeTreasuryDirectRow(makeSampleTdRow())]
    };
    const initial = writeSnapshotSafely({
      snapshotsDir: tmpDir,
      snapshotDate: "2027-01-05",
      snapshot: goodSnapshot,
      allowOverwrite: false
    });

    const badSnapshot = {
      ...goodSnapshot,
      generated_at_utc: "2027-01-05T16:00:00.000Z",
      rows: [normalizeTreasuryDirectRow(makeSampleTdRow({ highPrice: "98.058668" }))]
    };

    assert.throws(
      () =>
        writeSnapshotSafely({
          snapshotsDir: tmpDir,
          snapshotDate: "2027-01-05",
          snapshot: badSnapshot,
          allowOverwrite: true,
          preCommitCheck() {
            throw new Error("Simulated golden check failure");
          }
        }),
      /Simulated golden check failure/
    );

    // Existing good snapshot file on disk must be byte-for-byte untouched
    assert.equal(fs.readFileSync(initial.snapshotPath, "utf8"), initial.snapshotText);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Refresh transition regression: simulated 2027-01-05 refresh where every pending bill is now priced keeps verify:fixtures green", () => {
  const srcSnapshotsDir = path.join(REPO_ROOT, "data", "snapshots");
  const origManifest = JSON.parse(
    fs.readFileSync(path.join(srcSnapshotsDir, "manifest.json"), "utf8")
  );
  const origSnap = JSON.parse(
    fs.readFileSync(path.join(srcSnapshotsDir, origManifest.snapshot_file), "utf8")
  );

  // Price every row still pending in the committed snapshot, as happens once its auction closes
  // (on 2026-12-27 these are 912797WB9, 912797WM5, 912797XP7; later refreshes may hold others or none).
  const pendingBefore = origSnap.rows.filter((r) => r.price_per100 === null).length;
  let pricedPendingCount = 0;
  const refreshedRows = origSnap.rows.map((r) => {
    if (r.price_per100 === null) {
      pricedPendingCount += 1;
      return {
        ...r,
        price_per100: "99.000000",
        investment_rate: "4.000",
        discount_rate: "3.950",
        pdf_results_filename: `R_${r.auction_date.replaceAll("-", "")}_9.pdf`
      };
    }
    return r;
  });
  assert.equal(pricedPendingCount, pendingBefore, "Every pending row must transition to priced");
  assert.equal(refreshedRows.filter((r) => r.price_per100 === null).length, 0);

  // Monotonic check MUST allow pending -> priced transitions cleanly
  assertMonotonicPriorSnapshot(origSnap.rows, refreshedRows);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "roll-receipt-2027-refresh-"));
  try {
    const refreshedSnap = {
      ...origSnap,
      snapshot_date: "2027-01-05",
      generated_at_utc: "2027-01-05T15:00:00.000Z",
      date_window: {
        issue_date_start: FETCH_START_DATE,
        issue_date_end: "2027-02-19"
      },
      rows: refreshedRows
    };
    const refreshedText = `${JSON.stringify(refreshedSnap, null, 2)}\n`;
    const refreshedSha = sha256Hex(refreshedText);
    fs.writeFileSync(path.join(tmpDir, "auctions-2027-01-05.json"), refreshedText, "utf8");
    fs.writeFileSync(
      path.join(tmpDir, "manifest.json"),
      `${JSON.stringify(
        {
          ...origManifest,
          snapshot_date: "2027-01-05",
          snapshot_file: "auctions-2027-01-05.json",
          sha256: refreshedSha,
          byte_length: Buffer.byteLength(refreshedText, "utf8"),
          priced_row_count: refreshedRows.length,
          pending_row_count: 0
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    // Run scripts/verify-fixtures.mjs against the 2027-01-05 refreshed manifest
    const stdout = execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "verify-fixtures.mjs")], {
      env: { ...process.env, ROLL_RECEIPT_SNAPSHOTS_DIR: tmpDir },
      encoding: "utf8"
    });
    assert.match(stdout, /ALL 23 fixture checks passed \(12\/12 refusal codes covered\)/, `Unexpected verify:fixtures output: ${stdout}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
