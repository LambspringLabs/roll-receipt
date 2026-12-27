/**
 * Canonical JSON serialization, deterministic SHA-256 receipt_id,
 * and official Treasury PDF URL builder (strictly from API-provided filenames).
 */

import { sha256Hex } from "./sha256.mjs";
import {
  computeRateDeltaTenthsBp,
  formatBpsFromTenths,
  formatCents,
  formatSignedBpsDisplay,
  formatSignedCents
} from "./money.mjs";

export const RESULTS_PDF_BASE =
  "https://fiscaldata.treasury.gov/static-data/published-reports/auctions-query/results/";
export const ANNOUNCEMENT_PDF_BASE =
  "https://fiscaldata.treasury.gov/static-data/published-reports/auctions-query/announcements/";

const RESULTS_PDF_NAME_RE = /^R_\d{8}_\d+\.pdf$/;
const ANNOUNCEMENT_PDF_NAME_RE = /^A_\d{8}_\d+\.pdf$/;

/**
 * Build official Treasury auction results PDF URL strictly from the API filename field.
 * Never synthesizes or guesses filenames from dates.
 */
export function buildResultsPdfUrl(filename) {
  if (filename === null || filename === undefined || filename === "") {
    return null;
  }
  if (typeof filename !== "string" || !RESULTS_PDF_NAME_RE.test(filename)) {
    throw new RangeError(`Invalid Treasury results PDF filename: "${String(filename)}"`);
  }
  return `${RESULTS_PDF_BASE}${filename}`;
}

/**
 * Build official Treasury announcement PDF URL strictly from the API filename field.
 */
export function buildAnnouncementPdfUrl(filename) {
  if (filename === null || filename === undefined || filename === "") {
    return null;
  }
  if (typeof filename !== "string" || !ANNOUNCEMENT_PDF_NAME_RE.test(filename)) {
    throw new RangeError(`Invalid Treasury announcement PDF filename: "${String(filename)}"`);
  }
  return `${ANNOUNCEMENT_PDF_BASE}${filename}`;
}

/**
 * Deterministic canonical JSON serializer (lexicographically sorted keys, compact).
 */
export function canonicalJson(value) {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "bigint") {
    return JSON.stringify(value.toString());
  }
  if (typeof value === "number") {
    if (!Object.is(value, value) || value === Infinity || value === -Infinity) {
      throw new TypeError("Non-finite numbers cannot be canonically serialized.");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
    return `{${entries.join(",")}}`;
  }
  throw new TypeError(`Unsupported value type in canonicalJson: ${typeof value}`);
}

function summarizeLeg(row, { customPricePer100 = null } = {}) {
  const isCustomPrice = customPricePer100 !== null;
  const effectivePrice = isCustomPrice ? customPricePer100 : row.price_per100;
  return {
    cusip: row.cusip,
    security_term: row.security_term,
    term_weeks: row.term_weeks,
    auction_date: row.auction_date,
    issue_date: row.issue_date,
    maturity_date: row.maturity_date,
    price_per100: effectivePrice,
    official_price_per100: row.price_per100,
    effective_price_per100: effectivePrice,
    is_custom_price: isCustomPrice,
    investment_rate: row.investment_rate ?? null,
    discount_rate: row.discount_rate ?? null,
    reopening: row.reopening,
    is_cmb: row.is_cmb,
    pdf_results_filename: row.pdf_results_filename,
    pdf_results_url: buildResultsPdfUrl(row.pdf_results_filename),
    pdf_announcement_filename: row.pdf_announcement_filename,
    pdf_announcement_url: buildAnnouncementPdfUrl(row.pdf_announcement_filename),
    source: row.source
  };
}

/**
 * Compute exact BigInt yield comparison fields between maturing and replacement legs.
 * Returns null deltas cleanly if either leg lacks a published rate (e.g. v1 snapshots).
 */
export function buildRateSummary(oldLeg, newLeg) {
  const oldInvestmentRate = oldLeg.investment_rate ?? null;
  const newInvestmentRate = newLeg.investment_rate ?? null;
  const oldDiscountRate = oldLeg.discount_rate ?? null;
  const newDiscountRate = newLeg.discount_rate ?? null;

  let investmentDeltaTenths = null;
  if (oldInvestmentRate !== null && newInvestmentRate !== null) {
    investmentDeltaTenths = computeRateDeltaTenthsBp(oldInvestmentRate, newInvestmentRate);
  }

  let discountDeltaTenths = null;
  if (oldDiscountRate !== null && newDiscountRate !== null) {
    discountDeltaTenths = computeRateDeltaTenthsBp(oldDiscountRate, newDiscountRate);
  }

  return {
    old_investment_rate: oldInvestmentRate,
    new_investment_rate: newInvestmentRate,
    investment_rate_delta_bps:
      investmentDeltaTenths !== null ? formatBpsFromTenths(investmentDeltaTenths) : null,
    investment_rate_delta_display:
      investmentDeltaTenths !== null ? formatSignedBpsDisplay(investmentDeltaTenths) : null,
    old_discount_rate: oldDiscountRate,
    new_discount_rate: newDiscountRate,
    discount_rate_delta_bps:
      discountDeltaTenths !== null ? formatBpsFromTenths(discountDeltaTenths) : null,
    discount_rate_delta_display:
      discountDeltaTenths !== null ? formatSignedBpsDisplay(discountDeltaTenths) : null
  };
}

/**
 * Build a plain-language explanation of why cash remaining differs from interest earned.
 */
export function buildExplanation(amounts, { customOldPricePer100 = null, officialOldPricePer100 = null } = {}) {
  const { interestEarnedCents, cashRemainingCents, replacementDeltaCents } = amounts;
  const interestStr = formatCents(interestEarnedCents);
  const cashStr = formatCents(cashRemainingCents);
  const absDeltaStr = formatCents(
    replacementDeltaCents < 0n ? -replacementDeltaCents : replacementDeltaCents
  );

  let base;
  if (replacementDeltaCents > 0n) {
    base =
      `Cash remaining (${cashStr}) is ${absDeltaStr} more than interest earned on the maturing bill (${interestStr}) ` +
      `because the replacement bill costs ${absDeltaStr} less to buy than the maturing bill originally cost.`;
  } else if (replacementDeltaCents < 0n) {
    base =
      `Cash remaining (${cashStr}) is ${absDeltaStr} less than interest earned on the maturing bill (${interestStr}) ` +
      `because the replacement bill costs ${absDeltaStr} more to buy than the maturing bill originally cost.`;
  } else {
    base =
      `Cash remaining (${cashStr}) matches interest earned on the maturing bill (${interestStr}) ` +
      `because both bills had the same purchase cost at this face value.`;
  }

  if (customOldPricePer100 !== null) {
    return (
      `${base} Note: maturing bill cost uses your custom purchase price of $${customOldPricePer100} per $100 ` +
      `(official Treasury auction price was $${officialOldPricePer100} per $100).`
    );
  }
  return base;
}

/**
 * Build a complete, canonical, deterministic rollover receipt with SHA-256 receipt_id.
 */
export function buildReceipt({
  oldLeg,
  newLeg,
  amounts,
  snapshotMeta,
  customOldPricePer100 = null
}) {
  if (amounts.cashRemainingCents !== amounts.interestEarnedCents + amounts.replacementDeltaCents) {
    throw new Error("Receipt invariant failed: cash_remaining !== interest_earned + replacement_delta.");
  }

  const isCustomOldPrice = customOldPricePer100 !== null;
  const rateSummary = buildRateSummary(oldLeg, newLeg);

  const core = {
    schema_version: "roll-receipt/v2",
    rounding_contract: "round-half-up-cents",
    pricing_basis: isCustomOldPrice ? "custom_old_price" : "official_auction",
    snapshot: {
      snapshot_date: snapshotMeta.snapshot_date,
      snapshot_sha256: snapshotMeta.sha256,
      snapshot_file: snapshotMeta.snapshot_file
    },
    old_leg: summarizeLeg(oldLeg, { customPricePer100: customOldPricePer100 }),
    new_leg: summarizeLeg(newLeg),
    amounts: {
      face_cents: amounts.faceCents.toString(),
      face_dollars: formatCents(amounts.faceCents),
      cost_old_cents: amounts.costOldCents.toString(),
      cost_old_dollars: formatCents(amounts.costOldCents),
      cost_new_cents: amounts.costNewCents.toString(),
      cost_new_dollars: formatCents(amounts.costNewCents),
      interest_earned_cents: amounts.interestEarnedCents.toString(),
      interest_earned_dollars: formatCents(amounts.interestEarnedCents),
      cash_remaining_cents: amounts.cashRemainingCents.toString(),
      cash_remaining_dollars: formatCents(amounts.cashRemainingCents),
      replacement_delta_cents: amounts.replacementDeltaCents.toString(),
      replacement_delta_dollars: formatCents(amounts.replacementDeltaCents),
      replacement_delta_signed_dollars: formatSignedCents(amounts.replacementDeltaCents),
      ...rateSummary
    },
    identity_verified: true,
    explanation: buildExplanation(amounts, {
      customOldPricePer100,
      officialOldPricePer100: oldLeg.price_per100
    }),
    disclaimer:
      "For verification and reconciliation only. Excludes brokerage fees and taxes. Not tax advice."
  };

  const canonicalPayload = canonicalJson(core);
  const receiptId = sha256Hex(canonicalPayload);

  return {
    receipt_id: receiptId,
    ...core
  };
}
