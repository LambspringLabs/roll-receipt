/**
 * Deterministic US Treasury bill rollover matcher and fail-closed refusal engine.
 *
 * Keyed strictly on (cusip, issue_date), paired on exact snapshot dates
 * (never weekday arithmetic), and verified against the snapshot SHA-256 hash
 * before any lookup or calculation.
 */

import { sha256Hex } from "./sha256.mjs";
import { validateCusip } from "./cusip.mjs";
import {
  MoneyError,
  computeRolloverAmounts,
  normalizeCustomPricePer100,
  parseFaceDollarsToCents,
  parsePriceMicro,
  parseRateMilli,
  validateFaceCents
} from "./money.mjs";
import { buildReceipt } from "./receipt.mjs";

export const SUPPORTED_TERMS_WEEKS = Object.freeze([4, 6, 8, 13, 17, 26, 52]);
const SUPPORTED_TERMS_SET = new Set(SUPPORTED_TERMS_WEEKS);

export const SUPPORTED_SNAPSHOT_SCHEMA_VERSIONS = Object.freeze([
  "treasury-bills-snapshot/v1",
  "treasury-bills-snapshot/v2"
]);

export const REFUSAL_CODES = Object.freeze([
  "CUSIP_CHECK_DIGIT",
  "CUSIP_NOT_IN_SNAPSHOT",
  "AMBIGUOUS_PURCHASE_AUCTION",
  "NO_REPLACEMENT",
  "MULTIPLE_REPLACEMENTS",
  "ISSUE_DATE_GAP",
  "CMB_EXCLUDED",
  "TERM_UNSUPPORTED",
  "PRICE_PENDING",
  "FACE_NOT_MULTIPLE_OF_100",
  "SNAPSHOT_HASH_MISMATCH",
  "CUSTOM_PRICE_INVALID"
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const RESULTS_PDF_NAME_RE = /^R_(\d{8})_\d+\.pdf$/;
const ANNOUNCEMENT_PDF_NAME_RE = /^A_\d{8}_\d+\.pdf$/;
const WEEK_TERM_RE = /^(\d+)-Week$/;

/**
 * Validate a real Gregorian calendar date in YYYY-MM-DD format (1900..2100).
 * Rejects impossible dates such as 0000-00-00, 2026-02-30, or 2025-02-29.
 */
export function isValidCalendarDate(isoDate) {
  if (typeof isoDate !== "string" || !ISO_DATE_RE.test(isoDate)) {
    return false;
  }
  const [yStr, mStr, dStr] = isoDate.split("-");
  const y = parseInt(yStr, 10);
  const m = parseInt(mStr, 10);
  const d = parseInt(dStr, 10);
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1) {
    return false;
  }
  const isLeap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const maxDays = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return d <= maxDays;
}

function refuse(code, message, details = {}) {
  return {
    ok: false,
    refusal: {
      code,
      message,
      ...details
    },
    receipt: null
  };
}

/**
 * Convert a valid YYYY-MM-DD date string to an exact UTC day index using BigInt
 * (Howard Hinnant's civil-from-days algorithm, zero Date float dependence).
 */
export function isoDateToDayIndex(isoDate) {
  if (!isValidCalendarDate(isoDate)) {
    throw new RangeError(`Invalid Gregorian ISO date: "${String(isoDate)}"`);
  }
  const [yStr, mStr, dStr] = isoDate.split("-");
  let y = BigInt(yStr);
  const m = BigInt(mStr);
  const d = BigInt(dStr);
  y -= m <= 2n ? 1n : 0n;
  const era = (y >= 0n ? y : y - 399n) / 400n;
  const yoe = y - era * 400n;
  const mp = m + (m > 2n ? -3n : 9n);
  const doy = (153n * mp + 2n) / 5n + d - 1n;
  const doe = yoe * 365n + yoe / 4n - yoe / 100n + doy;
  return era * 146097n + doe - 719468n;
}

/**
 * Parse security_term (e.g. "26-Week") into integer weeks, or null for day-based terms like "9-Day".
 */
export function parseTermWeeks(securityTerm) {
  if (typeof securityTerm !== "string") {
    return null;
  }
  const m = WEEK_TERM_RE.exec(securityTerm);
  if (!m) {
    return null;
  }
  const weeks = BigInt(m[1]);
  for (const w of SUPPORTED_TERMS_WEEKS) {
    if (BigInt(w) === weeks) {
      return w;
    }
  }
  return parseInt(m[1], 10);
}

/**
 * Fail-closed validator for a single normalized auction row inside a snapshot.
 */
export function validateAuctionRow(
  row,
  index = 0,
  { schemaVersion = "treasury-bills-snapshot/v1" } = {}
) {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new Error(`Snapshot row ${index} must be an object.`);
  }
  const requiredStrings = ["cusip", "security_type", "security_term", "issue_date", "maturity_date", "source"];
  for (const field of requiredStrings) {
    if (typeof row[field] !== "string" || row[field].length === 0) {
      throw new Error(`Snapshot row ${index} missing required string field "${field}".`);
    }
  }
  if (row.security_type !== "Bill") {
    throw new Error(`Snapshot row ${index} has non-Bill security_type "${row.security_type}".`);
  }
  const cusipCheck = validateCusip(row.cusip);
  if (!cusipCheck.ok) {
    throw new Error(`Snapshot row ${index} has invalid CUSIP "${row.cusip}": ${cusipCheck.reason}`);
  }
  if (!isValidCalendarDate(row.issue_date)) {
    throw new Error(`Snapshot row ${index} has invalid issue_date "${row.issue_date}".`);
  }
  if (!isValidCalendarDate(row.maturity_date)) {
    throw new Error(`Snapshot row ${index} has invalid maturity_date "${row.maturity_date}".`);
  }
  if (!isValidCalendarDate(row.auction_date)) {
    throw new Error(`Snapshot row ${index} missing valid Gregorian auction_date "${String(row.auction_date)}".`);
  }
  if (typeof row.is_cmb !== "boolean") {
    throw new Error(`Snapshot row ${index} missing boolean field "is_cmb".`);
  }
  if (typeof row.reopening !== "boolean") {
    throw new Error(`Snapshot row ${index} missing boolean field "reopening".`);
  }
  if (row.term_weeks !== null && (typeof row.term_weeks !== "number" || !Number.isInteger(row.term_weeks) || row.term_weeks <= 0)) {
    throw new Error(`Snapshot row ${index} has invalid term_weeks "${String(row.term_weeks)}".`);
  }
  const expectedTermWeeks = parseTermWeeks(row.security_term);
  if (row.term_weeks !== expectedTermWeeks) {
    throw new Error(
      `Snapshot row ${index} term_weeks "${String(row.term_weeks)}" does not match security_term "${row.security_term}" (expected ${String(expectedTermWeeks)}).`
    );
  }
  if (row.price_per100 !== null) {
    parsePriceMicro(row.price_per100);
    if (typeof row.pdf_results_filename !== "string" || row.pdf_results_filename.length === 0) {
      throw new Error(`Snapshot row ${index} is priced but missing required pdf_results_filename.`);
    }
  }
  if (schemaVersion === "treasury-bills-snapshot/v2") {
    for (const rateField of ["investment_rate", "discount_rate"]) {
      if (!Object.hasOwn(row, rateField)) {
        throw new Error(`Snapshot row ${index} missing required v2 field "${rateField}".`);
      }
      if (row[rateField] !== null) {
        if (row.price_per100 === null) {
          throw new Error(
            `Snapshot row ${index} is pending (price_per100 is null) but has non-null ${rateField} "${String(row[rateField])}".`
          );
        }
        parseRateMilli(row[rateField]);
      }
    }
  } else {
    for (const rateField of ["investment_rate", "discount_rate"]) {
      if (row[rateField] !== undefined && row[rateField] !== null) {
        parseRateMilli(row[rateField]);
      }
    }
  }
  if (row.pdf_results_filename !== null) {
    const pdfMatch =
      typeof row.pdf_results_filename === "string"
        ? RESULTS_PDF_NAME_RE.exec(row.pdf_results_filename)
        : null;
    if (!pdfMatch) {
      throw new Error(`Snapshot row ${index} has invalid pdf_results_filename "${String(row.pdf_results_filename)}".`);
    }
    const expectedStamp = row.auction_date.replaceAll("-", "");
    if (pdfMatch[1] !== expectedStamp) {
      throw new Error(
        `Snapshot row ${index} pdf_results_filename "${row.pdf_results_filename}" date does not match auction_date "${row.auction_date}".`
      );
    }
  }
  if (row.pdf_announcement_filename !== null && (typeof row.pdf_announcement_filename !== "string" || !ANNOUNCEMENT_PDF_NAME_RE.test(row.pdf_announcement_filename))) {
    throw new Error(`Snapshot row ${index} has invalid pdf_announcement_filename "${String(row.pdf_announcement_filename)}".`);
  }
}

/**
 * Validate the parsed snapshot payload fail-closed.
 * Accepts both pinned treasury-bills-snapshot/v1 and treasury-bills-snapshot/v2 snapshots.
 */
export function validateSnapshotData(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new Error("Snapshot payload must be a JSON object.");
  }
  if (!SUPPORTED_SNAPSHOT_SCHEMA_VERSIONS.includes(snapshot.schema_version)) {
    throw new Error(`Unsupported snapshot schema_version "${String(snapshot.schema_version)}".`);
  }
  if (!isValidCalendarDate(snapshot.snapshot_date)) {
    throw new Error(`Snapshot missing valid Gregorian snapshot_date "${String(snapshot.snapshot_date)}".`);
  }
  if (!Array.isArray(snapshot.rows) || snapshot.rows.length === 0) {
    throw new Error("Snapshot must contain a non-empty rows array.");
  }
  for (let i = 0; i < snapshot.rows.length; i += 1) {
    validateAuctionRow(snapshot.rows[i], i, { schemaVersion: snapshot.schema_version });
  }
}

/**
 * Verify raw snapshot JSON text against expected SHA-256 hash and validate schema fail-closed.
 */
export function verifySnapshotText(rawSnapshotText, expectedSha256, snapshotFile = "snapshot.json") {
  if (typeof rawSnapshotText !== "string" || rawSnapshotText.length === 0) {
    return refuse("SNAPSHOT_HASH_MISMATCH", "Snapshot content is missing or empty.");
  }
  if (typeof expectedSha256 !== "string" || !SHA256_HEX_RE.test(expectedSha256)) {
    return refuse("SNAPSHOT_HASH_MISMATCH", "Manifest SHA-256 hash is missing or malformed.");
  }
  const actualSha256 = sha256Hex(rawSnapshotText);
  if (actualSha256 !== expectedSha256) {
    return refuse(
      "SNAPSHOT_HASH_MISMATCH",
      "Snapshot integrity check failed: SHA-256 hash does not match the manifest.",
      {
        expected_sha256: expectedSha256,
        actual_sha256: actualSha256
      }
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawSnapshotText);
    validateSnapshotData(parsed);
  } catch (err) {
    return refuse(
      "SNAPSHOT_HASH_MISMATCH",
      `Snapshot schema validation failed after hash check: ${err.message}`
    );
  }

  return {
    ok: true,
    snapshot: parsed,
    meta: {
      snapshot_date: parsed.snapshot_date,
      sha256: actualSha256,
      snapshot_file: snapshotFile
    }
  };
}

/**
 * Resolve face value input into validated BigInt cents or return FACE_NOT_MULTIPLE_OF_100 error.
 */
export function resolveFaceCents({ faceCents, faceDollars }) {
  try {
    if (faceCents !== undefined) {
      return { ok: true, value: validateFaceCents(faceCents) };
    }
    if (faceDollars !== undefined) {
      return { ok: true, value: parseFaceDollarsToCents(faceDollars) };
    }
    return {
      ok: false,
      message: "Face value is required and must be a positive multiple of 100 dollars."
    };
  } catch (err) {
    if (err instanceof MoneyError) {
      return { ok: false, message: err.message };
    }
    return { ok: false, message: "Face value must be a positive multiple of 100 dollars." };
  }
}

/**
 * Resolve optional user-supplied custom purchase price per $100.
 * Returns { ok: true, value: null } when omitted/empty, { ok: true, value: "98.250000" } when valid,
 * or { ok: false, message } for CUSTOM_PRICE_INVALID refusal.
 */
export function resolveOptionalCustomPrice(customPriceInput) {
  if (
    customPriceInput === undefined ||
    customPriceInput === null ||
    (typeof customPriceInput === "string" && customPriceInput.trim() === "")
  ) {
    return { ok: true, value: null };
  }
  try {
    return { ok: true, value: normalizeCustomPricePer100(customPriceInput) };
  } catch (err) {
    if (err instanceof MoneyError) {
      return { ok: false, message: err.message };
    }
    return {
      ok: false,
      message: "Custom purchase price per 100 par must be a decimal string with 1 to 6 decimal places strictly between 0 and 100."
    };
  }
}

/**
 * Deterministic rollover pairing and receipt generation.
 *
 * Accepts either:
 *   - rawSnapshotText + expectedSha256 (+ optional snapshotFile), which verifies SHA-256 first; OR
 *   - verifiedSnapshot (the return value of verifySnapshotText), already hash-verified.
 *
 * Optional customOldPricePer100 overrides only the maturing bill's purchase price per $100
 * (secondary-market purchases) and flags pricing_basis: "custom_old_price" in canonical JSON
 * and receipt_id.
 *
 * Returns either:
 *   { ok: true, receipt, refusal: null }
 * or:
 *   { ok: false, refusal: { code, message, ... }, receipt: null }
 */
export function computeRollReceipt({
  rawSnapshotText,
  expectedSha256,
  snapshotFile,
  verifiedSnapshot,
  cusip,
  issueDate = null,
  faceCents,
  faceDollars,
  customOldPricePer100 = null
}) {
  // 1. Verify snapshot hash first (fail-closed)
  let snapResult;
  if (rawSnapshotText !== undefined || expectedSha256 !== undefined) {
    snapResult = verifySnapshotText(rawSnapshotText, expectedSha256, snapshotFile);
  } else if (verifiedSnapshot && verifiedSnapshot.ok === true && verifiedSnapshot.snapshot && verifiedSnapshot.meta) {
    snapResult = verifiedSnapshot;
  } else {
    return refuse("SNAPSHOT_HASH_MISMATCH", "No verified snapshot and SHA-256 manifest provided.");
  }

  if (!snapResult.ok) {
    return snapResult;
  }

  const { snapshot, meta } = snapResult;

  // 2. Validate CUSIP check digit strictly
  const cusipCheck = validateCusip(cusip);
  if (!cusipCheck.ok) {
    return refuse("CUSIP_CHECK_DIGIT", cusipCheck.reason, { cusip: String(cusip ?? "") });
  }

  // 3. Validate face value ($100 multiples only)
  const faceResult = resolveFaceCents({ faceCents, faceDollars });
  if (!faceResult.ok) {
    return refuse("FACE_NOT_MULTIPLE_OF_100", faceResult.message);
  }
  const validFaceCents = faceResult.value;

  // 3b. Validate optional custom secondary-market purchase price per $100
  const customPriceResult = resolveOptionalCustomPrice(customOldPricePer100);
  if (!customPriceResult.ok) {
    return refuse("CUSTOM_PRICE_INVALID", customPriceResult.message);
  }
  const normalizedCustomOldPrice = customPriceResult.value;

  // 4. Find maturing leg candidates by CUSIP
  const cusipRows = snapshot.rows.filter((r) => r.cusip === cusip);
  if (cusipRows.length === 0) {
    return refuse(
      "CUSIP_NOT_IN_SNAPSHOT",
      `CUSIP ${cusip} is not present in the ${meta.snapshot_date} Treasury bill snapshot.`,
      { cusip }
    );
  }

  // 5. Disambiguate purchase auction by (cusip, issue_date)
  let oldLeg;
  const trimmedIssueDate = typeof issueDate === "string" && issueDate.trim() !== "" ? issueDate.trim() : null;

  if (trimmedIssueDate === null) {
    // Fail closed whenever the purchase auction cannot be proven unique. A CUSIP is
    // ambiguous when the snapshot holds several auctions of it OR when ANY matching row
    // is a reopening: a lone `reopening: true` row means the original issue (and possibly
    // other reopenings) happened before the snapshot's coverage window, so auto-selecting
    // that single row could silently price the wrong auction.
    const anyReopening = cusipRows.some((r) => r.reopening === true);
    if (cusipRows.length > 1 || anyReopening) {
      const candidates = cusipRows
        .slice()
        .sort((a, b) => a.issue_date.localeCompare(b.issue_date))
        .map((r) => ({
          cusip: r.cusip,
          issue_date: r.issue_date,
          auction_date: r.auction_date,
          maturity_date: r.maturity_date,
          security_term: r.security_term,
          term_weeks: r.term_weeks,
          reopening: r.reopening,
          is_cmb: r.is_cmb
        }));
      const availableIssueDates = candidates.map((c) => c.issue_date);
      // Without the original (non-reopening) issue in the snapshot, earlier auctions of
      // this CUSIP are known to exist outside the snapshot's coverage window.
      const earlierAuctionsMayPredateSnapshot =
        anyReopening && !cusipRows.some((r) => r.reopening === false);
      const coverageStart =
        snapshot.date_window && isValidCalendarDate(snapshot.date_window.issue_date_start)
          ? snapshot.date_window.issue_date_start
          : null;
      const auctionWord = candidates.length === 1 ? "auction" : "auctions";
      let message =
        `CUSIP ${cusip} was sold at more than one Treasury auction (reopenings), so the purchase auction cannot be chosen automatically. ` +
        `Supply the exact purchase issue date from your brokerage confirmation to continue. ` +
        `The ${meta.snapshot_date} snapshot holds ${candidates.length} ${auctionWord} of this CUSIP, issued ${availableIssueDates.join(", ")}.`;
      if (earlierAuctionsMayPredateSnapshot) {
        message +=
          ` Earlier auctions of this reopened CUSIP may predate snapshot coverage` +
          (coverageStart !== null ? ` (issue dates from ${coverageStart})` : "") +
          `; if your purchase issue date is not listed, this snapshot cannot build your receipt.`;
      }
      return refuse("AMBIGUOUS_PURCHASE_AUCTION", message, {
        cusip,
        candidates,
        available_issue_dates: availableIssueDates,
        earlier_auctions_may_predate_snapshot: earlierAuctionsMayPredateSnapshot,
        snapshot_issue_date_start: coverageStart
      });
    }
    oldLeg = cusipRows[0];
  } else {
    const exactOld = cusipRows.filter((r) => r.issue_date === trimmedIssueDate);
    if (exactOld.length === 0) {
      return refuse(
        "CUSIP_NOT_IN_SNAPSHOT",
        `No auction found for CUSIP ${cusip} with issue date ${trimmedIssueDate} in snapshot ${meta.snapshot_date}.`,
        { cusip, issue_date: trimmedIssueDate }
      );
    }
    if (exactOld.length > 1) {
      return refuse(
        "AMBIGUOUS_PURCHASE_AUCTION",
        `Multiple rows matched (${cusip}, ${trimmedIssueDate}) in snapshot ${meta.snapshot_date}.`,
        { cusip, issue_date: trimmedIssueDate }
      );
    }
    oldLeg = exactOld[0];
  }

  // 6. Exclude Cash Management Bills (CMBs)
  if (oldLeg.is_cmb) {
    return refuse(
      "CMB_EXCLUDED",
      `CUSIP ${oldLeg.cusip} (${oldLeg.security_term}, issued ${oldLeg.issue_date}) is a Cash Management Bill. CMBs do not follow regular weekly rollover schedules and are excluded.`,
      { cusip: oldLeg.cusip, issue_date: oldLeg.issue_date, security_term: oldLeg.security_term }
    );
  }

  // 7. Enforce supported weekly terms: 4, 6, 8, 13, 17, 26, 52 weeks
  if (oldLeg.term_weeks === null || !SUPPORTED_TERMS_SET.has(oldLeg.term_weeks)) {
    return refuse(
      "TERM_UNSUPPORTED",
      `${oldLeg.security_term} bills are outside the supported weekly rollover terms (4, 6, 8, 13, 17, 26, 52 weeks).`,
      { cusip: oldLeg.cusip, issue_date: oldLeg.issue_date, security_term: oldLeg.security_term }
    );
  }

  // 8. Check maturing bill price availability
  if (oldLeg.price_per100 === null) {
    return refuse(
      "PRICE_PENDING",
      `Auction price is not yet published for maturing bill ${oldLeg.cusip} (issued ${oldLeg.issue_date}).`,
      { cusip: oldLeg.cusip, issue_date: oldLeg.issue_date, leg: "old" }
    );
  }

  // 9. Match replacement leg: single non-CMB bill of same term with issue_date === old.maturity_date
  const sameTermNonCmb = snapshot.rows.filter(
    (r) => !r.is_cmb && r.term_weeks === oldLeg.term_weeks
  );
  const exactReplacements = sameTermNonCmb.filter(
    (r) => r.issue_date === oldLeg.maturity_date
  );

  if (exactReplacements.length > 1) {
    return refuse(
      "MULTIPLE_REPLACEMENTS",
      `Found ${exactReplacements.length} non-CMB ${oldLeg.security_term} replacement bills settling on ${oldLeg.maturity_date}. Refusing to guess.`,
      {
        cusip: oldLeg.cusip,
        issue_date: oldLeg.issue_date,
        maturity_date: oldLeg.maturity_date,
        replacement_cusips: exactReplacements.map((r) => r.cusip)
      }
    );
  }

  if (exactReplacements.length === 0) {
    // Check for a holiday-style issue-date gap within [-3, +4] calendar days of maturity_date.
    // The upper bound stays below 7 so the next ordinary weekly issue of the same term
    // (exactly +7 days) reports NO_REPLACEMENT instead of a false holiday ISSUE_DATE_GAP.
    const matDay = isoDateToDayIndex(oldLeg.maturity_date);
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
      return refuse(
        "ISSUE_DATE_GAP",
        `No ${oldLeg.security_term} bill settled on maturity date ${oldLeg.maturity_date}; nearest same-term issue date is ${nearest.row.issue_date} (${nearest.row.cusip}). Refusing to bridge a settlement date gap.`,
        {
          cusip: oldLeg.cusip,
          issue_date: oldLeg.issue_date,
          maturity_date: oldLeg.maturity_date,
          nearest_issue_date: nearest.row.issue_date,
          nearest_cusip: nearest.row.cusip
        }
      );
    }

    return refuse(
      "NO_REPLACEMENT",
      `No ${oldLeg.security_term} replacement bill with issue date ${oldLeg.maturity_date} is present in snapshot ${meta.snapshot_date}.`,
      {
        cusip: oldLeg.cusip,
        issue_date: oldLeg.issue_date,
        maturity_date: oldLeg.maturity_date
      }
    );
  }

  const newLeg = exactReplacements[0];

  // 10. Check replacement bill price availability
  if (newLeg.price_per100 === null) {
    return refuse(
      "PRICE_PENDING",
      `Replacement bill ${newLeg.cusip} (${newLeg.security_term}, issue date ${newLeg.issue_date}) has been announced, but its auction price is not yet published.`,
      {
        cusip: oldLeg.cusip,
        issue_date: oldLeg.issue_date,
        replacement_cusip: newLeg.cusip,
        replacement_issue_date: newLeg.issue_date,
        leg: "new"
      }
    );
  }

  // 11. Exact BigInt rollover math + canonical receipt
  const effectiveOldPricePer100 = normalizedCustomOldPrice ?? oldLeg.price_per100;
  const amounts = computeRolloverAmounts({
    faceCents: validFaceCents,
    oldPricePer100: effectiveOldPricePer100,
    newPricePer100: newLeg.price_per100
  });

  const receipt = buildReceipt({
    oldLeg,
    newLeg,
    amounts,
    snapshotMeta: meta,
    customOldPricePer100: normalizedCustomOldPrice
  });

  return {
    ok: true,
    receipt,
    refusal: null
  };
}
