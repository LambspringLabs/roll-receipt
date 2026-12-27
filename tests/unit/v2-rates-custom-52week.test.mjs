import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sha256Hex } from "../../src/sha256.mjs";
import {
  computeRateDeltaTenthsBp,
  formatBpsFromTenths,
  formatCentsDecimal,
  formatRateMilli,
  formatSignedBpsDisplay,
  normalizeCustomPricePer100,
  parseRateMilli
} from "../../src/money.mjs";
import {
  SUPPORTED_TERMS_WEEKS,
  computeRollReceipt,
  validateAuctionRow,
  verifySnapshotText
} from "../../src/pair.mjs";
import {
  assertMonotonicPriorSnapshot,
  normalizeFiscalDataRow,
  normalizeRateString,
  normalizeTreasuryDirectRow,
  reconcileSources
} from "../../scripts/snapshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SNAPSHOTS_DIR = path.join(REPO_ROOT, "data", "snapshots");

const manifest = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS_DIR, "manifest.json"), "utf8"));
const snapshotText = fs.readFileSync(path.join(SNAPSHOTS_DIR, manifest.snapshot_file), "utf8");
const verified = verifySnapshotText(snapshotText, manifest.sha256, manifest.snapshot_file);

test("v2 rates: exact BigInt milli-percent parsing, formatting, and signed tenth-bp deltas", () => {
  assert.equal(parseRateMilli("3.970"), 3970n);
  assert.equal(parseRateMilli("0.000"), 0n);
  assert.equal(parseRateMilli("0.005"), 5n);
  assert.equal(parseRateMilli("12.345"), 12345n);

  assert.equal(formatRateMilli(3970n), "3.970");
  assert.equal(formatRateMilli(0n), "0.000");
  assert.equal(formatRateMilli(5n), "0.005");
  assert.equal(formatRateMilli(12345n), "12.345");

  // Positive, negative, and zero deltas
  assert.equal(computeRateDeltaTenthsBp("3.970", "4.669"), 699n);
  assert.equal(formatBpsFromTenths(699n), "69.9");
  assert.equal(formatSignedBpsDisplay(699n), "+69.9 bps");

  assert.equal(computeRateDeltaTenthsBp("4.185", "3.970"), -215n);
  assert.equal(formatBpsFromTenths(-215n), "-21.5");
  assert.equal(formatSignedBpsDisplay(-215n), "-21.5 bps");

  assert.equal(computeRateDeltaTenthsBp("3.970", "3.970"), 0n);
  assert.equal(formatBpsFromTenths(0n), "0.0");
  assert.equal(formatSignedBpsDisplay(0n), "0.0 bps");

  assert.equal(formatBpsFromTenths(143n), "14.3");
  assert.equal(formatSignedBpsDisplay(143n), "+14.3 bps");
  assert.equal(formatBpsFromTenths(-5n), "-0.5");
  assert.equal(formatSignedBpsDisplay(-5n), "-0.5 bps");

  // Plain decimal cents formatter
  assert.equal(formatCentsDecimal(19413n), "194.13");
  assert.equal(formatCentsDecimal(-3337n), "-33.37");
  assert.equal(formatCentsDecimal(0n), "0.00");
  assert.equal(formatCentsDecimal(-5n), "-0.05");

  // Reject hostile rate inputs
  for (const bad of [
    "3.97",
    "3.9700",
    "3",
    "-3.970",
    "+3.970",
    "03.970",
    " 3.970",
    "3.970 ",
    "3.97e0",
    3.97,
    null,
    undefined,
    ""
  ]) {
    assert.throws(
      () => parseRateMilli(bad),
      (err) => err && err.code === "INVALID_RATE_FORMAT",
      `Expected INVALID_RATE_FORMAT for ${JSON.stringify(bad)}`
    );
  }
});

test("v2 snapshot ingest: normalizes Fiscal Data 6-decimal rates, allows 0.000, and fails closed on conflicts or non-zero sub-milli digits", () => {
  assert.equal(normalizeRateString("4.259000", { allowUpTo6Decimals: true }), "4.259");
  assert.equal(normalizeRateString("4.25", { allowUpTo6Decimals: true }), "4.250");
  assert.equal(normalizeRateString("4", { allowUpTo6Decimals: true }), "4.000");
  assert.equal(normalizeRateString("0.000000", { allowUpTo6Decimals: true }), "0.000");
  assert.equal(normalizeRateString("0.000", { allowUpTo6Decimals: false }), "0.000");
  assert.equal(normalizeRateString(null, { allowUpTo6Decimals: true }), null);
  assert.equal(normalizeRateString("null", { allowUpTo6Decimals: true }), null);

  // Non-zero 4th-6th fractional digit MUST fail closed (never truncate or round)
  assert.throws(
    () => normalizeRateString("4.259100", { allowUpTo6Decimals: true }),
    /non-zero sub-milli precision/
  );
  assert.throws(
    () => normalizeRateString("4.259001", { allowUpTo6Decimals: true }),
    /non-zero sub-milli precision/
  );
  // TreasuryDirect >3 decimals fails closed
  assert.throws(
    () => normalizeRateString("4.2590", { allowUpTo6Decimals: false }),
    /Unexpected rate format/
  );

  const fdBase = {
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
    pdf_filenm_announcemt: "A_20260618_3.pdf"
  };
  const tdBase = {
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
    treasuryOfferingAnnouncementPressReleaseFileName: "A_20260618_3.pdf"
  };

  // Matching rates pass with overlap_rates_verified_exact = 1
  const ok = reconcileSources(
    [normalizeFiscalDataRow(fdBase)],
    [normalizeTreasuryDirectRow(tdBase)],
    { minRows: 1 }
  );
  assert.equal(ok.reconciliation.overlap_rates_verified_exact, 1);
  assert.equal(ok.reconciliation.conflicts, 0);
  assert.equal(ok.rows[0].investment_rate, "3.970");
  assert.equal(ok.rows[0].discount_rate, "3.840");

  // Investment rate conflict fails closed
  assert.throws(
    () =>
      reconcileSources(
        [normalizeFiscalDataRow({ ...fdBase, high_investment_rate: "3.971000" })],
        [normalizeTreasuryDirectRow(tdBase)],
        { minRows: 1 }
      ),
    /Cross-source investment_rate mismatch/
  );

  // Discount rate conflict fails closed
  assert.throws(
    () =>
      reconcileSources(
        [normalizeFiscalDataRow({ ...fdBase, high_discnt_rate: "3.845000" })],
        [normalizeTreasuryDirectRow(tdBase)],
        { minRows: 1 }
      ),
    /Cross-source discount_rate mismatch/
  );

  // Rate presence mismatch on mutually priced row fails closed
  assert.throws(
    () =>
      reconcileSources(
        [normalizeFiscalDataRow({ ...fdBase, high_investment_rate: null })],
        [normalizeTreasuryDirectRow(tdBase)],
        { minRows: 1 }
      ),
    /Cross-source investment_rate mismatch/
  );

  // Pending row carrying a non-null rate fails closed
  assert.throws(
    () =>
      normalizeTreasuryDirectRow({
        ...tdBase,
        highPrice: "",
        treasuryAuctionResultsPressReleaseFileName: "",
        investmentRate: "3.970"
      }),
    /null highPrice but non-null rate/
  );

  // Monotonic prior check blocks historical rate mutation on v2 snapshots
  const prior = ok.rows;
  const mutated = [{ ...ok.rows[0], investment_rate: "3.971" }];
  assert.throws(
    () => assertMonotonicPriorSnapshot(prior, mutated),
    /investment_rate 3\.970 -> 3\.971/
  );
});

test("v2 snapshot schema validation: every committed v2 priced row has validated investment_rate and discount_rate", () => {
  assert.equal(verified.ok, true);
  assert.equal(verified.snapshot.schema_version, "treasury-bills-snapshot/v2");
  const pricedRows = verified.snapshot.rows.filter((r) => r.price_per100 !== null);
  const pendingRows = verified.snapshot.rows.filter((r) => r.price_per100 === null);
  assert.ok(pricedRows.length >= 690);

  for (const row of pricedRows) {
    assert.match(row.investment_rate, /^(?:0|[1-9]\d*)\.\d{3}$/, `${row.cusip}|${row.issue_date} investment_rate`);
    assert.match(row.discount_rate, /^(?:0|[1-9]\d*)\.\d{3}$/, `${row.cusip}|${row.issue_date} discount_rate`);
  }
  for (const row of pendingRows) {
    assert.equal(row.investment_rate, null);
    assert.equal(row.discount_rate, null);
  }

  // v2 rejects rows missing investment_rate/discount_rate keys
  const missingRateRow = { ...pricedRows[0] };
  delete missingRateRow.investment_rate;
  assert.throws(
    () => validateAuctionRow(missingRateRow, 0, { schemaVersion: "treasury-bills-snapshot/v2" }),
    /missing required v2 field "investment_rate"/
  );
});

test("v2 52-week support: all 13 2026-maturing 52-week bills pair cleanly including Christmas and Thanksgiving shifts", () => {
  assert.deepEqual(SUPPORTED_TERMS_WEEKS, [4, 6, 8, 13, 17, 26, 52]);

  const w52In2026 = verified.snapshot.rows.filter(
    (r) => !r.is_cmb && r.term_weeks === 52 && r.maturity_date.startsWith("2026-")
  );
  assert.equal(w52In2026.length, 13);

  for (const row of w52In2026) {
    const res = computeRollReceipt({
      verifiedSnapshot: verified,
      cusip: row.cusip,
      issueDate: row.issue_date,
      faceCents: 1_000_000n
    });
    assert.equal(res.ok, true, `52-Week ${row.cusip}|${row.issue_date} failed: ${JSON.stringify(res.refusal)}`);
    assert.equal(res.receipt.old_leg.term_weeks, 52);
    assert.equal(res.receipt.new_leg.term_weeks, 52);
    assert.equal(res.receipt.new_leg.issue_date, res.receipt.old_leg.maturity_date);
    assert.equal(
      BigInt(res.receipt.amounts.cash_remaining_cents),
      BigInt(res.receipt.amounts.interest_earned_cents) +
        BigInt(res.receipt.amounts.replacement_delta_cents)
    );
  }

  // Thanksgiving 2026 52-week (Friday 2026-11-27 settlement)
  const thx = computeRollReceipt({
    verifiedSnapshot: verified,
    cusip: "912797SU2",
    issueDate: "2025-11-28",
    faceCents: 1_000_000n
  });
  assert.equal(thx.ok, true);
  assert.equal(thx.receipt.new_leg.cusip, "912797XC6");
  assert.equal(thx.receipt.new_leg.issue_date, "2026-11-27");
  assert.equal(thx.receipt.amounts.investment_rate_delta_bps, "97.5");
  assert.equal(thx.receipt.amounts.investment_rate_delta_display, "+97.5 bps");
});

test("v2 customOldPricePer100: validates bounds, flags pricing_basis & receipt_id, never masquerades as official", () => {
  assert.equal(normalizeCustomPricePer100("98.5"), "98.500000");
  assert.equal(normalizeCustomPricePer100(" 98.125 "), "98.125000");
  assert.equal(normalizeCustomPricePer100("0.000001"), "0.000001");
  assert.equal(normalizeCustomPricePer100("99.999999"), "99.999999");

  const official = computeRollReceipt({
    verifiedSnapshot: verified,
    cusip: "912797TC1",
    issueDate: "2026-06-25",
    faceCents: 1_000_000n
  });
  assert.equal(official.ok, true);
  assert.equal(official.receipt.pricing_basis, "official_auction");
  assert.equal(official.receipt.old_leg.is_custom_price, false);
  assert.equal(official.receipt.old_leg.official_price_per100, "98.058667");
  assert.equal(official.receipt.old_leg.effective_price_per100, "98.058667");

  // Custom secondary-market price (1..6 decimals normalized to 6 decimals)
  const custom = computeRollReceipt({
    verifiedSnapshot: verified,
    cusip: "912797TC1",
    issueDate: "2026-06-25",
    faceCents: 1_000_000n,
    customOldPricePer100: "98.25"
  });
  assert.equal(custom.ok, true);
  assert.equal(custom.receipt.pricing_basis, "custom_old_price");
  assert.equal(custom.receipt.old_leg.is_custom_price, true);
  assert.equal(custom.receipt.old_leg.official_price_per100, "98.058667");
  assert.equal(custom.receipt.old_leg.effective_price_per100, "98.250000");
  assert.equal(custom.receipt.old_leg.price_per100, "98.250000");
  assert.equal(custom.receipt.new_leg.is_custom_price, false);
  assert.equal(custom.receipt.amounts.cost_old_cents, "982500");
  assert.equal(custom.receipt.amounts.cost_new_cents, "977250");
  assert.equal(custom.receipt.amounts.interest_earned_cents, "17500");
  assert.equal(custom.receipt.amounts.cash_remaining_cents, "22750");
  assert.equal(custom.receipt.amounts.replacement_delta_cents, "5250");
  assert.notEqual(custom.receipt.receipt_id, official.receipt.receipt_id);
  assert.match(custom.receipt.explanation, /custom purchase price/);

  // Even if custom price numerically equals official price, pricing_basis & receipt_id MUST differ
  const customSameNum = computeRollReceipt({
    verifiedSnapshot: verified,
    cusip: "912797TC1",
    issueDate: "2026-06-25",
    faceCents: 1_000_000n,
    customOldPricePer100: "98.058667"
  });
  assert.equal(customSameNum.ok, true);
  assert.equal(customSameNum.receipt.pricing_basis, "custom_old_price");
  assert.equal(customSameNum.receipt.old_leg.is_custom_price, true);
  assert.notEqual(customSameNum.receipt.receipt_id, official.receipt.receipt_id);

  // Empty/null/undefined customOldPricePer100 is treated as omitted (official auction)
  for (const empty of [null, undefined, "", "   "]) {
    const res = computeRollReceipt({
      verifiedSnapshot: verified,
      cusip: "912797TC1",
      issueDate: "2026-06-25",
      faceCents: 1_000_000n,
      customOldPricePer100: empty
    });
    assert.equal(res.ok, true);
    assert.equal(res.receipt.receipt_id, official.receipt.receipt_id);
  }

  // Hostile custom prices refuse with CUSTOM_PRICE_INVALID and zero dollar figures
  const hostileCustom = [
    "100.000000",
    "100.0",
    "101.25",
    "0.000000",
    "0.0",
    "-98.5",
    "+98.5",
    "98",
    "98.1234567",
    "9.8e1",
    "$98.50",
    "098.5",
    "abc",
    98.5,
    true
  ];
  for (const bad of hostileCustom) {
    const res = computeRollReceipt({
      verifiedSnapshot: verified,
      cusip: "912797TC1",
      issueDate: "2026-06-25",
      faceCents: 1_000_000n,
      customOldPricePer100: bad
    });
    assert.equal(res.ok, false, `Expected CUSTOM_PRICE_INVALID for ${JSON.stringify(bad)}`);
    assert.equal(res.receipt, null);
    assert.equal(res.refusal.code, "CUSTOM_PRICE_INVALID");
    assert.equal(/\$\d/.test(JSON.stringify(res.refusal)), false, `Dollar leak on ${JSON.stringify(bad)}`);
  }
});

test("v2 backward compatibility: pinned v1 snapshot verifies and builds v2 receipts with null rates", () => {
  const v1Text = fs.readFileSync(path.join(SNAPSHOTS_DIR, "auctions-2026-12-26.json"), "utf8");
  const v1Sha = "b8c041eb538420ec8d9b67075de177cf63c4a19d8203f6a85d2fa932f2529b63";
  const v1Verified = verifySnapshotText(v1Text, v1Sha, "auctions-2026-12-26.json");
  assert.equal(v1Verified.ok, true);
  assert.equal(v1Verified.snapshot.schema_version, "treasury-bills-snapshot/v1");

  const res = computeRollReceipt({
    verifiedSnapshot: v1Verified,
    cusip: "912797TC1",
    issueDate: "2026-06-25",
    faceCents: 1_000_000n
  });
  assert.equal(res.ok, true);
  assert.equal(res.receipt.schema_version, "roll-receipt/v2");
  assert.equal(res.receipt.old_leg.investment_rate, null);
  assert.equal(res.receipt.amounts.investment_rate_delta_bps, null);
  assert.equal(res.receipt.amounts.investment_rate_delta_display, null);

  // Unknown schema version fails closed
  const badSchema = JSON.stringify({
    schema_version: "treasury-bills-snapshot/v99",
    snapshot_date: "2026-12-27",
    rows: []
  });
  const badRes = verifySnapshotText(badSchema, sha256Hex(badSchema), "bad.json");
  assert.equal(badRes.ok, false);
  assert.equal(badRes.refusal.code, "SNAPSHOT_HASH_MISMATCH");
});
