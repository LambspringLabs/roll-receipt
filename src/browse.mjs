/**
 * Deterministic browse and lookup helpers for verified US Treasury bill snapshots.
 * Zero floating-point arithmetic; all monetary previews and bps deltas use BigInt.
 */

import {
  computeRolloverAmounts,
  formatCents,
  formatSignedCents
} from "./money.mjs";
import {
  SUPPORTED_TERMS_WEEKS,
  isValidCalendarDate,
  resolveFaceCents
} from "./pair.mjs";
import {
  buildRateSummary,
  buildResultsPdfUrl
} from "./receipt.mjs";

const SUPPORTED_TERMS_SET = new Set(SUPPORTED_TERMS_WEEKS);
const DEFAULT_PREVIEW_FACE_CENTS = 1_000_000n; // $10,000.00
const YEAR_RE = /^\d{4}$/;

function assertVerifiedSnapshot(verifiedSnapshot) {
  if (
    !verifiedSnapshot ||
    verifiedSnapshot.ok !== true ||
    !verifiedSnapshot.snapshot ||
    !Array.isArray(verifiedSnapshot.snapshot.rows) ||
    !verifiedSnapshot.meta
  ) {
    throw new Error("A hash-verified snapshot from verifySnapshotText() is required.");
  }
  return verifiedSnapshot.snapshot;
}

function normalizeOptionalTermWeeks(termWeeks) {
  if (termWeeks === undefined || termWeeks === null || termWeeks === "" || termWeeks === "all") {
    return null;
  }
  if (typeof termWeeks === "number" && Number.isInteger(termWeeks)) {
    return termWeeks;
  }
  if (typeof termWeeks === "string" && /^\d+$/.test(termWeeks.trim())) {
    return parseInt(termWeeks.trim(), 10);
  }
  throw new RangeError(`Invalid termWeeks filter: "${String(termWeeks)}".`);
}

function normalizeOptionalYear(year) {
  if (year === undefined || year === null || year === "" || year === "all") {
    return null;
  }
  if (typeof year === "number" && Number.isInteger(year) && year >= 1900 && year <= 2100) {
    return String(year);
  }
  if (typeof year === "string" && YEAR_RE.test(year.trim())) {
    const parsed = parseInt(year.trim(), 10);
    if (parsed >= 1900 && parsed <= 2100) {
      return year.trim();
    }
  }
  throw new RangeError(`Invalid year filter: "${String(year)}". Expected a 4-digit calendar year.`);
}

function formatPreviewAmounts(faceCents, oldPricePer100, newPricePer100) {
  const amounts = computeRolloverAmounts({
    faceCents,
    oldPricePer100,
    newPricePer100
  });
  return {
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
    replacement_delta_signed_dollars: formatSignedCents(amounts.replacementDeltaCents)
  };
}

/**
 * Index all non-CMB supported-term rows by (term_weeks, issue_date) so exact replacement
 * pairing matches src/pair.mjs fail-closed rules (single exact replacement only).
 */
function indexSupportedRowsByTermAndIssue(rows) {
  const byTermIssue = new Map();
  for (const row of rows) {
    if (row.is_cmb || row.term_weeks === null || !SUPPORTED_TERMS_SET.has(row.term_weeks)) {
      continue;
    }
    const key = `${row.term_weeks}|${row.issue_date}`;
    let bucket = byTermIssue.get(key);
    if (!bucket) {
      bucket = [];
      byTermIssue.set(key, bucket);
    }
    bucket.push(row);
  }
  return byTermIssue;
}

/**
 * Deterministically enumerate all valid priced rollover pairs in a verified snapshot.
 * Sorted newest settlement_date first, then term_weeks ascending, then old_cusip, old_issue_date, new_cusip.
 *
 * Options:
 *   - termWeeks?: number | string | null (4, 6, 8, 13, 17, 26, 52)
 *   - settlementDate?: string ("YYYY-MM-DD")
 *   - year?: number | string (4-digit settlement/maturity year, e.g. 2026)
 *   - limit?: number (non-negative integer cap)
 *   - offset?: number (non-negative integer offset, default 0)
 *   - faceCents?: bigint | string (optional face value for `preview`; `preview_10k` is always $10,000)
 *   - faceDollars?: string (optional face value for `preview`)
 */
export function listRolloverPairs(verifiedSnapshot, options = {}) {
  const snapshot = assertVerifiedSnapshot(verifiedSnapshot);
  const {
    termWeeks = null,
    settlementDate = null,
    year = null,
    limit = null,
    offset = 0,
    faceCents,
    faceDollars
  } = options ?? {};

  const filterTerm = normalizeOptionalTermWeeks(termWeeks);
  const filterYear = normalizeOptionalYear(year);

  let filterSettlement = null;
  if (settlementDate !== undefined && settlementDate !== null && settlementDate !== "") {
    if (!isValidCalendarDate(settlementDate)) {
      throw new RangeError(`Invalid settlementDate filter: "${String(settlementDate)}".`);
    }
    filterSettlement = settlementDate;
  }

  if (limit !== null && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0)) {
    throw new RangeError(`Invalid limit: "${String(limit)}". Expected a non-negative integer.`);
  }
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
    throw new RangeError(`Invalid offset: "${String(offset)}". Expected a non-negative integer.`);
  }

  let previewFaceCents = DEFAULT_PREVIEW_FACE_CENTS;
  if (faceCents !== undefined || faceDollars !== undefined) {
    const faceRes = resolveFaceCents({ faceCents, faceDollars });
    if (!faceRes.ok) {
      throw new RangeError(faceRes.message);
    }
    previewFaceCents = faceRes.value;
  }

  if (filterTerm !== null && !SUPPORTED_TERMS_SET.has(filterTerm)) {
    return [];
  }

  const byTermIssue = indexSupportedRowsByTermAndIssue(snapshot.rows);
  const pairs = [];

  for (const oldRow of snapshot.rows) {
    if (oldRow.is_cmb || oldRow.term_weeks === null || !SUPPORTED_TERMS_SET.has(oldRow.term_weeks)) {
      continue;
    }
    if (filterTerm !== null && oldRow.term_weeks !== filterTerm) {
      continue;
    }
    if (oldRow.price_per100 === null) {
      continue;
    }
    const settlement = oldRow.maturity_date;
    if (filterSettlement !== null && settlement !== filterSettlement) {
      continue;
    }
    if (filterYear !== null && !settlement.startsWith(`${filterYear}-`)) {
      continue;
    }

    const candidates = byTermIssue.get(`${oldRow.term_weeks}|${settlement}`);
    if (!candidates || candidates.length !== 1) {
      continue;
    }
    const newRow = candidates[0];
    if (newRow.price_per100 === null) {
      continue;
    }

    const rates = buildRateSummary(oldRow, newRow);
    const preview10k = formatPreviewAmounts(
      DEFAULT_PREVIEW_FACE_CENTS,
      oldRow.price_per100,
      newRow.price_per100
    );
    const preview =
      previewFaceCents === DEFAULT_PREVIEW_FACE_CENTS
        ? preview10k
        : formatPreviewAmounts(previewFaceCents, oldRow.price_per100, newRow.price_per100);

    pairs.push({
      settlement_date: settlement,
      tax_year: settlement.slice(0, 4),
      term_weeks: oldRow.term_weeks,
      security_term: oldRow.security_term,
      old_cusip: oldRow.cusip,
      old_auction_date: oldRow.auction_date,
      old_issue_date: oldRow.issue_date,
      old_maturity_date: oldRow.maturity_date,
      old_price_per100: oldRow.price_per100,
      old_investment_rate: rates.old_investment_rate,
      old_discount_rate: rates.old_discount_rate,
      old_reopening: oldRow.reopening,
      old_pdf_results_filename: oldRow.pdf_results_filename,
      old_pdf_results_url: buildResultsPdfUrl(oldRow.pdf_results_filename),
      new_cusip: newRow.cusip,
      new_auction_date: newRow.auction_date,
      new_issue_date: newRow.issue_date,
      new_maturity_date: newRow.maturity_date,
      new_price_per100: newRow.price_per100,
      new_investment_rate: rates.new_investment_rate,
      new_discount_rate: rates.new_discount_rate,
      new_reopening: newRow.reopening,
      new_pdf_results_filename: newRow.pdf_results_filename,
      new_pdf_results_url: buildResultsPdfUrl(newRow.pdf_results_filename),
      investment_rate_delta_bps: rates.investment_rate_delta_bps,
      investment_rate_delta_display: rates.investment_rate_delta_display,
      discount_rate_delta_bps: rates.discount_rate_delta_bps,
      discount_rate_delta_display: rates.discount_rate_delta_display,
      preview_10k: preview10k,
      preview
    });
  }

  pairs.sort((a, b) => {
    const d = b.settlement_date.localeCompare(a.settlement_date);
    if (d !== 0) return d;
    if (a.term_weeks !== b.term_weeks) return a.term_weeks - b.term_weeks;
    const oc = a.old_cusip.localeCompare(b.old_cusip);
    if (oc !== 0) return oc;
    const oi = a.old_issue_date.localeCompare(b.old_issue_date);
    if (oi !== 0) return oi;
    return a.new_cusip.localeCompare(b.new_cusip);
  });

  if (offset > 0 || limit !== null) {
    const end = limit === null ? undefined : offset + limit;
    return pairs.slice(offset, end);
  }
  return pairs;
}

/**
 * List unique settlement dates (YYYY-MM-DD, newest first) that have at least one valid priced
 * rollover pair matching optional { termWeeks, year }.
 */
export function listRolloverDates(verifiedSnapshot, { termWeeks = null, year = null } = {}) {
  const pairs = listRolloverPairs(verifiedSnapshot, { termWeeks, year });
  const seen = new Set();
  const dates = [];
  for (const pair of pairs) {
    if (!seen.has(pair.settlement_date)) {
      seen.add(pair.settlement_date);
      dates.push(pair.settlement_date);
    }
  }
  return dates;
}

/**
 * List valid priced starting auctions for a supported weekly term, sorted ascending by issue_date.
 *
 * When `year` is specified (e.g. 2026), filters strictly on `maturity_date` in `year`
 * (IRS Form 1099-INT Box 3 recognizes Treasury bill discount interest in the maturity year),
 * so index 0 is always the earliest auction maturing in that tax year for the chosen term.
 * Every returned auction is guaranteed to have a single verified priced first replacement.
 */
export function listChainStartAuctions(verifiedSnapshot, { termWeeks, year = null } = {}) {
  const snapshot = assertVerifiedSnapshot(verifiedSnapshot);
  const targetTerm = normalizeOptionalTermWeeks(termWeeks);
  if (targetTerm === null || !SUPPORTED_TERMS_SET.has(targetTerm)) {
    throw new RangeError(
      `listChainStartAuctions requires a supported termWeeks in [${SUPPORTED_TERMS_WEEKS.join(", ")}], received "${String(termWeeks)}".`
    );
  }
  const filterYear = normalizeOptionalYear(year);
  const byTermIssue = indexSupportedRowsByTermAndIssue(snapshot.rows);

  const starts = [];
  for (const row of snapshot.rows) {
    if (row.is_cmb || row.term_weeks !== targetTerm || row.price_per100 === null) {
      continue;
    }
    if (filterYear !== null && !row.maturity_date.startsWith(`${filterYear}-`)) {
      continue;
    }
    const candidates = byTermIssue.get(`${targetTerm}|${row.maturity_date}`);
    if (!candidates || candidates.length !== 1 || candidates[0].price_per100 === null) {
      continue;
    }

    starts.push({
      cusip: row.cusip,
      security_term: row.security_term,
      term_weeks: row.term_weeks,
      auction_date: row.auction_date,
      issue_date: row.issue_date,
      maturity_date: row.maturity_date,
      maturity_year: row.maturity_date.slice(0, 4),
      price_per100: row.price_per100,
      investment_rate: row.investment_rate ?? null,
      discount_rate: row.discount_rate ?? null,
      reopening: row.reopening
    });
  }

  starts.sort((a, b) => {
    const d = a.issue_date.localeCompare(b.issue_date);
    if (d !== 0) return d;
    return a.cusip.localeCompare(b.cusip);
  });

  return starts;
}
