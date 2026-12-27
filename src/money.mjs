/**
 * Exact BigInt fixed-decimal arithmetic for US Treasury bill rollovers.
 * Zero binary floating-point operations anywhere on money paths.
 *
 * Contract:
 *   price_micro: BigInt scaled by 10^6 from a string with exactly 6 decimal places.
 *   face_cents:  BigInt positive multiple of 10,000n ($100.00).
 *   cost_cents:  round_half_up(face_cents * price_micro / 100_000_000n).
 *   interest_earned = face_cents - cost_old_cents
 *   cash_remaining  = face_cents - cost_new_cents
 *   replacement_delta = cost_old_cents - cost_new_cents
 *   Identity: cash_remaining === interest_earned + replacement_delta
 */

export const PRICE_SCALE = 1_000_000n;
export const COST_DENOMINATOR = 100_000_000n;
export const FACE_INCREMENT_CENTS = 10_000n;
export const RATE_SCALE = 1_000n;
export const MAX_CUSTOM_PRICE_MICRO = 100_000_000n;

const STRICT_PRICE_RE = /^(?:0|[1-9]\d*)\.(\d{6})$/;
const CUSTOM_PRICE_RE = /^(?:0|[1-9]\d*)\.(\d{1,6})$/;
const STRICT_RATE_RE = /^(?:0|[1-9]\d*)\.(\d{3})$/;
const STRICT_DOLLAR_INPUT_RE = /^\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))?$/;
const STRICT_INT_STRING_RE = /^\d+$/;

export class MoneyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MoneyError";
    this.code = code;
  }
}

/**
 * Parse a price-per-$100 string with exactly 6 decimal places into BigInt micro-units.
 * Example: "98.058667" -> 98058667n.
 * Rejects numbers, 5 or 7 decimal places, trailing extra zeros, exponent notation,
 * whitespace, signs, or non-positive values.
 */
export function parsePriceMicro(priceStr) {
  if (typeof priceStr !== "string") {
    throw new MoneyError(
      "INVALID_PRICE_FORMAT",
      "Price per $100 must be a decimal string with exactly 6 decimal places."
    );
  }
  const match = STRICT_PRICE_RE.exec(priceStr);
  if (!match) {
    throw new MoneyError(
      "INVALID_PRICE_FORMAT",
      `Invalid price_per100 string "${priceStr}": must contain digits and exactly 6 decimal places with no sign or exponent.`
    );
  }
  const [intPart, fracPart] = priceStr.split(".");
  const micro = BigInt(intPart + fracPart);
  if (micro <= 0n) {
    throw new MoneyError(
      "INVALID_PRICE_FORMAT",
      `Price per $100 must be strictly positive, received "${priceStr}".`
    );
  }
  return micro;
}

/**
 * Validate a face value already expressed in BigInt cents (or base-10 integer string cents).
 * Must be strictly positive and an exact multiple of 10,000 cents ($100.00).
 */
export function validateFaceCents(faceCentsInput) {
  let faceCents;
  if (typeof faceCentsInput === "bigint") {
    faceCents = faceCentsInput;
  } else if (typeof faceCentsInput === "string" && STRICT_INT_STRING_RE.test(faceCentsInput)) {
    faceCents = BigInt(faceCentsInput);
  } else {
    throw new MoneyError(
      "FACE_NOT_MULTIPLE_OF_100",
      "Face value in cents must be a positive BigInt or unsigned integer string multiple of 10000 cents (100 dollars)."
    );
  }

  if (faceCents <= 0n || faceCents % FACE_INCREMENT_CENTS !== 0n) {
    throw new MoneyError(
      "FACE_NOT_MULTIPLE_OF_100",
      "Treasury bill face value must be a positive multiple of 100 dollars."
    );
  }
  return faceCents;
}

/**
 * Parse a user-supplied dollar amount string (e.g. "10000", "$10,000", "10000.00")
 * strictly into BigInt cents and validate it is a positive multiple of $100.
 */
export function parseFaceDollarsToCents(dollarInput) {
  if (typeof dollarInput !== "string") {
    throw new MoneyError(
      "FACE_NOT_MULTIPLE_OF_100",
      "Face value must be provided as a string representing a positive multiple of 100 dollars."
    );
  }
  const trimmed = dollarInput.trim();
  const match = STRICT_DOLLAR_INPUT_RE.exec(trimmed);
  if (!match) {
    throw new MoneyError(
      "FACE_NOT_MULTIPLE_OF_100",
      "Invalid face value: enter a positive whole dollar multiple of 100 with no sign or exponent."
    );
  }
  const cleaned = trimmed.replaceAll("$", "").replaceAll(",", "");
  const parts = cleaned.split(".");
  const whole = parts[0];
  const frac = parts[1] ?? "00";
  const cents = BigInt(whole) * 100n + BigInt(frac);
  return validateFaceCents(cents);
}

/**
 * Exact non-negative round-half-up integer division for BigInt.
 * Ties (2 * remainder === denominator) round upward away from zero.
 */
export function roundHalfUpDiv(numerator, denominator) {
  if (typeof numerator !== "bigint" || typeof denominator !== "bigint") {
    throw new MoneyError("INVALID_OPERAND", "roundHalfUpDiv requires BigInt operands.");
  }
  if (numerator < 0n || denominator <= 0n) {
    throw new MoneyError(
      "INVALID_OPERAND",
      "roundHalfUpDiv requires non-negative numerator and positive denominator."
    );
  }
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return remainder * 2n >= denominator ? quotient + 1n : quotient;
}

/**
 * Compute purchase cost in cents from face value (cents) and price per $100 (micro-units).
 * Formula: round_half_up(face_cents * price_micro / 100_000_000n)
 */
export function computeCostCents(faceCents, priceMicro) {
  const validFace = validateFaceCents(faceCents);
  if (typeof priceMicro !== "bigint" || priceMicro <= 0n) {
    throw new MoneyError("INVALID_PRICE_FORMAT", "priceMicro must be a positive BigInt.");
  }
  return roundHalfUpDiv(validFace * priceMicro, COST_DENOMINATOR);
}

/**
 * Compute all five rollover receipt quantities in exact BigInt cents and assert
 * the fundamental accounting identity on every call.
 */
export function computeRolloverAmounts({ faceCents, oldPricePer100, newPricePer100 }) {
  const validFaceCents = validateFaceCents(faceCents);
  const oldPriceMicro = parsePriceMicro(oldPricePer100);
  const newPriceMicro = parsePriceMicro(newPricePer100);

  const costOldCents = computeCostCents(validFaceCents, oldPriceMicro);
  const costNewCents = computeCostCents(validFaceCents, newPriceMicro);
  const interestEarnedCents = validFaceCents - costOldCents;
  const cashRemainingCents = validFaceCents - costNewCents;
  const replacementDeltaCents = costOldCents - costNewCents;

  if (cashRemainingCents !== interestEarnedCents + replacementDeltaCents) {
    throw new MoneyError(
      "IDENTITY_INVARIANT_VIOLATION",
      "Accounting identity failed: cash_remaining !== interest_earned + replacement_delta."
    );
  }

  return {
    faceCents: validFaceCents,
    oldPriceMicro,
    newPriceMicro,
    costOldCents,
    costNewCents,
    interestEarnedCents,
    cashRemainingCents,
    replacementDeltaCents
  };
}

function addThousandsSeparators(digits) {
  let result = "";
  let count = 0;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    if (count > 0 && count % 3 === 0) {
      result = "," + result;
    }
    result = digits[i] + result;
    count += 1;
  }
  return result;
}

/**
 * Format exact BigInt cents as a USD string (e.g. 980587n -> "$9,805.87", -3337n -> "-$33.37").
 */
export function formatCents(cents) {
  if (typeof cents !== "bigint") {
    throw new MoneyError("INVALID_OPERAND", "formatCents requires a BigInt.");
  }
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const whole = (abs / 100n).toString();
  const frac = (abs % 100n).toString().padStart(2, "0");
  const formatted = `$${addThousandsSeparators(whole)}.${frac}`;
  return negative ? `-${formatted}` : formatted;
}

/**
 * Format exact BigInt signed delta cents with explicit sign ("+$33.37", "-$12.50", "$0.00").
 */
export function formatSignedCents(cents) {
  if (typeof cents !== "bigint") {
    throw new MoneyError("INVALID_OPERAND", "formatSignedCents requires a BigInt.");
  }
  if (cents > 0n) {
    return `+${formatCents(cents)}`;
  }
  return formatCents(cents);
}

/**
 * Format exact BigInt cents as a plain signed decimal string without "$" or thousands
 * separators or leading "+" (e.g. 19413n -> "194.13", -3337n -> "-33.37", 0n -> "0.00").
 * Safe for numeric CSV columns.
 */
export function formatCentsDecimal(cents) {
  if (typeof cents !== "bigint") {
    throw new MoneyError("INVALID_OPERAND", "formatCentsDecimal requires a BigInt.");
  }
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const whole = (abs / 100n).toString();
  const frac = (abs % 100n).toString().padStart(2, "0");
  return negative ? `-${whole}.${frac}` : `${whole}.${frac}`;
}

/**
 * Validate and normalize an optional user-supplied secondary-market purchase price per $100.
 * Accepts exact 1..6 decimal positive strings strictly less than 100.000000 (trimmed),
 * returning a canonical 6-decimal string (e.g. "98.25" -> "98.250000").
 * Throws MoneyError("CUSTOM_PRICE_INVALID", ...) on any malformed or out-of-range value.
 */
export function normalizeCustomPricePer100(priceInput) {
  if (typeof priceInput !== "string") {
    throw new MoneyError(
      "CUSTOM_PRICE_INVALID",
      "Custom purchase price per 100 par must be a decimal string with 1 to 6 decimal places strictly between 0 and 100."
    );
  }
  const trimmed = priceInput.trim();
  const match = CUSTOM_PRICE_RE.exec(trimmed);
  if (!match) {
    throw new MoneyError(
      "CUSTOM_PRICE_INVALID",
      "Invalid custom purchase price per 100 par: enter a positive decimal with 1 to 6 decimal places strictly below 100.000000 (no sign, symbol, or exponent)."
    );
  }
  const [intPart, fracPart] = trimmed.split(".");
  const normalized = `${intPart}.${fracPart.padEnd(6, "0")}`;
  const micro = BigInt(intPart + fracPart.padEnd(6, "0"));
  if (micro <= 0n || micro >= MAX_CUSTOM_PRICE_MICRO) {
    throw new MoneyError(
      "CUSTOM_PRICE_INVALID",
      "Custom purchase price per 100 par is out of range: must be strictly greater than 0.000000 and strictly less than 100.000000."
    );
  }
  return normalized;
}

/**
 * Parse a 3-decimal percentage string into exact BigInt milli-percent (tenths of a basis point).
 * Example: "3.970" -> 3970n (397.0 bps), "0.000" -> 0n.
 * Rejects numbers, non-3-decimal strings, signs, whitespace, leading zeros, or exponents.
 */
export function parseRateMilli(rateStr) {
  if (typeof rateStr !== "string") {
    throw new MoneyError(
      "INVALID_RATE_FORMAT",
      "Rate string must be a decimal string with exactly 3 decimal places."
    );
  }
  const match = STRICT_RATE_RE.exec(rateStr);
  if (!match) {
    throw new MoneyError(
      "INVALID_RATE_FORMAT",
      `Invalid rate string "${rateStr}": must contain digits and exactly 3 decimal places with no sign or exponent.`
    );
  }
  const [intPart, fracPart] = rateStr.split(".");
  return BigInt(intPart + fracPart);
}

/**
 * Format a non-negative BigInt milli-percent as an exact 3-decimal percentage string.
 * Example: 3970n -> "3.970", 0n -> "0.000", 5n -> "0.005".
 */
export function formatRateMilli(milli) {
  if (typeof milli !== "bigint" || milli < 0n) {
    throw new MoneyError(
      "INVALID_OPERAND",
      "formatRateMilli requires a non-negative BigInt."
    );
  }
  const whole = (milli / RATE_SCALE).toString();
  const frac = (milli % RATE_SCALE).toString().padStart(3, "0");
  return `${whole}.${frac}`;
}

/**
 * Compute exact signed basis-point delta in tenths of a bp (newMilli - oldMilli).
 * Example: ("3.970", "4.669") -> 699n (+69.9 bps).
 */
export function computeRateDeltaTenthsBp(oldRateStr, newRateStr) {
  return parseRateMilli(newRateStr) - parseRateMilli(oldRateStr);
}

/**
 * Format signed BigInt tenths of a basis point as a plain signed decimal string without "+"
 * (e.g. 699n -> "69.9", -215n -> "-21.5", 0n -> "0.0"). Safe for numeric CSV columns.
 */
export function formatBpsFromTenths(tenthsBp) {
  if (typeof tenthsBp !== "bigint") {
    throw new MoneyError("INVALID_OPERAND", "formatBpsFromTenths requires a BigInt.");
  }
  const negative = tenthsBp < 0n;
  const abs = negative ? -tenthsBp : tenthsBp;
  const whole = (abs / 10n).toString();
  const tenth = (abs % 10n).toString();
  return negative ? `-${whole}.${tenth}` : `${whole}.${tenth}`;
}

/**
 * Format signed BigInt tenths of a basis point for display with explicit sign and unit
 * (e.g. 699n -> "+69.9 bps", -215n -> "-21.5 bps", 0n -> "0.0 bps").
 */
export function formatSignedBpsDisplay(tenthsBp) {
  if (typeof tenthsBp !== "bigint") {
    throw new MoneyError("INVALID_OPERAND", "formatSignedBpsDisplay requires a BigInt.");
  }
  const plain = formatBpsFromTenths(tenthsBp);
  if (tenthsBp > 0n) {
    return `+${plain} bps`;
  }
  return `${plain} bps`;
}
