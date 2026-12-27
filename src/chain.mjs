/**
 * Full-Year Auto-Roll Chain & IRS 1099-INT Box 3 Reconciler + RFC-4180 CSV Exporter.
 *
 * Tax-year rule:
 *   US Treasury bill discount interest is recognized on Form 1099-INT Box 3 in the
 *   calendar year the bill MATURES (not when purchased).
 *
 * Telescoping identity (verified fail-closed on every chain):
 *   total_cash_returned_cents - total_interest_earned_cents === first_cost_cents - last_replacement_cost_cents
 *
 * Zero binary floating-point arithmetic anywhere in this module.
 */

import { sha256Hex } from "./sha256.mjs";
import { validateCusip } from "./cusip.mjs";
import {
  MoneyError,
  computeRolloverAmounts,
  formatCents,
  formatCentsDecimal,
  formatRateMilli,
  formatSignedCents,
  parseRateMilli,
  roundHalfUpDiv
} from "./money.mjs";
import {
  SUPPORTED_TERMS_WEEKS,
  isValidCalendarDate,
  isoDateToDayIndex,
  resolveFaceCents,
  resolveOptionalCustomPrice,
  verifySnapshotText
} from "./pair.mjs";
import {
  buildReceipt,
  canonicalJson
} from "./receipt.mjs";

const SUPPORTED_TERMS_SET = new Set(SUPPORTED_TERMS_WEEKS);
const YEAR_RE = /^\d{4}$/;
const STRICT_CSV_NUMERIC_RE = /^-?\d+(?:\.\d+)?$/;
const CSV_FORMULA_PREFIX_RE = /^(?:[\t\r\n ]*[=+\-@]|[\t\r])/;

export const CHAIN_STOP_REASONS = Object.freeze([
  "TAX_YEAR_BOUNDARY",
  "PRICE_PENDING",
  "NO_REPLACEMENT",
  "ISSUE_DATE_GAP",
  "MULTIPLE_REPLACEMENTS"
]);

function refuseChain(code, message, details = {}) {
  return {
    ok: false,
    refusal: {
      code,
      message,
      ...details
    },
    chain: null
  };
}

function normalizeTermWeeksInput(termWeeks) {
  if (typeof termWeeks === "number" && Number.isInteger(termWeeks)) {
    return termWeeks;
  }
  if (typeof termWeeks === "string" && /^\d+$/.test(termWeeks.trim())) {
    return parseInt(termWeeks.trim(), 10);
  }
  return null;
}

function normalizeOptionalTaxYear(taxYear) {
  if (taxYear === undefined || taxYear === null || taxYear === "") {
    return { ok: true, value: null };
  }
  if (typeof taxYear === "number" && Number.isInteger(taxYear) && taxYear >= 1900 && taxYear <= 2100) {
    return { ok: true, value: String(taxYear) };
  }
  if (typeof taxYear === "string" && YEAR_RE.test(taxYear.trim())) {
    const parsed = parseInt(taxYear.trim(), 10);
    if (parsed >= 1900 && parsed <= 2100) {
      return { ok: true, value: taxYear.trim() };
    }
  }
  return {
    ok: false,
    message: `Invalid taxYear "${String(taxYear)}": expected a 4-digit calendar year between 1900 and 2100.`
  };
}

function findNextLeg(curr, sameTermNonCmb, snapshotDate) {
  const exactReplacements = sameTermNonCmb.filter((r) => r.issue_date === curr.maturity_date);

  if (exactReplacements.length > 1) {
    return {
      ok: false,
      code: "MULTIPLE_REPLACEMENTS",
      message: `Found ${exactReplacements.length} non-CMB ${curr.security_term} replacement bills settling on ${curr.maturity_date}. Refusing to guess.`,
      context: {
        maturing_cusip: curr.cusip,
        maturing_issue_date: curr.issue_date,
        maturity_date: curr.maturity_date,
        replacement_cusips: exactReplacements.map((r) => r.cusip)
      }
    };
  }

  if (exactReplacements.length === 0) {
    const matDay = isoDateToDayIndex(curr.maturity_date);
    const nearby = sameTermNonCmb
      .map((r) => ({ row: r, deltaDays: isoDateToDayIndex(r.issue_date) - matDay }))
      .filter((entry) => entry.deltaDays !== 0n && entry.deltaDays >= -3n && entry.deltaDays <= 4n)
      .sort((a, b) => {
        const absA = a.deltaDays < 0n ? -a.deltaDays : a.deltaDays;
        const absB = b.deltaDays < 0n ? -b.deltaDays : b.deltaDays;
        return absA < absB ? -1 : absA > absB ? 1 : 0;
      });

    if (nearby.length > 0) {
      const nearest = nearby[0];
      return {
        ok: false,
        code: "ISSUE_DATE_GAP",
        message: `No ${curr.security_term} bill settled on maturity date ${curr.maturity_date}; nearest same-term issue date is ${nearest.row.issue_date} (${nearest.row.cusip}). Refusing to bridge a settlement date gap.`,
        context: {
          maturing_cusip: curr.cusip,
          maturing_issue_date: curr.issue_date,
          maturity_date: curr.maturity_date,
          nearest_issue_date: nearest.row.issue_date,
          nearest_cusip: nearest.row.cusip
        }
      };
    }

    return {
      ok: false,
      code: "NO_REPLACEMENT",
      message: `No ${curr.security_term} replacement bill with issue date ${curr.maturity_date} is present in snapshot ${snapshotDate}.`,
      context: {
        maturing_cusip: curr.cusip,
        maturing_issue_date: curr.issue_date,
        maturity_date: curr.maturity_date
      }
    };
  }

  const next = exactReplacements[0];
  if (next.price_per100 === null) {
    return {
      ok: false,
      code: "PRICE_PENDING",
      message: `Replacement bill ${next.cusip} (${next.security_term}, issue date ${next.issue_date}) has been announced, but its auction price is not yet published.`,
      context: {
        maturing_cusip: curr.cusip,
        maturing_issue_date: curr.issue_date,
        maturity_date: curr.maturity_date,
        replacement_cusip: next.cusip,
        replacement_issue_date: next.issue_date
      }
    };
  }

  return { ok: true, row: next };
}

/**
 * Walk a verified Treasury bill auto-roll chain and compute exact BigInt 1099-INT Box 3 sums
 * and telescoping reconciliation.
 *
 * Accepts either `verifiedSnapshot` or `rawSnapshotText + expectedSha256`.
 */
export function computeRollChain({
  rawSnapshotText,
  expectedSha256,
  snapshotFile,
  verifiedSnapshot,
  termWeeks,
  startIssueDate,
  startCusip = null,
  faceDollars,
  faceCents,
  taxYear = null,
  customFirstPricePer100 = null
}) {
  // 1. Verify snapshot hash fail-closed
  let snapResult;
  if (rawSnapshotText !== undefined || expectedSha256 !== undefined) {
    snapResult = verifySnapshotText(rawSnapshotText, expectedSha256, snapshotFile);
  } else if (verifiedSnapshot && verifiedSnapshot.ok === true && verifiedSnapshot.snapshot && verifiedSnapshot.meta) {
    snapResult = verifiedSnapshot;
  } else {
    return refuseChain("SNAPSHOT_HASH_MISMATCH", "No verified snapshot and SHA-256 manifest provided.");
  }
  if (!snapResult.ok) {
    return refuseChain(snapResult.refusal.code, snapResult.refusal.message, snapResult.refusal);
  }

  const { snapshot, meta } = snapResult;

  // 2. Validate termWeeks
  const parsedTermWeeks = normalizeTermWeeksInput(termWeeks);
  if (parsedTermWeeks === null || !SUPPORTED_TERMS_SET.has(parsedTermWeeks)) {
    return refuseChain(
      "TERM_UNSUPPORTED",
      `Term "${String(termWeeks)}" is outside the supported weekly rollover terms (4, 6, 8, 13, 17, 26, 52 weeks).`,
      { term_weeks: termWeeks }
    );
  }

  // 3. Validate face value
  const faceRes = resolveFaceCents({ faceCents, faceDollars });
  if (!faceRes.ok) {
    return refuseChain("FACE_NOT_MULTIPLE_OF_100", faceRes.message);
  }
  const validFaceCents = faceRes.value;

  // 4. Validate optional taxYear
  const taxYearRes = normalizeOptionalTaxYear(taxYear);
  if (!taxYearRes.ok) {
    return refuseChain("INVALID_TAX_YEAR", taxYearRes.message);
  }
  const taxYearStr = taxYearRes.value;

  // 5. Validate optional customFirstPricePer100
  const customPriceRes = resolveOptionalCustomPrice(customFirstPricePer100);
  if (!customPriceRes.ok) {
    return refuseChain("CUSTOM_PRICE_INVALID", customPriceRes.message);
  }
  const normalizedCustomFirstPrice = customPriceRes.value;

  // 6. Validate startIssueDate and optional startCusip
  const trimmedStartDate = typeof startIssueDate === "string" ? startIssueDate.trim() : "";
  if (!isValidCalendarDate(trimmedStartDate)) {
    return refuseChain(
      "CUSIP_NOT_IN_SNAPSHOT",
      `Invalid or missing startIssueDate "${String(startIssueDate ?? "")}": expected a valid YYYY-MM-DD auction issue date.`
    );
  }

  let normalizedStartCusip = null;
  if (startCusip !== undefined && startCusip !== null && String(startCusip).trim() !== "") {
    const cusipCheck = validateCusip(startCusip);
    if (!cusipCheck.ok) {
      return refuseChain("CUSIP_CHECK_DIGIT", cusipCheck.reason, { cusip: String(startCusip) });
    }
    normalizedStartCusip = cusipCheck.cusip;
  }

  // 7. Locate starting auction row
  const sameTermAll = snapshot.rows.filter((r) => r.term_weeks === parsedTermWeeks);
  const sameTermNonCmb = sameTermAll.filter((r) => !r.is_cmb);

  let startCandidates = sameTermNonCmb.filter((r) => r.issue_date === trimmedStartDate);
  if (normalizedStartCusip !== null) {
    startCandidates = startCandidates.filter((r) => r.cusip === normalizedStartCusip);
    if (startCandidates.length === 0) {
      const cmbMatch = snapshot.rows.find(
        (r) => r.cusip === normalizedStartCusip && r.issue_date === trimmedStartDate && r.is_cmb
      );
      if (cmbMatch) {
        return refuseChain(
          "CMB_EXCLUDED",
          `CUSIP ${cmbMatch.cusip} (${cmbMatch.security_term}, issued ${cmbMatch.issue_date}) is a Cash Management Bill and cannot start an auto-roll chain.`,
          { cusip: cmbMatch.cusip, issue_date: cmbMatch.issue_date }
        );
      }
    }
  }

  if (startCandidates.length === 0) {
    return refuseChain(
      "CUSIP_NOT_IN_SNAPSHOT",
      `No non-CMB ${parsedTermWeeks}-Week auction found with issue date ${trimmedStartDate}` +
      (normalizedStartCusip ? ` and CUSIP ${normalizedStartCusip}` : "") +
      ` in snapshot ${meta.snapshot_date}.`,
      { term_weeks: parsedTermWeeks, issue_date: trimmedStartDate, cusip: normalizedStartCusip }
    );
  }

  if (startCandidates.length > 1) {
    return refuseChain(
      "AMBIGUOUS_PURCHASE_AUCTION",
      `Multiple non-CMB ${parsedTermWeeks}-Week auctions settled on ${trimmedStartDate}. Supply startCusip to disambiguate.`,
      {
        issue_date: trimmedStartDate,
        candidates: startCandidates.map((r) => ({
          cusip: r.cusip,
          issue_date: r.issue_date,
          maturity_date: r.maturity_date,
          security_term: r.security_term
        }))
      }
    );
  }

  const startLeg = startCandidates[0];
  if (startLeg.price_per100 === null) {
    return refuseChain(
      "PRICE_PENDING",
      `Starting bill ${startLeg.cusip} (${startLeg.security_term}, issue date ${startLeg.issue_date}) does not yet have a published auction price.`,
      { cusip: startLeg.cusip, issue_date: startLeg.issue_date, leg: "start" }
    );
  }

  // If taxYear is specified and startLeg matures strictly before taxYear, a custom first price
  // for that earlier-year bill does not apply to any leg maturing in taxYear.
  const startMatYear = startLeg.maturity_date.slice(0, 4);
  if (taxYearStr !== null && startMatYear < taxYearStr && normalizedCustomFirstPrice !== null) {
    return refuseChain(
      "CUSTOM_PRICE_INVALID",
      `Custom purchase price applies to the starting bill (${startLeg.cusip}, maturing ${startLeg.maturity_date}), which matures before requested tax year ${taxYearStr}.`
    );
  }

  // 8. Walk exact verified hops
  const hops = [];
  let curr = startLeg;
  const visited = new Set();
  let preTaxYearHopsSkipped = 0;
  let stopReason = null;
  let stopDetail = "";
  let stopContext = {};

  while (true) {
    const key = `${curr.cusip}|${curr.issue_date}`;
    if (visited.has(key)) {
      throw new Error(`Cycle detected in Treasury bill chain at ${key}.`);
    }
    visited.add(key);

    const holdingDays = isoDateToDayIndex(curr.maturity_date) - isoDateToDayIndex(curr.issue_date);
    if (holdingDays <= 0n) {
      throw new Error(`Non-positive holding period for ${key} (${curr.issue_date} -> ${curr.maturity_date}).`);
    }

    const currMatYear = curr.maturity_date.slice(0, 4);

    // IRS 1099-INT Box 3 boundary: stop before rolling a bill that matures AFTER taxYear
    if (taxYearStr !== null && currMatYear > taxYearStr) {
      stopReason = "TAX_YEAR_BOUNDARY";
      stopDetail =
        `Reached end of ${taxYearStr} tax year: next maturing bill ${curr.cusip} ` +
        `(issued ${curr.issue_date}, matures ${curr.maturity_date}) recognizes interest in ${currMatYear}.`;
      stopContext = {
        tax_year: taxYearStr,
        next_cusip: curr.cusip,
        next_issue_date: curr.issue_date,
        next_maturity_date: curr.maturity_date,
        next_maturity_year: currMatYear
      };
      break;
    }

    const nextLookup = findNextLeg(curr, sameTermNonCmb, meta.snapshot_date);
    if (!nextLookup.ok) {
      stopReason = nextLookup.code;
      stopDetail = nextLookup.message;
      stopContext = nextLookup.context;
      break;
    }

    const next = nextLookup.row;

    // If taxYear is specified and this bill matured BEFORE taxYear, advance without mixing
    // prior-year interest into the requested taxYear totals.
    if (taxYearStr !== null && currMatYear < taxYearStr) {
      preTaxYearHopsSkipped += 1;
      curr = next;
      continue;
    }

    const customPriceForHop =
      hops.length === 0 && preTaxYearHopsSkipped === 0 ? normalizedCustomFirstPrice : null;
    const effectiveOldPrice = customPriceForHop ?? curr.price_per100;

    const amounts = computeRolloverAmounts({
      faceCents: validFaceCents,
      oldPricePer100: effectiveOldPrice,
      newPricePer100: next.price_per100
    });

    const receipt = buildReceipt({
      oldLeg: curr,
      newLeg: next,
      amounts,
      snapshotMeta: meta,
      customOldPricePer100: customPriceForHop
    });

    hops.push({
      hop_number: hops.length + 1,
      settlement_date: curr.maturity_date,
      tax_year: currMatYear,
      holding_days: holdingDays.toString(),
      receipt_id: receipt.receipt_id,
      pricing_basis: receipt.pricing_basis,
      old_leg: receipt.old_leg,
      new_leg: receipt.new_leg,
      amounts: receipt.amounts
    });

    curr = next;
  }

  // Fail closed when zero verified hops completed
  if (hops.length === 0) {
    if (stopReason === "TAX_YEAR_BOUNDARY") {
      return refuseChain(
        "NO_HOPS_IN_TAX_YEAR",
        `Starting bill ${startLeg.cusip} (issued ${startLeg.issue_date}, matures ${startLeg.maturity_date}) has no maturities in tax year ${taxYearStr}.`,
        stopContext
      );
    }
    return refuseChain(stopReason, stopDetail, stopContext);
  }

  // 9. Exact BigInt aggregation, adjacency check, telescoping identity verification, and yield stats
  let totalInterestEarnedCents = 0n;
  let totalCashReturnedCents = 0n;
  let totalReplacementDeltaCents = 0n;
  let totalHoldingDays = 0n;

  let allHaveInvestmentRate = true;
  let weightedRateNumerator = 0n;
  let simpleRateSum = 0n;
  let minRateMilli = null;
  let maxRateMilli = null;

  const byTaxYearMap = new Map();

  for (let i = 0; i < hops.length; i += 1) {
    const hop = hops[i];
    const costOld = BigInt(hop.amounts.cost_old_cents);
    const costNew = BigInt(hop.amounts.cost_new_cents);
    const interest = BigInt(hop.amounts.interest_earned_cents);
    const cash = BigInt(hop.amounts.cash_remaining_cents);
    const delta = BigInt(hop.amounts.replacement_delta_cents);
    const days = BigInt(hop.holding_days);

    if (cash !== interest + delta) {
      throw new MoneyError(
        "IDENTITY_INVARIANT_VIOLATION",
        `Hop ${hop.hop_number} violated cent identity: cash !== interest + delta.`
      );
    }

    if (i > 0) {
      const prev = hops[i - 1];
      if (
        prev.new_leg.cusip !== hop.old_leg.cusip ||
        prev.new_leg.issue_date !== hop.old_leg.issue_date ||
        BigInt(prev.amounts.cost_new_cents) !== costOld
      ) {
        throw new MoneyError(
          "TELESCOPING_INVARIANT_VIOLATION",
          `Chain continuity broke between hop ${i} and hop ${i + 1}.`
        );
      }
    }

    totalInterestEarnedCents += interest;
    totalCashReturnedCents += cash;
    totalReplacementDeltaCents += delta;
    totalHoldingDays += days;

    let yr = byTaxYearMap.get(hop.tax_year);
    if (!yr) {
      yr = {
        tax_year: hop.tax_year,
        hop_count: 0,
        interest: 0n,
        cash: 0n,
        delta: 0n
      };
      byTaxYearMap.set(hop.tax_year, yr);
    }
    yr.hop_count += 1;
    yr.interest += interest;
    yr.cash += cash;
    yr.delta += delta;

    if (hop.old_leg.investment_rate === null) {
      allHaveInvestmentRate = false;
    } else if (allHaveInvestmentRate) {
      const milli = parseRateMilli(hop.old_leg.investment_rate);
      weightedRateNumerator += milli * days;
      simpleRateSum += milli;
      if (minRateMilli === null || milli < minRateMilli) minRateMilli = milli;
      if (maxRateMilli === null || milli > maxRateMilli) maxRateMilli = milli;
    }
  }

  const firstCostCents = BigInt(hops[0].amounts.cost_old_cents);
  const lastReplacementCostCents = BigInt(hops[hops.length - 1].amounts.cost_new_cents);
  const telescopingLhsCents = totalCashReturnedCents - totalInterestEarnedCents;
  const telescopingRhsCents = firstCostCents - lastReplacementCostCents;

  if (
    telescopingLhsCents !== telescopingRhsCents ||
    totalReplacementDeltaCents !== telescopingRhsCents ||
    totalCashReturnedCents !== totalInterestEarnedCents + totalReplacementDeltaCents
  ) {
    throw new MoneyError(
      "TELESCOPING_INVARIANT_VIOLATION",
      "Chain telescoping identity violated: total_cash_returned - total_interest_earned !== first_cost - last_replacement_cost."
    );
  }

  const weightedAverageInvestmentRate = allHaveInvestmentRate
    ? formatRateMilli(roundHalfUpDiv(weightedRateNumerator, totalHoldingDays))
    : null;
  const averageInvestmentRate = allHaveInvestmentRate
    ? formatRateMilli(roundHalfUpDiv(simpleRateSum, BigInt(hops.length)))
    : null;
  const minInvestmentRate = allHaveInvestmentRate ? formatRateMilli(minRateMilli) : null;
  const maxInvestmentRate = allHaveInvestmentRate ? formatRateMilli(maxRateMilli) : null;

  const interestByTaxYear = Array.from(byTaxYearMap.values())
    .sort((a, b) => a.tax_year.localeCompare(b.tax_year))
    .map((yr) => ({
      tax_year: yr.tax_year,
      hop_count: yr.hop_count,
      interest_earned_cents: yr.interest.toString(),
      interest_earned_dollars: formatCents(yr.interest),
      cash_returned_cents: yr.cash.toString(),
      cash_returned_dollars: formatCents(yr.cash),
      replacement_delta_cents: yr.delta.toString(),
      replacement_delta_dollars: formatCents(yr.delta),
      replacement_delta_signed_dollars: formatSignedCents(yr.delta)
    }));

  const lastHop = hops[hops.length - 1];
  const isCustomFirst = hops[0].old_leg.is_custom_price === true;

  const core = {
    schema_version: "roll-chain/v1",
    rounding_contract: "round-half-up-cents",
    pricing_basis: isCustomFirst ? "custom_first_price" : "official_auction",
    tax_year_rule:
      "IRS Form 1099-INT Box 3 recognizes US Treasury bill discount interest in the calendar year the bill matures.",
    snapshot: {
      snapshot_date: meta.snapshot_date,
      snapshot_sha256: meta.sha256,
      snapshot_file: meta.snapshot_file
    },
    parameters: {
      term_weeks: parsedTermWeeks,
      security_term: `${parsedTermWeeks}-Week`,
      start_cusip: startLeg.cusip,
      start_issue_date: startLeg.issue_date,
      first_included_cusip: hops[0].old_leg.cusip,
      first_included_issue_date: hops[0].old_leg.issue_date,
      pre_tax_year_hops_skipped: preTaxYearHopsSkipped,
      tax_year: taxYearStr,
      face_cents: validFaceCents.toString(),
      face_dollars: formatCents(validFaceCents),
      custom_first_price_per100: isCustomFirst ? normalizedCustomFirstPrice : null
    },
    hop_count: hops.length,
    stop_reason: stopReason,
    stop_detail: stopDetail,
    stop_context: stopContext,
    summary: {
      face_cents: validFaceCents.toString(),
      face_dollars: formatCents(validFaceCents),
      first_cost_cents: firstCostCents.toString(),
      first_cost_dollars: formatCents(firstCostCents),
      last_replacement_cost_cents: lastReplacementCostCents.toString(),
      last_replacement_cost_dollars: formatCents(lastReplacementCostCents),
      total_interest_earned_cents: totalInterestEarnedCents.toString(),
      total_interest_earned_dollars: formatCents(totalInterestEarnedCents),
      total_cash_returned_cents: totalCashReturnedCents.toString(),
      total_cash_returned_dollars: formatCents(totalCashReturnedCents),
      total_replacement_delta_cents: totalReplacementDeltaCents.toString(),
      total_replacement_delta_dollars: formatCents(totalReplacementDeltaCents),
      total_replacement_delta_signed_dollars: formatSignedCents(totalReplacementDeltaCents),
      telescoping_lhs_cents: telescopingLhsCents.toString(),
      telescoping_rhs_cents: telescopingRhsCents.toString(),
      telescoping_check_passed: true,
      total_holding_days: totalHoldingDays.toString(),
      weighted_average_investment_rate: weightedAverageInvestmentRate,
      average_investment_rate: averageInvestmentRate,
      min_investment_rate: minInvestmentRate,
      max_investment_rate: maxInvestmentRate,
      first_settlement_date: hops[0].settlement_date,
      last_settlement_date: lastHop.settlement_date,
      ending_holding: {
        cusip: lastHop.new_leg.cusip,
        issue_date: lastHop.new_leg.issue_date,
        maturity_date: lastHop.new_leg.maturity_date,
        price_per100: lastHop.new_leg.price_per100,
        cost_cents: lastHop.amounts.cost_new_cents,
        cost_dollars: lastHop.amounts.cost_new_dollars,
        investment_rate: lastHop.new_leg.investment_rate,
        discount_rate: lastHop.new_leg.discount_rate
      }
    },
    interest_by_tax_year: interestByTaxYear,
    hops,
    disclaimer:
      "For verification and reconciliation only. Excludes brokerage fees and taxes. Not tax advice."
  };

  const chainId = sha256Hex(canonicalJson(core));

  return {
    ok: true,
    refusal: null,
    chain: {
      chain_id: chainId,
      ...core
    }
  };
}

/**
 * RFC-4180 quoting with spreadsheet formula-injection neutralization for TEXT columns only.
 * Any text field starting with =, +, -, @, tab, CR (or leading whitespace before =, +, -, @)
 * is prefixed with a single quote (') before RFC-4180 quoting.
 */
export function escapeCsvTextField(value) {
  if (value === null || value === undefined) {
    return "";
  }
  let text = String(value);
  if (CSV_FORMULA_PREFIX_RE.test(text)) {
    text = `'${text}`;
  }
  if (
    text.includes(",") ||
    text.includes('"') ||
    text.includes("\r") ||
    text.includes("\n")
  ) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

/**
 * Strictly validate and emit a plain signed/unsigned NUMERIC CSV column value.
 * Never adds a leading apostrophe (preserving negative numbers like -33.37 and -21.5 as
 * real numbers in spreadsheets) and rejects any non-numeric or formula-bearing value fail-closed.
 */
export function formatCsvNumericField(value) {
  if (value === null || value === undefined || value === "") {
    return "";
  }
  const text = String(value);
  if (!STRICT_CSV_NUMERIC_RE.test(text)) {
    throw new RangeError(`Invalid numeric CSV field value: "${text}".`);
  }
  return text;
}

export const CHAIN_CSV_HEADERS = Object.freeze([
  "hop_number",
  "tax_year",
  "settlement_date",
  "security_term",
  "pricing_basis",
  "old_cusip",
  "old_issue_date",
  "old_maturity_date",
  "old_holding_days",
  "old_price_per100",
  "old_investment_rate_pct",
  "old_discount_rate_pct",
  "new_cusip",
  "new_issue_date",
  "new_maturity_date",
  "new_price_per100",
  "new_investment_rate_pct",
  "new_discount_rate_pct",
  "investment_rate_delta_bps",
  "discount_rate_delta_bps",
  "face_usd",
  "cost_old_usd",
  "cost_new_usd",
  "interest_earned_usd",
  "cash_returned_usd",
  "replacement_delta_usd",
  "old_treasury_pdf_url",
  "new_treasury_pdf_url",
  "receipt_id"
]);

/**
 * Export a verified roll chain as RFC-4180 CSV (CRLF line endings).
 * Numeric columns emit plain signed decimal numbers without currency symbols or leading "+".
 * Text columns apply formula-injection neutralization and RFC-4180 quoting.
 */
export function chainToCsv(chainInput) {
  const chain =
    chainInput && chainInput.ok === true && chainInput.chain ? chainInput.chain : chainInput;

  if (
    !chain ||
    typeof chain !== "object" ||
    !Array.isArray(chain.hops) ||
    chain.hops.length === 0 ||
    !chain.summary ||
    chain.summary.telescoping_check_passed !== true
  ) {
    throw new Error("chainToCsv requires a verified non-empty roll chain.");
  }

  const lines = [CHAIN_CSV_HEADERS.map((h) => escapeCsvTextField(h)).join(",")];

  for (const hop of chain.hops) {
    const a = hop.amounts;
    const row = [
      formatCsvNumericField(String(hop.hop_number)),
      formatCsvNumericField(hop.tax_year),
      escapeCsvTextField(hop.settlement_date),
      escapeCsvTextField(hop.old_leg.security_term),
      escapeCsvTextField(hop.pricing_basis),
      escapeCsvTextField(hop.old_leg.cusip),
      escapeCsvTextField(hop.old_leg.issue_date),
      escapeCsvTextField(hop.old_leg.maturity_date),
      formatCsvNumericField(hop.holding_days),
      formatCsvNumericField(hop.old_leg.price_per100),
      formatCsvNumericField(hop.old_leg.investment_rate),
      formatCsvNumericField(hop.old_leg.discount_rate),
      escapeCsvTextField(hop.new_leg.cusip),
      escapeCsvTextField(hop.new_leg.issue_date),
      escapeCsvTextField(hop.new_leg.maturity_date),
      formatCsvNumericField(hop.new_leg.price_per100),
      formatCsvNumericField(hop.new_leg.investment_rate),
      formatCsvNumericField(hop.new_leg.discount_rate),
      formatCsvNumericField(a.investment_rate_delta_bps),
      formatCsvNumericField(a.discount_rate_delta_bps),
      formatCsvNumericField(formatCentsDecimal(BigInt(a.face_cents))),
      formatCsvNumericField(formatCentsDecimal(BigInt(a.cost_old_cents))),
      formatCsvNumericField(formatCentsDecimal(BigInt(a.cost_new_cents))),
      formatCsvNumericField(formatCentsDecimal(BigInt(a.interest_earned_cents))),
      formatCsvNumericField(formatCentsDecimal(BigInt(a.cash_remaining_cents))),
      formatCsvNumericField(formatCentsDecimal(BigInt(a.replacement_delta_cents))),
      escapeCsvTextField(hop.old_leg.pdf_results_url),
      escapeCsvTextField(hop.new_leg.pdf_results_url),
      escapeCsvTextField(hop.receipt_id)
    ];
    lines.push(row.join(","));
  }

  return `${lines.join("\r\n")}\r\n`;
}
