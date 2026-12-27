import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sha256Hex } from "../../src/sha256.mjs";
import {
  SUPPORTED_TERMS_WEEKS,
  computeRollReceipt,
  verifySnapshotText
} from "../../src/pair.mjs";
import {
  listChainStartAuctions,
  listRolloverDates,
  listRolloverPairs
} from "../../src/browse.mjs";
import {
  CHAIN_CSV_HEADERS,
  chainToCsv,
  computeRollChain,
  escapeCsvTextField,
  formatCsvNumericField
} from "../../src/chain.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SNAPSHOTS_DIR = path.join(REPO_ROOT, "data", "snapshots");

const manifest = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS_DIR, "manifest.json"), "utf8"));
const snapshotText = fs.readFileSync(path.join(SNAPSHOTS_DIR, manifest.snapshot_file), "utf8");
const verified = verifySnapshotText(snapshotText, manifest.sha256, manifest.snapshot_file);

test("browse: listRolloverPairs sorts newest settlement_date first, then term_weeks ascending, and 100% agree with computeRollReceipt", () => {
  const allPairs = listRolloverPairs(verified);
  assert.ok(allPairs.length >= 500, `Expected >=500 valid pairs, found ${allPairs.length}`);

  for (let i = 1; i < allPairs.length; i += 1) {
    const prev = allPairs[i - 1];
    const curr = allPairs[i];
    if (prev.settlement_date !== curr.settlement_date) {
      assert.ok(
        prev.settlement_date > curr.settlement_date,
        `Expected descending settlement_date: ${prev.settlement_date} vs ${curr.settlement_date}`
      );
    } else if (prev.term_weeks !== curr.term_weeks) {
      assert.ok(
        prev.term_weeks < curr.term_weeks,
        `Expected ascending term_weeks on ${prev.settlement_date}: ${prev.term_weeks} vs ${curr.term_weeks}`
      );
    }
  }

  // Every pair returned by listRolloverPairs must succeed with computeRollReceipt and match exact amounts + rates
  for (const pair of allPairs) {
    const receiptRes = computeRollReceipt({
      verifiedSnapshot: verified,
      cusip: pair.old_cusip,
      issueDate: pair.old_issue_date,
      faceCents: 1_000_000n
    });
    assert.equal(
      receiptRes.ok,
      true,
      `Pair ${pair.old_cusip}|${pair.old_issue_date} failed computeRollReceipt: ${JSON.stringify(receiptRes.refusal)}`
    );
    const r = receiptRes.receipt;
    assert.equal(pair.new_cusip, r.new_leg.cusip);
    assert.equal(pair.settlement_date, r.new_leg.issue_date);
    assert.equal(pair.preview_10k.interest_earned_cents, r.amounts.interest_earned_cents);
    assert.equal(pair.preview_10k.cash_remaining_cents, r.amounts.cash_remaining_cents);
    assert.equal(pair.preview_10k.replacement_delta_cents, r.amounts.replacement_delta_cents);
    assert.equal(pair.investment_rate_delta_bps, r.amounts.investment_rate_delta_bps);
    assert.equal(pair.investment_rate_delta_display, r.amounts.investment_rate_delta_display);
    assert.equal(pair.discount_rate_delta_bps, r.amounts.discount_rate_delta_bps);
  }

  // Filter checks: termWeeks, settlementDate, year, limit, offset, custom faceDollars
  const dec24Pairs = listRolloverPairs(verified, {
    settlementDate: "2026-12-24",
    faceDollars: "25000"
  });
  assert.ok(dec24Pairs.length >= 4);
  assert.ok(dec24Pairs.every((p) => p.settlement_date === "2026-12-24"));
  assert.equal(dec24Pairs[0].preview_10k.face_cents, "1000000");
  assert.equal(dec24Pairs[0].preview.face_cents, "2500000");

  const w52In2026 = listRolloverPairs(verified, { termWeeks: 52, year: 2026 });
  assert.equal(w52In2026.length, 13);
  assert.equal(w52In2026[0].settlement_date, "2026-12-24");
  assert.equal(w52In2026[0].old_cusip, "912797TC1");
  assert.equal(w52In2026[0].new_cusip, "912797XL6");

  const limited = listRolloverPairs(verified, { year: 2026, limit: 10, offset: 5 });
  assert.equal(limited.length, 10);
  assert.deepEqual(limited, listRolloverPairs(verified, { year: 2026 }).slice(5, 15));
});

test("browse: listRolloverDates and listChainStartAuctions filter and sort deterministically", () => {
  const dates2026 = listRolloverDates(verified, { year: 2026 });
  assert.ok(dates2026.length >= 50);
  for (let i = 1; i < dates2026.length; i += 1) {
    assert.ok(dates2026[i - 1] > dates2026[i], "Dates must be strictly descending");
  }
  assert.ok(dates2026.every((d) => d.startsWith("2026-")));

  // For every supported term, listChainStartAuctions(year: 2026) filters on MATURITY year (1099-INT Box 3)
  const expectedFirstStart = {
    4: { issue: "2025-12-09", maturity: "2026-01-06" },
    6: { issue: "2025-11-20", maturity: "2026-01-02" },
    8: { issue: "2025-11-12", maturity: "2026-01-06" },
    13: { issue: "2025-10-02", maturity: "2026-01-02" },
    17: { issue: "2025-09-09", maturity: "2026-01-06" },
    26: { issue: "2025-07-03", maturity: "2026-01-02" },
    52: { issue: "2025-01-23", maturity: "2026-01-22" }
  };

  for (const term of SUPPORTED_TERMS_WEEKS) {
    const starts = listChainStartAuctions(verified, { termWeeks: term, year: 2026 });
    assert.ok(starts.length >= 13, `Expected >=13 2026-maturing starts for ${term}-Week`);
    assert.equal(starts[0].issue_date, expectedFirstStart[term].issue, `${term}-Week first start issue_date`);
    assert.equal(starts[0].maturity_date, expectedFirstStart[term].maturity, `${term}-Week first start maturity_date`);
    for (let i = 1; i < starts.length; i += 1) {
      assert.ok(starts[i - 1].issue_date <= starts[i].issue_date, "Starts must be ascending");
    }
    assert.ok(starts.every((s) => s.maturity_year === "2026"));
  }

  // Invalid termWeeks rejects
  assert.throws(() => listChainStartAuctions(verified, { termWeeks: 10 }), /supported termWeeks/);
});

test("chain: EVERY valid 2026 auto-roll chain across all 7 terms satisfies exact telescoping identity and 1099-INT Box 3 maturity year", () => {
  let totalChainsChecked = 0;

  for (const term of SUPPORTED_TERMS_WEEKS) {
    const starts = listChainStartAuctions(verified, { termWeeks: term, year: 2026 });
    for (const start of starts) {
      const res = computeRollChain({
        verifiedSnapshot: verified,
        termWeeks: term,
        startIssueDate: start.issue_date,
        startCusip: start.cusip,
        faceCents: 1_000_000n,
        taxYear: 2026
      });
      assert.equal(
        res.ok,
        true,
        `Chain failed for ${term}-Week ${start.cusip}|${start.issue_date}: ${JSON.stringify(res.refusal)}`
      );

      const { chain } = res;
      assert.equal(chain.schema_version, "roll-chain/v1");
      assert.equal(chain.pricing_basis, "official_auction");
      assert.match(chain.chain_id, /^[0-9a-f]{64}$/);
      assert.equal(chain.summary.telescoping_check_passed, true);
      assert.ok(chain.hop_count >= 1);

      // Every hop must mature in calendar year 2026 (IRS 1099-INT Box 3 rule)
      assert.ok(chain.hops.every((h) => h.tax_year === "2026" && h.old_leg.maturity_date.startsWith("2026-")));
      assert.equal(chain.interest_by_tax_year.length, 1);
      assert.equal(chain.interest_by_tax_year[0].tax_year, "2026");

      // Independent BigInt verification of sums + telescoping identity
      const sumInterest = chain.hops.reduce((acc, h) => acc + BigInt(h.amounts.interest_earned_cents), 0n);
      const sumCash = chain.hops.reduce((acc, h) => acc + BigInt(h.amounts.cash_remaining_cents), 0n);
      const sumDelta = chain.hops.reduce((acc, h) => acc + BigInt(h.amounts.replacement_delta_cents), 0n);
      const firstCost = BigInt(chain.hops[0].amounts.cost_old_cents);
      const lastReplCost = BigInt(chain.hops[chain.hops.length - 1].amounts.cost_new_cents);

      assert.equal(sumInterest.toString(), chain.summary.total_interest_earned_cents);
      assert.equal(sumCash.toString(), chain.summary.total_cash_returned_cents);
      assert.equal(sumDelta.toString(), chain.summary.total_replacement_delta_cents);
      assert.equal(sumCash - sumInterest, firstCost - lastReplCost);
      assert.equal(chain.summary.telescoping_lhs_cents, (firstCost - lastReplCost).toString());
      assert.equal(chain.summary.telescoping_rhs_cents, (firstCost - lastReplCost).toString());

      // Valid yields across v2 snapshot
      assert.match(chain.summary.weighted_average_investment_rate, /^\d+\.\d{3}$/);
      assert.match(chain.summary.average_investment_rate, /^\d+\.\d{3}$/);
      assert.match(chain.summary.min_investment_rate, /^\d+\.\d{3}$/);
      assert.match(chain.summary.max_investment_rate, /^\d+\.\d{3}$/);

      totalChainsChecked += 1;
    }
  }

  assert.ok(totalChainsChecked >= 320, `Expected >=320 valid 2026 chains, checked ${totalChainsChecked}`);
});

test("chain: exact hop counts, stop reasons, deterministic chain_id, multi-year history, and customFirstPricePer100", () => {
  // 4-Week full 2026 chain: 13 rolls stopping cleanly at TAX_YEAR_BOUNDARY
  const w4 = computeRollChain({
    verifiedSnapshot: verified,
    termWeeks: 4,
    startIssueDate: "2025-12-09",
    faceDollars: "$10,000",
    taxYear: 2026
  });
  assert.equal(w4.ok, true);
  assert.equal(w4.chain.hop_count, 13);
  assert.equal(w4.chain.stop_reason, "TAX_YEAR_BOUNDARY");
  assert.equal(w4.chain.summary.total_holding_days, "364");

  // Determinism check
  const w4Repeat = computeRollChain({
    verifiedSnapshot: verified,
    termWeeks: "4",
    startIssueDate: "2025-12-09",
    faceCents: 1_000_000n,
    taxYear: "2026"
  });
  assert.equal(w4Repeat.ok, true);
  assert.equal(w4Repeat.chain.chain_id, w4.chain.chain_id);

  // 26-Week starting 2025-07-03: 2 completed rolls, stops early on PRICE_PENDING (912797VJ3 -> 912797XP7)
  const w26 = computeRollChain({
    verifiedSnapshot: verified,
    termWeeks: 26,
    startIssueDate: "2025-07-03",
    faceCents: 1_000_000n,
    taxYear: 2026
  });
  assert.equal(w26.ok, true);
  assert.equal(w26.chain.hop_count, 2);
  assert.equal(w26.chain.stop_reason, "PRICE_PENDING");
  assert.equal(w26.chain.stop_context.replacement_cusip, "912797XP7");

  // Full snapshot history (taxYear omitted) spans 2025 + 2026 and breaks down interest_by_tax_year cleanly
  const w52Full = computeRollChain({
    verifiedSnapshot: verified,
    termWeeks: 52,
    startIssueDate: "2024-12-26",
    faceCents: 1_000_000n
  });
  assert.equal(w52Full.ok, true);
  assert.equal(w52Full.chain.hop_count, 2); // 912797NU7 -> 912797TC1 -> 912797XL6
  assert.equal(w52Full.chain.stop_reason, "NO_REPLACEMENT");
  assert.deepEqual(
    w52Full.chain.interest_by_tax_year.map((y) => y.tax_year),
    ["2025", "2026"]
  );
  assert.equal(w52Full.chain.summary.telescoping_check_passed, true);

  // Starting in 2024-12-26 with taxYear: 2026 skips the 2025 maturity and includes ONLY the 2026 roll
  const w52Tax2026 = computeRollChain({
    verifiedSnapshot: verified,
    termWeeks: 52,
    startIssueDate: "2024-12-26",
    faceCents: 1_000_000n,
    taxYear: 2026
  });
  assert.equal(w52Tax2026.ok, true);
  assert.equal(w52Tax2026.chain.hop_count, 1);
  assert.equal(w52Tax2026.chain.parameters.pre_tax_year_hops_skipped, 1);
  assert.equal(w52Tax2026.chain.hops[0].old_leg.cusip, "912797TC1");
  assert.equal(w52Tax2026.chain.hops[0].new_leg.cusip, "912797XL6");
  assert.equal(w52Tax2026.chain.summary.telescoping_check_passed, true);

  // Custom first purchase price applies ONLY to hop 1 and preserves exact telescoping identity
  const w4Custom = computeRollChain({
    verifiedSnapshot: verified,
    termWeeks: 4,
    startIssueDate: "2025-12-09",
    faceCents: 1_000_000n,
    taxYear: 2026,
    customFirstPricePer100: "99.75"
  });
  assert.equal(w4Custom.ok, true);
  assert.equal(w4Custom.chain.pricing_basis, "custom_first_price");
  assert.equal(w4Custom.chain.hops[0].old_leg.is_custom_price, true);
  assert.equal(w4Custom.chain.hops[0].old_leg.effective_price_per100, "99.750000");
  assert.equal(w4Custom.chain.hops[1].old_leg.is_custom_price, false);
  assert.equal(w4Custom.chain.summary.telescoping_check_passed, true);
  assert.notEqual(w4Custom.chain.chain_id, w4.chain.chain_id);

  // Custom first price with pre-tax-year start refuses cleanly
  const badCustomPreYear = computeRollChain({
    verifiedSnapshot: verified,
    termWeeks: 52,
    startIssueDate: "2024-12-26",
    faceCents: 1_000_000n,
    taxYear: 2026,
    customFirstPricePer100: "96.00"
  });
  assert.equal(badCustomPreYear.ok, false);
  assert.equal(badCustomPreYear.refusal.code, "CUSTOM_PRICE_INVALID");
});

test("chain: synthetic ISSUE_DATE_GAP and MULTIPLE_REPLACEMENTS stop reasons after hop 1", () => {
  const row = (overrides) => ({
    cusip: "912796BB4",
    security_type: "Bill",
    security_term: "4-Week",
    term_weeks: 4,
    auction_date: "2026-01-02",
    issue_date: "2026-01-06",
    maturity_date: "2026-02-03",
    price_per100: "99.700000",
    investment_rate: "3.900",
    discount_rate: "3.850",
    reopening: false,
    is_cmb: false,
    pdf_results_filename: "R_20260102_1.pdf",
    pdf_announcement_filename: null,
    source: "synthetic",
    ...overrides
  });

  // Gap after hop 1: bill 2 matures 2026-03-03, nearest bill settles 2026-03-05 (+2 days)
  const gapSnapText = JSON.stringify({
    schema_version: "treasury-bills-snapshot/v2",
    snapshot_date: "2026-12-27",
    rows: [
      row(),
      row({
        cusip: "912796CC1",
        auction_date: "2026-01-29",
        issue_date: "2026-02-03",
        maturity_date: "2026-03-03",
        price_per100: "99.710000",
        pdf_results_filename: "R_20260129_1.pdf"
      }),
      row({
        cusip: "912796DD8",
        auction_date: "2026-03-02",
        issue_date: "2026-03-05",
        maturity_date: "2026-04-02",
        price_per100: "99.720000",
        pdf_results_filename: "R_20260302_1.pdf"
      })
    ]
  });
  const gapRes = computeRollChain({
    rawSnapshotText: gapSnapText,
    expectedSha256: sha256Hex(gapSnapText),
    termWeeks: 4,
    startIssueDate: "2026-01-06",
    faceCents: 1_000_000n
  });
  assert.equal(gapRes.ok, true);
  assert.equal(gapRes.chain.hop_count, 1);
  assert.equal(gapRes.chain.stop_reason, "ISSUE_DATE_GAP");
  assert.equal(gapRes.chain.stop_context.nearest_issue_date, "2026-03-05");

  // Multiple replacements after hop 1
  const multiSnapText = JSON.stringify({
    schema_version: "treasury-bills-snapshot/v2",
    snapshot_date: "2026-12-27",
    rows: [
      row(),
      row({
        cusip: "912796CC1",
        auction_date: "2026-01-29",
        issue_date: "2026-02-03",
        maturity_date: "2026-03-03",
        price_per100: "99.710000",
        pdf_results_filename: "R_20260129_1.pdf"
      }),
      row({
        cusip: "912796DD8",
        auction_date: "2026-02-26",
        issue_date: "2026-03-03",
        maturity_date: "2026-03-31",
        price_per100: "99.720000",
        pdf_results_filename: "R_20260226_1.pdf"
      }),
      row({
        cusip: "912796EE5",
        auction_date: "2026-02-26",
        issue_date: "2026-03-03",
        maturity_date: "2026-03-31",
        price_per100: "99.720000",
        pdf_results_filename: "R_20260226_2.pdf"
      })
    ]
  });
  const multiRes = computeRollChain({
    rawSnapshotText: multiSnapText,
    expectedSha256: sha256Hex(multiSnapText),
    termWeeks: 4,
    startIssueDate: "2026-01-06",
    faceCents: 1_000_000n
  });
  assert.equal(multiRes.ok, true);
  assert.equal(multiRes.chain.hop_count, 1);
  assert.equal(multiRes.chain.stop_reason, "MULTIPLE_REPLACEMENTS");
});

test("chainToCsv: RFC-4180 quoting, formula-injection protection on text fields, and uncorrupted negative numeric columns", () => {
  // Direct text-field formula-injection neutralization tests
  assert.equal(escapeCsvTextField("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
  assert.equal(escapeCsvTextField("+1+1"), "'+1+1");
  assert.equal(escapeCsvTextField("-1+1"), "'-1+1");
  assert.equal(escapeCsvTextField("@SUM(A1:A2)"), "'@SUM(A1:A2)");
  assert.equal(escapeCsvTextField("\t=1+1"), "'\t=1+1");
  assert.equal(escapeCsvTextField("\r=1+1"), "\"'\r=1+1\"");
  assert.equal(escapeCsvTextField("  =1+1"), "'  =1+1");
  // RFC-4180 quoting with commas, quotes, newlines
  assert.equal(escapeCsvTextField('hello, "world"'), '"hello, ""world"""');
  assert.equal(escapeCsvTextField("=1,2"), "\"'=1,2\"");
  // Normal text untouched
  assert.equal(escapeCsvTextField("912797TC1"), "912797TC1");
  assert.equal(escapeCsvTextField("26-Week"), "26-Week");

  // Numeric fields preserve negatives cleanly without apostrophe and reject formulas
  assert.equal(formatCsvNumericField("-33.37"), "-33.37");
  assert.equal(formatCsvNumericField("-21.5"), "-21.5");
  assert.equal(formatCsvNumericField("0.00"), "0.00");
  assert.equal(formatCsvNumericField("194.13"), "194.13");
  assert.throws(() => formatCsvNumericField("+33.37"), /Invalid numeric CSV field/);
  assert.throws(() => formatCsvNumericField("-$33.37"), /Invalid numeric CSV field/);
  assert.throws(() => formatCsvNumericField("=1+1"), /Invalid numeric CSV field/);

  // Real 4-Week 2026 chain (contains both positive and negative deltas and bps changes!)
  const w4 = computeRollChain({
    verifiedSnapshot: verified,
    termWeeks: 4,
    startIssueDate: "2025-12-09",
    faceCents: 1_000_000n,
    taxYear: 2026
  });
  assert.equal(w4.ok, true);

  const csv = chainToCsv(w4.chain);
  assert.ok(csv.endsWith("\r\n"), "CSV must use CRLF line endings");
  const lines = csv.trimEnd().split("\r\n");
  assert.equal(lines.length, w4.chain.hop_count + 1);
  assert.equal(lines[0], CHAIN_CSV_HEADERS.join(","));

  const deltaIdx = CHAIN_CSV_HEADERS.indexOf("replacement_delta_usd");
  const bpsIdx = CHAIN_CSV_HEADERS.indexOf("investment_rate_delta_bps");
  let sawNegativeDelta = false;
  let sawNegativeBps = false;

  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split(",");
    assert.equal(cols.length, CHAIN_CSV_HEADERS.length);
    // Numeric columns must never have leading apostrophe, $, or +
    assert.match(cols[deltaIdx], /^-?\d+\.\d{2}$/);
    assert.match(cols[bpsIdx], /^-?\d+\.\d$/);
    if (cols[deltaIdx].startsWith("-")) sawNegativeDelta = true;
    if (cols[bpsIdx].startsWith("-")) sawNegativeBps = true;
  }
  assert.equal(sawNegativeDelta, true, "4-Week 2026 chain should include negative replacement_delta_usd rows");
  assert.equal(sawNegativeBps, true, "4-Week 2026 chain should include negative investment_rate_delta_bps rows");

  // Passing the { ok, chain } wrapper directly also works
  assert.equal(chainToCsv(w4), csv);

  // Poisoned text field in a cloned chain gets neutralized while numeric fields stay untouched
  const poisoned = structuredClone(w4.chain);
  poisoned.hops[0].old_leg.security_term = "=HYPERLINK(\"http://evil\")";
  poisoned.hops[0].old_leg.pdf_results_url = "+cmd|' /C calc'!A0,extra";
  const safeCsv = chainToCsv(poisoned);
  assert.ok(safeCsv.includes("\"'=HYPERLINK(\"\"http://evil\"\")\""));
  assert.ok(safeCsv.includes("\"'+cmd|' /C calc'!A0,extra\""));
});

test("chain + browse: v1 pinned snapshot compatibility and fail-closed chain refusals with zero dollar figures", () => {
  const v1Text = fs.readFileSync(path.join(SNAPSHOTS_DIR, "auctions-2026-12-26.json"), "utf8");
  const v1Sha = "b8c041eb538420ec8d9b67075de177cf63c4a19d8203f6a85d2fa932f2529b63";
  const v1Verified = verifySnapshotText(v1Text, v1Sha, "auctions-2026-12-26.json");
  assert.equal(v1Verified.ok, true);

  const v1Chain = computeRollChain({
    verifiedSnapshot: v1Verified,
    termWeeks: 4,
    startIssueDate: "2025-12-09",
    faceCents: 1_000_000n,
    taxYear: 2026
  });
  assert.equal(v1Chain.ok, true);
  assert.equal(v1Chain.chain.summary.telescoping_check_passed, true);
  assert.equal(v1Chain.chain.summary.weighted_average_investment_rate, null);
  const v1Csv = chainToCsv(v1Chain.chain);
  assert.equal(v1Csv.trimEnd().split("\r\n").length, v1Chain.chain.hop_count + 1);

  // Fail-closed chain refusals contain zero dollar figures
  const refusalCases = [
    { params: { verifiedSnapshot: verified, termWeeks: 10, startIssueDate: "2025-12-09", faceCents: 1_000_000n }, code: "TERM_UNSUPPORTED" },
    { params: { verifiedSnapshot: verified, termWeeks: 4, startIssueDate: "2025-12-09", faceDollars: "150" }, code: "FACE_NOT_MULTIPLE_OF_100" },
    { params: { verifiedSnapshot: verified, termWeeks: 4, startIssueDate: "2025-12-09", faceCents: 1_000_000n, taxYear: "abc" }, code: "INVALID_TAX_YEAR" },
    { params: { verifiedSnapshot: verified, termWeeks: 4, startIssueDate: "2025-12-09", faceCents: 1_000_000n, customFirstPricePer100: "100.00" }, code: "CUSTOM_PRICE_INVALID" },
    { params: { verifiedSnapshot: verified, termWeeks: 26, startIssueDate: "2026-07-02", faceCents: 1_000_000n, taxYear: 2026 }, code: "PRICE_PENDING" },
    { params: { verifiedSnapshot: verified, termWeeks: 26, startIssueDate: "2026-12-24", faceCents: 1_000_000n, taxYear: 2026 }, code: "NO_HOPS_IN_TAX_YEAR" }
  ];
  for (const c of refusalCases) {
    const res = computeRollChain(c.params);
    assert.equal(res.ok, false, `Expected refusal ${c.code}`);
    assert.equal(res.chain, null);
    assert.equal(res.refusal.code, c.code);
    assert.equal(/\$\d/.test(JSON.stringify(res.refusal)), false, `Dollar leak in ${c.code}`);
  }
});
