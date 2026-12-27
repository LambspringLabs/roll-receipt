#!/usr/bin/env node
/**
 * Live + offline US Treasury bill snapshot builder and fail-closed validator.
 *
 * Sources:
 *   1. US Treasury Fiscal Data `auctions_query` API (primary historical archive):
 *      https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/od/auctions_query
 *   2. US Treasury Bureau of the Fiscal Service TreasuryDirect TA_WS API (live upstream):
 *      https://www.treasurydirect.gov/TA_WS/securities/search?format=json
 *
 * Both official Treasury APIs are fetched in live mode, cross-checked across every
 * overlapping (cusip, issue_date) row including auction_date (failing closed on any
 * missing field, dropped row, duplicate row, or conflict), normalized into a single
 * deterministic snapshot, hashed with SHA-256, and PDF-link-checked from API-provided
 * filenames only.
 *
 * Usage:
 *   node scripts/snapshot.mjs                                  # live fetch for today (America/New_York)
 *   node scripts/snapshot.mjs --date 2027-01-05                # live fetch for explicit date
 *   node scripts/snapshot.mjs --date 2026-12-26 --allow-overwrite
 *   node scripts/snapshot.mjs --offline                        # zero network; verify committed manifest + snapshot + raw provenance
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { sha256Hex } from "../src/sha256.mjs";
import { parsePriceMicro, parseRateMilli } from "../src/money.mjs";
import { validateCusip } from "../src/cusip.mjs";
import {
  buildAnnouncementPdfUrl,
  buildResultsPdfUrl
} from "../src/receipt.mjs";
import {
  computeRollReceipt,
  isValidCalendarDate,
  parseTermWeeks,
  validateSnapshotData,
  verifySnapshotText
} from "../src/pair.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_SNAPSHOTS_DIR = path.join(REPO_ROOT, "data", "snapshots");

const FISCAL_DATA_BASE =
  "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/od/auctions_query";
const TREASURY_DIRECT_BASE =
  "https://www.treasurydirect.gov/TA_WS/securities/search";

// Fixed window start. 2024-12-01 covers every 4/6/8/13/17/26/52-week bill maturing anywhere in
// calendar year 2026 (the earliest 52-week bill maturing in 2026 was issued 2025-01-23 and matures
// 2026-01-22) plus the 2024-12-26 52-week issue and earlier reopenings around the start of the window.
export const FETCH_START_DATE = "2024-12-01";
export const FISCAL_DATA_PAGE_SIZE = 1000;
const FETCH_LOOKAHEAD_DAYS = 45;
// Floor sized for the 2024-12-01 window (693 rows at the 2026-12-27 refresh); the row count only grows.
export const DEFAULT_MIN_ROWS = 550;
const PDF_CHECK_CONCURRENCY = 16;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Format a Date object as YYYY-MM-DD in America/New_York time.
 */
export function getEasternDateString(now = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const formatted = formatter.format(now);
  if (!ISO_DATE_RE.test(formatted)) {
    throw new Error(`Unexpected Eastern date formatting result: "${formatted}"`);
  }
  return formatted;
}

/**
 * Add signed calendar days to an ISO YYYY-MM-DD date string (UTC calendar arithmetic).
 */
export function addDaysIso(isoDate, days) {
  if (typeof isoDate !== "string" || !ISO_DATE_RE.test(isoDate)) {
    throw new Error(`Invalid ISO date for addDaysIso: "${String(isoDate)}"`);
  }
  const [y, m, d] = isoDate.split("-").map((part) => parseInt(part, 10));
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = String(dt.getUTCFullYear()).padStart(4, "0");
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/**
 * Parse CLI arguments for scripts/snapshot.mjs.
 */
export function parseCliArgs(argv, now = new Date()) {
  let offline = false;
  let allowOverwrite = false;
  let allowMigrationDrop = false;
  let snapshotDate = null;
  let snapshotsDir = DEFAULT_SNAPSHOTS_DIR;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--offline") {
      offline = true;
    } else if (arg === "--allow-overwrite") {
      allowOverwrite = true;
    } else if (arg === "--allow-migration-drop") {
      allowMigrationDrop = true;
    } else if (arg.startsWith("--date=")) {
      snapshotDate = arg.slice("--date=".length);
    } else if (arg === "--date") {
      if (i + 1 >= argv.length) {
        throw new Error("--date requires a YYYY-MM-DD value.");
      }
      snapshotDate = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--snapshots-dir=")) {
      snapshotsDir = path.resolve(arg.slice("--snapshots-dir=".length));
    } else if (arg === "--snapshots-dir") {
      if (i + 1 >= argv.length) {
        throw new Error("--snapshots-dir requires a directory path.");
      }
      snapshotsDir = path.resolve(argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (snapshotDate === null) {
    snapshotDate = getEasternDateString(now);
  }
  if (!isValidCalendarDate(snapshotDate)) {
    throw new Error(`Invalid --date "${snapshotDate}": expected a valid Gregorian YYYY-MM-DD date.`);
  }

  return { offline, allowOverwrite, allowMigrationDrop, snapshotDate, snapshotsDir };
}

function cleanNullable(value) {
  if (value === null || value === undefined) {
    return null;
  }
  const s = String(value).trim();
  if (s === "" || s.toLowerCase() === "null") {
    return null;
  }
  return s;
}

function parseIsoDateRequired(value, fieldName, rowContext) {
  const cleaned = cleanNullable(value);
  if (cleaned === null) {
    throw new Error(`Missing required date field ${fieldName} (${rowContext})`);
  }
  const iso = cleaned.length >= 10 ? cleaned.slice(0, 10) : cleaned;
  if (!isValidCalendarDate(iso)) {
    throw new Error(`Invalid Gregorian calendar date for ${fieldName} (${rowContext}): "${value}"`);
  }
  return iso;
}

function validatePricedResultsPdf(priceRaw, pdfResults, auctionDate, rowContext) {
  if (priceRaw !== null && pdfResults === null) {
    throw new Error(`Priced row missing required results PDF filename (${rowContext})`);
  }
  if (pdfResults !== null) {
    buildResultsPdfUrl(pdfResults);
    const match = /^R_(\d{8})_\d+\.pdf$/.exec(pdfResults);
    const expectedStamp = auctionDate.replaceAll("-", "");
    if (!match || match[1] !== expectedStamp) {
      throw new Error(
        `Results PDF filename "${pdfResults}" date does not match auction_date "${auctionDate}" (${rowContext})`
      );
    }
  }
}

function parseYesNoStrict(value, fieldName, rowContext) {
  const cleaned = cleanNullable(value);
  if (cleaned === "Yes") return true;
  if (cleaned === "No") return false;
  throw new Error(`Expected "Yes" or "No" for ${fieldName} (${rowContext}), received "${String(value)}"`);
}

function requireString(value, fieldName, rowContext) {
  const cleaned = cleanNullable(value);
  if (cleaned === null) {
    throw new Error(`Missing required field ${fieldName} (${rowContext})`);
  }
  return cleaned;
}

/**
 * Fiscal Data strips trailing decimal zeros on some price_per100 strings
 * (e.g. "99.545" instead of "99.545000"), whereas TreasuryDirect preserves
 * all 6 decimal places. Pad 1..6 fractional digits to exact 6 decimals at
 * ingest time while rejecting 0 decimals, 7+ decimals, signs, or exponents.
 * Downstream money math in src/money.mjs always requires exact 6 decimals.
 */
function normalizeFiscalDataPriceString(rawPrice, rowContext) {
  const cleaned = cleanNullable(rawPrice);
  if (cleaned === null) {
    return null;
  }
  const match = /^(0|[1-9]\d*)\.(\d{1,6})$/.exec(cleaned);
  if (!match) {
    throw new Error(`Unexpected Fiscal Data price_per100 format (${rowContext}): "${cleaned}"`);
  }
  const normalized = `${match[1]}.${match[2].padEnd(6, "0")}`;
  parsePriceMicro(normalized);
  return normalized;
}

/**
 * Normalize an upstream Treasury percentage string (investment_rate / discount_rate) to exact
 * 3 decimal places (e.g. "3.970", "0.000").
 *
 * Fiscal Data publishes rates with 6 fractional digits (e.g. "3.970000") and may strip trailing
 * zeros; TreasuryDirect publishes 3 fractional digits (e.g. "3.970").
 * Fails closed if digits 4..6 are non-zero (never silently truncates/rounds) or on malformed input.
 */
export function normalizeRateString(
  rawRate,
  { allowUpTo6Decimals = false, fieldName = "rate", rowContext = "unknown" } = {}
) {
  const cleaned = cleanNullable(rawRate);
  if (cleaned === null) {
    return null;
  }
  const pattern = allowUpTo6Decimals
    ? /^(0|[1-9]\d*)(?:\.(\d{1,6}))?$/
    : /^(0|[1-9]\d*)(?:\.(\d{1,3}))?$/;
  const match = pattern.exec(cleaned);
  if (!match) {
    throw new Error(`Unexpected ${fieldName} format (${rowContext}): "${cleaned}"`);
  }
  const intPart = match[1];
  const fracPart = match[2] ?? "";
  if (fracPart.length > 3 && !/^0+$/.test(fracPart.slice(3))) {
    throw new Error(
      `Refusing non-zero sub-milli precision in ${fieldName} (${rowContext}): "${cleaned}"`
    );
  }
  const normalized = `${intPart}.${fracPart.slice(0, 3).padEnd(3, "0")}`;
  parseRateMilli(normalized);
  return normalized;
}

/**
 * Normalize a single Fiscal Data `auctions_query` row (pinned API field names).
 * Fails closed on any missing required field including auction_date.
 */
export function normalizeFiscalDataRow(raw) {
  const cusip = requireString(raw.cusip, "cusip", "fiscaldata");
  const ctx = `fiscaldata:${cusip}:${String(raw.issue_date ?? "")}`;
  const securityType = requireString(raw.security_type, "security_type", ctx);
  if (securityType !== "Bill") {
    throw new Error(`Unexpected non-Bill row in Fiscal Data response (${ctx}): ${securityType}`);
  }
  const securityTerm = requireString(raw.security_term, "security_term", ctx);
  const auctionDate = parseIsoDateRequired(raw.auction_date, "auction_date", ctx);
  const issueDate = parseIsoDateRequired(raw.issue_date, "issue_date", ctx);
  const maturityDate = parseIsoDateRequired(raw.maturity_date, "maturity_date", ctx);
  const priceRaw = normalizeFiscalDataPriceString(raw.price_per100, ctx);
  const investmentRate = normalizeRateString(raw.high_investment_rate, {
    allowUpTo6Decimals: true,
    fieldName: "high_investment_rate",
    rowContext: ctx
  });
  const discountRate = normalizeRateString(raw.high_discnt_rate, {
    allowUpTo6Decimals: true,
    fieldName: "high_discnt_rate",
    rowContext: ctx
  });
  if (priceRaw === null && (investmentRate !== null || discountRate !== null)) {
    throw new Error(
      `Pending Fiscal Data row has null price_per100 but non-null rate (${ctx})`
    );
  }
  const isCmb = parseYesNoStrict(raw.cash_management_bill_cmb, "cash_management_bill_cmb", ctx);
  const reopening = parseYesNoStrict(raw.reopening, "reopening", ctx);
  const pdfResults = cleanNullable(raw.pdf_filenm_comp_results);
  const pdfAnnouncement = cleanNullable(raw.pdf_filenm_announcemt);
  validatePricedResultsPdf(priceRaw, pdfResults, auctionDate, ctx);
  if (pdfAnnouncement !== null) {
    buildAnnouncementPdfUrl(pdfAnnouncement);
  }
  const cusipCheck = validateCusip(cusip);
  if (!cusipCheck.ok) {
    throw new Error(`Invalid CUSIP in Fiscal Data (${ctx}): ${cusipCheck.reason}`);
  }

  return {
    cusip,
    security_type: "Bill",
    security_term: securityTerm,
    term_weeks: parseTermWeeks(securityTerm),
    auction_date: auctionDate,
    issue_date: issueDate,
    maturity_date: maturityDate,
    price_per100: priceRaw,
    investment_rate: investmentRate,
    discount_rate: discountRate,
    reopening,
    is_cmb: isCmb,
    pdf_results_filename: pdfResults,
    pdf_announcement_filename: pdfAnnouncement,
    source: "fiscaldata"
  };
}

/**
 * Normalize a single TreasuryDirect `TA_WS` row (pinned API field names).
 * Strictly requires competitiveAuctionCloseDate (never falls back to issueDate).
 */
export function normalizeTreasuryDirectRow(raw) {
  const cusip = requireString(raw.cusip, "cusip", "treasurydirect");
  const ctx = `treasurydirect:${cusip}:${String(raw.issueDate ?? "")}`;
  const securityType = requireString(raw.securityType, "securityType", ctx);
  if (securityType !== "Bill") {
    throw new Error(`Unexpected non-Bill row in TreasuryDirect response (${ctx}): ${securityType}`);
  }
  const securityTerm = requireString(raw.securityTerm, "securityTerm", ctx);
  const auctionDate = parseIsoDateRequired(
    raw.competitiveAuctionCloseDate,
    "competitiveAuctionCloseDate",
    ctx
  );
  const issueDate = parseIsoDateRequired(raw.issueDate, "issueDate", ctx);
  const maturityDate = parseIsoDateRequired(raw.maturityDate, "maturityDate", ctx);
  const priceRaw = cleanNullable(raw.highPrice);
  if (priceRaw !== null) {
    parsePriceMicro(priceRaw);
  }
  const investmentRate = normalizeRateString(raw.investmentRate, {
    allowUpTo6Decimals: false,
    fieldName: "investmentRate",
    rowContext: ctx
  });
  const discountRate = normalizeRateString(raw.highRate, {
    allowUpTo6Decimals: false,
    fieldName: "highRate",
    rowContext: ctx
  });
  if (priceRaw === null && (investmentRate !== null || discountRate !== null)) {
    throw new Error(
      `Pending TreasuryDirect row has null highPrice but non-null rate (${ctx})`
    );
  }
  const isCmb = parseYesNoStrict(raw.cashManagementBill, "cashManagementBill", ctx);
  const reopening = parseYesNoStrict(raw.reopening, "reopening", ctx);
  const pdfResults = cleanNullable(raw.treasuryAuctionResultsPressReleaseFileName);
  const pdfAnnouncement = cleanNullable(raw.treasuryOfferingAnnouncementPressReleaseFileName);
  validatePricedResultsPdf(priceRaw, pdfResults, auctionDate, ctx);
  if (pdfAnnouncement !== null) {
    buildAnnouncementPdfUrl(pdfAnnouncement);
  }
  const cusipCheck = validateCusip(cusip);
  if (!cusipCheck.ok) {
    throw new Error(`Invalid CUSIP in TreasuryDirect (${ctx}): ${cusipCheck.reason}`);
  }

  return {
    cusip,
    security_type: "Bill",
    security_term: securityTerm,
    term_weeks: parseTermWeeks(securityTerm),
    auction_date: auctionDate,
    issue_date: issueDate,
    maturity_date: maturityDate,
    price_per100: priceRaw,
    investment_rate: investmentRate,
    discount_rate: discountRate,
    reopening,
    is_cmb: isCmb,
    pdf_results_filename: pdfResults,
    pdf_announcement_filename: pdfAnnouncement,
    source: "treasurydirect"
  };
}

function rowKey(row) {
  return `${row.cusip}|${row.issue_date}`;
}

/**
 * Reconcile normalized Fiscal Data and TreasuryDirect bill rows fail-closed:
 *   - Rejects duplicate (cusip, issue_date) keys within either source
 *   - Requires every Fiscal Data row to exist in TreasuryDirect (catches silent drops)
 *   - Verifies exact agreement on auction_date, maturity_date, security_term, is_cmb,
 *     reopening, price_per100 (when priced in both), and pdf_results_filename (when present in both)
 *   - Labels `fiscaldata+treasurydirect` ONLY when genuinely corroborated by both sources
 *   - Enforces a minimum row-count floor
 */
export function reconcileSources(fdNormalized, tdNormalized, { minRows = DEFAULT_MIN_ROWS } = {}) {
  const fdMap = new Map();
  for (const row of fdNormalized) {
    const key = rowKey(row);
    if (fdMap.has(key)) {
      throw new Error(`Duplicate (cusip, issue_date) in Fiscal Data: ${key}`);
    }
    fdMap.set(key, row);
  }

  const tdMap = new Map();
  for (const row of tdNormalized) {
    const key = rowKey(row);
    if (tdMap.has(key)) {
      throw new Error(`Duplicate (cusip, issue_date) in TreasuryDirect: ${key}`);
    }
    tdMap.set(key, row);
  }

  // Every Fiscal Data row in the window must exist in TreasuryDirect
  for (const [key] of fdMap.entries()) {
    if (!tdMap.has(key)) {
      throw new Error(`Missing Fiscal Data row in TreasuryDirect response: ${key}`);
    }
  }

  const mergedRows = [];
  let overlapCount = 0;
  let overlapPricedVerified = 0;
  let overlapRatesVerified = 0;
  let updatedFromTdCount = 0;
  let addedFromTdCount = 0;

  for (const [key, tdRow] of tdMap.entries()) {
    const fdRow = fdMap.get(key);
    if (!fdRow) {
      mergedRows.push({ ...tdRow, source: "treasurydirect" });
      addedFromTdCount += 1;
      continue;
    }

    overlapCount += 1;
    if (
      fdRow.auction_date !== tdRow.auction_date ||
      fdRow.maturity_date !== tdRow.maturity_date ||
      fdRow.security_term !== tdRow.security_term ||
      fdRow.is_cmb !== tdRow.is_cmb ||
      fdRow.reopening !== tdRow.reopening
    ) {
      throw new Error(
        `Cross-source metadata mismatch for ${key}: ` +
        `FiscalData=${JSON.stringify(fdRow)} vs TreasuryDirect=${JSON.stringify(tdRow)}`
      );
    }

    if (fdRow.price_per100 !== null && tdRow.price_per100 !== null) {
      if (fdRow.price_per100 !== tdRow.price_per100) {
        throw new Error(
          `Cross-source price mismatch for ${key}: ` +
          `FiscalData=${fdRow.price_per100} vs TreasuryDirect=${tdRow.price_per100}`
        );
      }
      if (fdRow.investment_rate !== tdRow.investment_rate) {
        throw new Error(
          `Cross-source investment_rate mismatch for ${key}: ` +
          `FiscalData=${String(fdRow.investment_rate)} vs TreasuryDirect=${String(tdRow.investment_rate)}`
        );
      }
      if (fdRow.discount_rate !== tdRow.discount_rate) {
        throw new Error(
          `Cross-source discount_rate mismatch for ${key}: ` +
          `FiscalData=${String(fdRow.discount_rate)} vs TreasuryDirect=${String(tdRow.discount_rate)}`
        );
      }
      if (
        fdRow.pdf_results_filename !== null &&
        tdRow.pdf_results_filename !== null &&
        fdRow.pdf_results_filename !== tdRow.pdf_results_filename
      ) {
        throw new Error(
          `Cross-source PDF filename mismatch for ${key}: ` +
          `FiscalData=${fdRow.pdf_results_filename} vs TreasuryDirect=${tdRow.pdf_results_filename}`
        );
      }
      overlapPricedVerified += 1;
      if (fdRow.investment_rate !== null && fdRow.discount_rate !== null) {
        overlapRatesVerified += 1;
      }
      mergedRows.push({
        ...fdRow,
        source: "fiscaldata+treasurydirect"
      });
    } else if (fdRow.price_per100 === null && tdRow.price_per100 !== null) {
      mergedRows.push({
        ...tdRow,
        source: "treasurydirect"
      });
      updatedFromTdCount += 1;
    } else if (fdRow.price_per100 !== null && tdRow.price_per100 === null) {
      throw new Error(
        `Cross-source price presence mismatch for ${key}: FiscalData has price ${fdRow.price_per100} but TreasuryDirect is null`
      );
    } else {
      mergedRows.push({
        ...fdRow,
        source: "fiscaldata+treasurydirect"
      });
    }
  }

  if (mergedRows.length < minRows) {
    throw new Error(
      `Snapshot row count ${mergedRows.length} fell below required floor ${minRows}.`
    );
  }

  mergedRows.sort((a, b) => {
    const d = a.issue_date.localeCompare(b.issue_date);
    if (d !== 0) return d;
    const c = a.cusip.localeCompare(b.cusip);
    if (c !== 0) return c;
    return a.security_term.localeCompare(b.security_term);
  });

  return {
    rows: mergedRows,
    reconciliation: {
      overlap_rows: overlapCount,
      overlap_priced_verified_exact: overlapPricedVerified,
      overlap_rates_verified_exact: overlapRatesVerified,
      updated_pending_from_treasurydirect: updatedFromTdCount,
      added_post_lag_from_treasurydirect: addedFromTdCount,
      conflicts: 0
    }
  };
}

/**
 * Load rows from the latest previously committed snapshot in snapshotsDir (if manifest.json exists).
 */
export function loadPriorSnapshotRows(snapshotsDir) {
  const manifestPath = path.join(snapshotsDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    return null;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const snapPath = path.join(snapshotsDir, manifest.snapshot_file);
  if (!fs.existsSync(snapPath)) {
    throw new Error(`Prior manifest references missing snapshot file: ${manifest.snapshot_file}`);
  }
  const raw = fs.readFileSync(snapPath, "utf8");
  const verified = verifySnapshotText(raw, manifest.sha256, manifest.snapshot_file);
  if (!verified.ok) {
    throw new Error(
      `Prior committed snapshot failed integrity verification before refresh: ${verified.refusal.code}`
    );
  }
  return {
    snapshotFile: manifest.snapshot_file,
    snapshotDate: manifest.snapshot_date,
    rows: verified.snapshot.rows
  };
}

/**
 * Enforce monotonic preservation against the prior committed snapshot:
 * Since FETCH_START_DATE is fixed (and only ever moves earlier), every (cusip, issue_date) key observed
 * in the prior snapshot must remain present in any newly built snapshot (and no
 * previously priced row may regress to pending or mutate its historical facts),
 * unless --allow-migration-drop is explicitly supplied.
 */
export function assertMonotonicPriorSnapshot(
  priorRows,
  nextRows,
  { allowMigrationDrop = false } = {}
) {
  if (!Array.isArray(priorRows) || priorRows.length === 0) {
    return;
  }
  const nextByKey = new Map();
  for (const row of nextRows) {
    nextByKey.set(rowKey(row), row);
  }

  const missingKeys = [];
  const mutatedKeys = [];
  for (const prior of priorRows) {
    const key = rowKey(prior);
    const next = nextByKey.get(key);
    if (!next) {
      missingKeys.push(key);
      continue;
    }
    if (
      prior.maturity_date !== next.maturity_date ||
      prior.auction_date !== next.auction_date ||
      prior.security_term !== next.security_term ||
      prior.is_cmb !== next.is_cmb ||
      prior.reopening !== next.reopening
    ) {
      mutatedKeys.push(`${key} (metadata drift)`);
      continue;
    }
    if (prior.price_per100 !== null) {
      if (next.price_per100 === null) {
        mutatedKeys.push(`${key} (priced row regressed to pending)`);
      } else if (prior.price_per100 !== next.price_per100) {
        mutatedKeys.push(`${key} (price ${prior.price_per100} -> ${next.price_per100})`);
      }
    }
    if (prior.investment_rate !== undefined && prior.investment_rate !== null) {
      if (next.investment_rate !== prior.investment_rate) {
        mutatedKeys.push(
          `${key} (investment_rate ${prior.investment_rate} -> ${String(next.investment_rate)})`
        );
      }
    }
    if (prior.discount_rate !== undefined && prior.discount_rate !== null) {
      if (next.discount_rate !== prior.discount_rate) {
        mutatedKeys.push(
          `${key} (discount_rate ${prior.discount_rate} -> ${String(next.discount_rate)})`
        );
      }
    }
  }

  if (missingKeys.length > 0 && !allowMigrationDrop) {
    const preview = missingKeys.slice(0, 10).join(", ");
    const suffix = missingKeys.length > 10 ? ` (+${missingKeys.length - 10} more)` : "";
    throw new Error(
      `Refusing snapshot build: ${missingKeys.length} previously observed (cusip, issue_date) auction(s) disappeared from upstream data: ${preview}${suffix}. Pass --allow-migration-drop only for intentional window migrations (note: this flag waives both missing-key checks and historical price/metadata immutability checks).`
    );
  }
  if (mutatedKeys.length > 0 && !allowMigrationDrop) {
    const preview = mutatedKeys.slice(0, 10).join(", ");
    throw new Error(
      `Refusing snapshot build: ${mutatedKeys.length} historical auction(s) mutated relative to prior snapshot: ${preview}. Pass --allow-migration-drop only for intentional migrations (waives missing-key and historical immutability checks).`
    );
  }
}

function atomicWriteFile(destPath, content) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // best-effort cleanup
      }
    }
    throw err;
  }
}

function stripGeneratedTimestamp(snapshotObj) {
  const { generated_at_utc: _ignored, ...rest } = snapshotObj;
  return rest;
}

/**
 * Validate overwrite policy and optional pre-commit check (such as golden receipt
 * verification) BEFORE atomically staging and renaming the snapshot file on disk.
 * A failing preCommitCheck never touches or clobbers an existing snapshot file.
 */
export function writeSnapshotSafely({
  snapshotsDir,
  snapshotDate,
  snapshot,
  allowOverwrite = false,
  preCommitCheck = null
}) {
  const snapshotFilename = `auctions-${snapshotDate}.json`;
  const snapshotPath = path.join(snapshotsDir, snapshotFilename);
  let snapshotText = `${JSON.stringify(snapshot, null, 2)}\n`;
  let preserveExisting = false;

  if (fs.existsSync(snapshotPath) && !allowOverwrite) {
    const existingText = fs.readFileSync(snapshotPath, "utf8");
    let existingParsed = null;
    try {
      existingParsed = JSON.parse(existingText);
    } catch {
      throw new Error(
        `Refusing to overwrite existing malformed snapshot ${snapshotFilename}. Pass --allow-overwrite to replace it.`
      );
    }
    const existingCore = JSON.stringify(stripGeneratedTimestamp(existingParsed));
    const newCore = JSON.stringify(stripGeneratedTimestamp(snapshot));
    if (existingCore !== newCore) {
      throw new Error(
        `Refusing to overwrite existing snapshot ${snapshotFilename} because its content differs. Pass --allow-overwrite to replace it.`
      );
    }
    snapshotText = existingText;
    preserveExisting = true;
  }

  const snapshotSha256 = sha256Hex(snapshotText);
  const nodeSha256 = crypto.createHash("sha256").update(snapshotText, "utf8").digest("hex");
  if (snapshotSha256 !== nodeSha256) {
    throw new Error(`Internal SHA-256 mismatch: ${snapshotSha256} vs ${nodeSha256}`);
  }

  // Run any pre-commit verification (e.g. golden receipt reconciliation) BEFORE touching disk
  if (typeof preCommitCheck === "function") {
    preCommitCheck({ snapshotFilename, snapshotText, snapshotSha256 });
  }

  if (!preserveExisting) {
    atomicWriteFile(snapshotPath, snapshotText);
  }

  return {
    snapshotFilename,
    snapshotPath,
    snapshotText,
    snapshotSha256,
    byteLength: Buffer.byteLength(snapshotText, "utf8")
  };
}

async function fetchJsonStrict(url) {
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "lambspring-roll-receipt/0.1 (snapshot-builder)"
    }
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  const rawText = await res.text();
  const data = JSON.parse(rawText);
  return { rawText, data };
}

function requireMetaInteger(meta, field, min, page) {
  const value = meta ? meta[field] : undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(
      `Fiscal Data response page ${page} has missing or invalid meta["${field}"] (${JSON.stringify(value)}); expected an integer >= ${min}.`
    );
  }
  return value;
}

/**
 * Fetch every page of Fiscal Data Bill auctions fail-closed.
 *
 * Pagination is never assumed: every page must report integer meta["total-pages"] >= 1 and
 * meta["total-count"] >= 0, those totals must not change between pages, exactly
 * meta["total-pages"] pages must be fetched, and the fetched row total must equal
 * meta["total-count"]. A truncated, short, or drifting response throws instead of
 * silently producing an incomplete snapshot.
 */
export async function fetchAllFiscalDataBills(startDate, { fetchJson = fetchJsonStrict } = {}) {
  const rows = [];
  const pageHashes = [];
  const queryBase =
    `${FISCAL_DATA_BASE}?filter=security_type:eq:Bill,issue_date:gte:${startDate}&sort=issue_date,cusip&page[size]=${FISCAL_DATA_PAGE_SIZE}`;

  let page = 1;
  let totalPages = null;
  let totalCount = null;

  while (totalPages === null || page <= totalPages) {
    const url = `${queryBase}&page[number]=${page}`;
    const { rawText, data } = await fetchJson(url);
    if (!data || typeof data !== "object" || !Array.isArray(data.data)) {
      throw new Error(`Fiscal Data response missing data array on page ${page}`);
    }
    const pageTotalPages = requireMetaInteger(data.meta, "total-pages", 1, page);
    const pageTotalCount = requireMetaInteger(data.meta, "total-count", 0, page);
    if (totalPages === null) {
      totalPages = pageTotalPages;
      totalCount = pageTotalCount;
    } else if (pageTotalPages !== totalPages || pageTotalCount !== totalCount) {
      throw new Error(
        `Fiscal Data pagination totals changed mid-fetch on page ${page}: ` +
        `total-pages ${totalPages} -> ${pageTotalPages}, total-count ${totalCount} -> ${pageTotalCount}.`
      );
    }
    if (data.data.length > FISCAL_DATA_PAGE_SIZE) {
      throw new Error(
        `Fiscal Data page ${page} returned ${data.data.length} rows, above the requested page size ${FISCAL_DATA_PAGE_SIZE}.`
      );
    }
    pageHashes.push({
      page,
      url,
      rows: data.data.length,
      sha256: crypto.createHash("sha256").update(rawText, "utf8").digest("hex")
    });
    rows.push(...data.data);
    page += 1;
  }

  if (pageHashes.length !== totalPages) {
    throw new Error(
      `Fiscal Data page count mismatch: fetched ${pageHashes.length} page(s) but meta["total-pages"] is ${totalPages}.`
    );
  }
  if (rows.length !== totalCount) {
    throw new Error(
      `Fiscal Data row count mismatch: fetched ${rows.length} row(s) across ${pageHashes.length} page(s) but meta["total-count"] is ${totalCount}.`
    );
  }

  return { rows, pageHashes, queryBase, totalPages, totalCount };
}

async function fetchTreasuryDirectBills(startDate, endDate) {
  const url =
    `${TREASURY_DIRECT_BASE}?format=json&type=Bill&issueDate=${startDate},${endDate}`;
  const { rawText, data } = await fetchJsonStrict(url);
  if (!Array.isArray(data)) {
    throw new Error("TreasuryDirect response is not a JSON array.");
  }
  return {
    rows: data,
    url,
    sha256: crypto.createHash("sha256").update(rawText, "utf8").digest("hex")
  };
}

/**
 * HEAD-check every official Treasury PDF URL fail-closed: each must answer HTTP 200 with a
 * content-type that includes application/pdf (an HTML soft-404 served with 200 is rejected).
 */
export async function linkCheckAllPdfUrls(urls, { fetchImpl = fetch } = {}) {
  const results = new Array(urls.length);
  let cursor = 0;

  async function worker() {
    while (cursor < urls.length) {
      const idx = cursor;
      cursor += 1;
      const url = urls[idx];
      const res = await fetchImpl(url, {
        method: "HEAD",
        headers: { "User-Agent": "lambspring-roll-receipt/0.1 (pdf-link-check)" }
      });
      if (res.status !== 200) {
        throw new Error(`Official Treasury PDF link check failed (HTTP ${res.status}): ${url}`);
      }
      const contentType = res.headers.get("content-type");
      if (typeof contentType !== "string" || !contentType.toLowerCase().includes("application/pdf")) {
        throw new Error(
          `Official Treasury PDF link check failed (HTTP 200 but content-type "${String(contentType)}" is not application/pdf): ${url}`
        );
      }
      results[idx] = {
        url,
        status: res.status,
        content_type: contentType
      };
    }
  }

  const workers = Array.from(
    { length: Math.min(PDF_CHECK_CONCURRENCY, Math.max(1, urls.length)) },
    () => worker()
  );
  await Promise.all(workers);
  return results;
}

async function runLiveSnapshot({
  snapshotDate,
  allowOverwrite,
  allowMigrationDrop = false,
  snapshotsDir
}) {
  const fetchEndDate = addDaysIso(snapshotDate, FETCH_LOOKAHEAD_DAYS);
  const rawDir = path.join(snapshotsDir, "raw");
  const manifestPath = path.join(snapshotsDir, "manifest.json");
  const prior = loadPriorSnapshotRows(snapshotsDir);

  console.log(`[snapshot] Snapshot date: ${snapshotDate} (fetch window ${FETCH_START_DATE}..${fetchEndDate})`);
  console.log(`[snapshot] Fetching live Fiscal Data auctions_query (Bills >= ${FETCH_START_DATE})...`);
  const fd = await fetchAllFiscalDataBills(FETCH_START_DATE);
  const fdNormalized = fd.rows.map(normalizeFiscalDataRow);

  console.log(`[snapshot] Fetching live TreasuryDirect TA_WS (Bills ${FETCH_START_DATE}..${fetchEndDate})...`);
  const td = await fetchTreasuryDirectBills(FETCH_START_DATE, fetchEndDate);
  const tdNormalized = td.rows.map(normalizeTreasuryDirectRow);

  // Capture exact raw responses for the golden CUSIPs for verifiable provenance
  const fdGolden = await fetchJsonStrict(
    `${FISCAL_DATA_BASE}?filter=cusip:in:(912797TC1,912797XN2)&sort=issue_date&page[size]=50`
  );
  const tdTc1 = await fetchJsonStrict(`${TREASURY_DIRECT_BASE}?format=json&cusip=912797TC1`);
  const tdXn2 = await fetchJsonStrict(`${TREASURY_DIRECT_BASE}?format=json&cusip=912797XN2`);
  const tdXl6 = await fetchJsonStrict(`${TREASURY_DIRECT_BASE}?format=json&cusip=912797XL6`);

  // Keep DEFAULT_MIN_ROWS here so assertMonotonicPriorSnapshot runs next and
  // names the exact missing (cusip, issue_date) keys even on small drops (e.g. 2 rows of 912797WH6).
  const { rows, reconciliation } = reconcileSources(fdNormalized, tdNormalized, {
    minRows: DEFAULT_MIN_ROWS
  });

  // Enforce monotonic preservation against prior committed snapshot BEFORE writing any files
  if (prior) {
    assertMonotonicPriorSnapshot(prior.rows, rows, { allowMigrationDrop });
  }

  const fdMaxIssueDate = fdNormalized.reduce((m, r) => (r.issue_date > m ? r.issue_date : m), "");
  const fdMaxPricedIssueDate = fdNormalized
    .filter((r) => r.price_per100 !== null)
    .reduce((m, r) => (r.issue_date > m ? r.issue_date : m), "");
  const tdMaxIssueDate = tdNormalized.reduce((m, r) => (r.issue_date > m ? r.issue_date : m), "");
  const tdMaxPricedIssueDate = tdNormalized
    .filter((r) => r.price_per100 !== null)
    .reduce((m, r) => (r.issue_date > m ? r.issue_date : m), "");
  const pricedRowCount = rows.filter((r) => r.price_per100 !== null).length;
  const pendingRowCount = rows.length - pricedRowCount;

  const snapshot = {
    schema_version: "treasury-bills-snapshot/v2",
    snapshot_date: snapshotDate,
    generated_at_utc: new Date().toISOString(),
    date_window: {
      issue_date_start: FETCH_START_DATE,
      issue_date_end: fetchEndDate
    },
    pinned_field_map: {
      fiscaldata_auctions_query: {
        cusip: "cusip",
        security_type: "security_type",
        security_term: "security_term",
        auction_date: "auction_date",
        issue_date: "issue_date",
        maturity_date: "maturity_date",
        price_per100: "price_per100",
        investment_rate: "high_investment_rate",
        discount_rate: "high_discnt_rate",
        reopening: "reopening",
        is_cmb: "cash_management_bill_cmb",
        pdf_results_filename: "pdf_filenm_comp_results",
        pdf_announcement_filename: "pdf_filenm_announcemt"
      },
      treasurydirect_ta_ws: {
        cusip: "cusip",
        security_type: "securityType",
        security_term: "securityTerm",
        auction_date: "competitiveAuctionCloseDate",
        issue_date: "issueDate",
        maturity_date: "maturityDate",
        price_per100: "highPrice",
        investment_rate: "investmentRate",
        discount_rate: "highRate",
        reopening: "reopening",
        is_cmb: "cashManagementBill",
        pdf_results_filename: "treasuryAuctionResultsPressReleaseFileName",
        pdf_announcement_filename: "treasuryOfferingAnnouncementPressReleaseFileName"
      }
    },
    row_count: rows.length,
    rows
  };

  // Fail-closed schema validation before writing
  validateSnapshotData(snapshot);

  // Link-check ALL results PDF URLs in the snapshot
  const allPdfUrls = Array.from(
    new Set(
      rows
        .filter((r) => r.pdf_results_filename !== null)
        .map((r) => buildResultsPdfUrl(r.pdf_results_filename))
    )
  ).sort();
  console.log(`[snapshot] Link-checking all ${allPdfUrls.length} official Treasury results PDF URLs...`);
  const allPdfChecks = await linkCheckAllPdfUrls(allPdfUrls);

  const keyPdfFiles = new Set([
    "R_20251223_2.pdf",
    "R_20260622_1.pdf",
    "R_20261221_2.pdf",
    "R_20261222_2.pdf",
    "R_20260526_1.pdf",
    "R_20261123_1.pdf"
  ]);
  const featuredPdfChecks = allPdfChecks.filter((entry) =>
    Array.from(keyPdfFiles).some((name) => entry.url.endsWith(`/${name}`))
  );

  // Verify golden 26-week and 52-week pairs in memory BEFORE atomically writing/replacing snapshot on disk
  let goldenCheck = null;
  let golden52WeekCheck = null;
  const written = writeSnapshotSafely({
    snapshotsDir,
    snapshotDate,
    snapshot,
    allowOverwrite,
    preCommitCheck({ snapshotFilename, snapshotText, snapshotSha256 }) {
      goldenCheck = computeRollReceipt({
        rawSnapshotText: snapshotText,
        expectedSha256: snapshotSha256,
        snapshotFile: snapshotFilename,
        cusip: "912797TC1",
        issueDate: "2026-06-25",
        faceCents: 1_000_000n
      });
      if (!goldenCheck.ok) {
        throw new Error(
          `Golden pair reconciliation failed on live snapshot: ${goldenCheck.refusal.code} - ${goldenCheck.refusal.message}`
        );
      }
      if (
        goldenCheck.receipt.new_leg.cusip !== "912797XN2" ||
        goldenCheck.receipt.amounts.cost_old_cents !== "980587" ||
        goldenCheck.receipt.amounts.cost_new_cents !== "977250" ||
        goldenCheck.receipt.amounts.interest_earned_cents !== "19413" ||
        goldenCheck.receipt.amounts.cash_remaining_cents !== "22750" ||
        goldenCheck.receipt.amounts.replacement_delta_cents !== "3337" ||
        goldenCheck.receipt.amounts.old_investment_rate !== "3.970" ||
        goldenCheck.receipt.amounts.new_investment_rate !== "4.669" ||
        goldenCheck.receipt.amounts.investment_rate_delta_bps !== "69.9" ||
        goldenCheck.receipt.amounts.discount_rate_delta_bps !== "66.0"
      ) {
        throw new Error(
          `Golden pair amounts disagreed with expected verified example: ${JSON.stringify(goldenCheck.receipt.amounts)}`
        );
      }

      golden52WeekCheck = computeRollReceipt({
        rawSnapshotText: snapshotText,
        expectedSha256: snapshotSha256,
        snapshotFile: snapshotFilename,
        cusip: "912797TC1",
        issueDate: "2025-12-26",
        faceCents: 1_000_000n
      });
      if (!golden52WeekCheck.ok || golden52WeekCheck.receipt.new_leg.cusip !== "912797XL6") {
        throw new Error(
          `Golden 52-week pair reconciliation failed on live snapshot: ${JSON.stringify(golden52WeekCheck.refusal ?? golden52WeekCheck.receipt?.new_leg)}`
        );
      }
    }
  });

  fs.mkdirSync(rawDir, { recursive: true });
  const rawFilesToWrite = [
    { rel: "raw/fiscaldata-golden-query.json", content: fdGolden.rawText },
    { rel: "raw/treasurydirect-912797TC1.json", content: tdTc1.rawText },
    { rel: "raw/treasurydirect-912797XN2.json", content: tdXn2.rawText },
    { rel: "raw/treasurydirect-912797XL6.json", content: tdXl6.rawText }
  ];
  const rawProvenanceEntries = [];
  for (const item of rawFilesToWrite) {
    const dest = path.join(snapshotsDir, item.rel);
    atomicWriteFile(dest, item.content);
    rawProvenanceEntries.push({
      file: item.rel,
      sha256: crypto.createHash("sha256").update(item.content, "utf8").digest("hex"),
      byte_length: Buffer.byteLength(item.content, "utf8")
    });
  }

  const manifest = {
    schema_version: "treasury-bills-manifest/v1",
    snapshot_schema_version: "treasury-bills-snapshot/v2",
    snapshot_date: snapshotDate,
    snapshot_file: written.snapshotFilename,
    sha256: written.snapshotSha256,
    byte_length: written.byteLength,
    row_count: rows.length,
    priced_row_count: pricedRowCount,
    pending_row_count: pendingRowCount,
    sources: {
      fiscaldata_auctions_query: {
        endpoint: FISCAL_DATA_BASE,
        query: fd.queryBase,
        row_count: fdNormalized.length,
        max_issue_date: fdMaxIssueDate,
        max_priced_issue_date: fdMaxPricedIssueDate,
        total_pages: fd.totalPages,
        total_count: fd.totalCount,
        lag_note:
          fdMaxPricedIssueDate < snapshotDate
            ? `Fiscal Data auctions_query latest priced bill issue_date was ${fdMaxPricedIssueDate} (latest announced ${fdMaxIssueDate}); rows after that date were supplied by official TreasuryDirect TA_WS.`
            : "Current through snapshot date.",
        page_hashes: fd.pageHashes
      },
      treasurydirect_ta_ws: {
        endpoint: TREASURY_DIRECT_BASE,
        query: td.url,
        row_count: tdNormalized.length,
        max_issue_date: tdMaxIssueDate,
        max_priced_issue_date: tdMaxPricedIssueDate,
        raw_sha256: td.sha256
      },
      reconciliation
    },
    golden_verification: {
      old_cusip: "912797TC1",
      old_issue_date: "2026-06-25",
      new_cusip: goldenCheck.receipt.new_leg.cusip,
      new_issue_date: goldenCheck.receipt.new_leg.issue_date,
      receipt_id: goldenCheck.receipt.receipt_id,
      amounts: goldenCheck.receipt.amounts
    },
    golden_52week_verification: {
      old_cusip: "912797TC1",
      old_issue_date: "2025-12-26",
      new_cusip: golden52WeekCheck.receipt.new_leg.cusip,
      new_issue_date: golden52WeekCheck.receipt.new_leg.issue_date,
      receipt_id: golden52WeekCheck.receipt.receipt_id,
      amounts: golden52WeekCheck.receipt.amounts
    },
    pdf_link_checks: {
      total_checked: allPdfChecks.length,
      all_http_200: allPdfChecks.every((c) => c.status === 200),
      all_content_type_pdf: allPdfChecks.every((c) => c.content_type.toLowerCase().includes("application/pdf")),
      featured: featuredPdfChecks
    },
    raw_provenance_files: rawProvenanceEntries
  };

  atomicWriteFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    `[snapshot] Wrote ${written.snapshotFilename} (${rows.length} rows: ${pricedRowCount} priced + ${pendingRowCount} pending, sha256=${written.snapshotSha256})`
  );
  console.log(
    `[snapshot] Reconciled: FD=${fdNormalized.length} (max priced ${fdMaxPricedIssueDate}), ` +
    `TD=${tdNormalized.length} (max priced ${tdMaxPricedIssueDate}), ` +
    `overlap priced verified=${reconciliation.overlap_priced_verified_exact}, ` +
    `overlap rates verified=${reconciliation.overlap_rates_verified_exact}, conflicts=0, pdfs_200=${allPdfChecks.length}/${allPdfChecks.length}`
  );
  console.log(
    `[snapshot] Golden 912797TC1 (2026-06-25) -> 912797XN2 (2026-12-24) verified: receipt_id=${goldenCheck.receipt.receipt_id}`
  );
  console.log(
    `[snapshot] Golden 52-Week 912797TC1 (2025-12-26) -> 912797XL6 (2026-12-24) verified: receipt_id=${golden52WeekCheck.receipt.receipt_id}`
  );
}

export function runOfflineVerify(snapshotsDir = DEFAULT_SNAPSHOTS_DIR) {
  const manifestPath = path.join(snapshotsDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Manifest missing at ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.schema_version !== "treasury-bills-manifest/v1") {
    throw new Error(`Invalid manifest schema_version: ${manifest.schema_version}`);
  }
  const snapshotPath = path.join(snapshotsDir, manifest.snapshot_file);
  if (!fs.existsSync(snapshotPath)) {
    throw new Error(`Snapshot file missing at ${snapshotPath}`);
  }
  const rawSnapshotText = fs.readFileSync(snapshotPath, "utf8");
  const byteLength = Buffer.byteLength(rawSnapshotText, "utf8");
  if (byteLength !== manifest.byte_length) {
    throw new Error(`Snapshot byte length mismatch: expected ${manifest.byte_length}, got ${byteLength}`);
  }
  const verified = verifySnapshotText(rawSnapshotText, manifest.sha256, manifest.snapshot_file);
  if (!verified.ok) {
    throw new Error(`Offline snapshot verification failed: ${verified.refusal.code} - ${verified.refusal.message}`);
  }
  if (
    manifest.snapshot_schema_version &&
    verified.snapshot.schema_version !== manifest.snapshot_schema_version
  ) {
    throw new Error(
      `Snapshot schema_version mismatch: manifest=${manifest.snapshot_schema_version}, actual=${verified.snapshot.schema_version}`
    );
  }
  if (verified.snapshot.rows.length !== manifest.row_count) {
    throw new Error(
      `Snapshot row_count mismatch: manifest=${manifest.row_count}, actual=${verified.snapshot.rows.length}`
    );
  }
  if (!Array.isArray(manifest.raw_provenance_files) || manifest.raw_provenance_files.length === 0) {
    throw new Error("Manifest missing raw_provenance_files entries.");
  }
  for (const entry of manifest.raw_provenance_files) {
    if (!entry || typeof entry.file !== "string" || typeof entry.sha256 !== "string") {
      throw new Error(`Malformed raw_provenance_files entry: ${JSON.stringify(entry)}`);
    }
    const full = path.join(snapshotsDir, entry.file);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing committed raw provenance file: ${entry.file}`);
    }
    const content = fs.readFileSync(full, "utf8");
    const actualBytes = Buffer.byteLength(content, "utf8");
    if (actualBytes !== entry.byte_length) {
      throw new Error(
        `Raw provenance byte length mismatch for ${entry.file}: expected ${entry.byte_length}, got ${actualBytes}`
      );
    }
    const actualHash = crypto.createHash("sha256").update(content, "utf8").digest("hex");
    if (actualHash !== entry.sha256) {
      throw new Error(
        `Raw provenance SHA-256 mismatch for ${entry.file}: expected ${entry.sha256}, got ${actualHash}`
      );
    }
  }

  const golden = computeRollReceipt({
    verifiedSnapshot: verified,
    cusip: "912797TC1",
    issueDate: "2026-06-25",
    faceCents: 1_000_000n
  });
  if (!golden.ok) {
    throw new Error(`Offline golden check failed: ${golden.refusal.code}`);
  }
  if (golden.receipt.receipt_id !== manifest.golden_verification.receipt_id) {
    throw new Error(
      `Golden receipt_id drift: manifest=${manifest.golden_verification.receipt_id}, actual=${golden.receipt.receipt_id}`
    );
  }

  if (manifest.golden_52week_verification) {
    const golden52 = computeRollReceipt({
      verifiedSnapshot: verified,
      cusip: "912797TC1",
      issueDate: "2025-12-26",
      faceCents: 1_000_000n
    });
    if (!golden52.ok) {
      throw new Error(`Offline 52-week golden check failed: ${golden52.refusal.code}`);
    }
    if (golden52.receipt.receipt_id !== manifest.golden_52week_verification.receipt_id) {
      throw new Error(
        `Golden 52-week receipt_id drift: manifest=${manifest.golden_52week_verification.receipt_id}, actual=${golden52.receipt.receipt_id}`
      );
    }
  }

  console.log(
    `[snapshot --offline] OK: ${manifest.snapshot_file} (${verified.snapshot.schema_version}, ${verified.snapshot.rows.length} rows, sha256=${manifest.sha256}, raw_files=${manifest.raw_provenance_files.length} verified, golden receipt_id=${golden.receipt.receipt_id})`
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.offline) {
    runOfflineVerify(opts.snapshotsDir);
  } else {
    await runLiveSnapshot(opts);
  }
}
