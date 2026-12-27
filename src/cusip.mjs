/**
 * Strict 9-character uppercase alphanumeric CUSIP + mod-10 check digit validator.
 */

const CUSIP_FORMAT_RE = /^[0-9A-Z]{8}[0-9]$/;

function charValue(ch) {
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) {
    return code - 48;
  }
  if (code >= 65 && code <= 90) {
    return code - 55;
  }
  return -1;
}

/**
 * Compute the mod-10 CUSIP check digit (0-9) for an 8-character uppercase alphanumeric base.
 */
export function computeCusipCheckDigit(base8) {
  if (typeof base8 !== "string" || !/^[0-9A-Z]{8}$/.test(base8)) {
    throw new RangeError("CUSIP base must be exactly 8 uppercase ASCII alphanumeric characters.");
  }
  let sum = 0;
  for (let i = 0; i < 8; i += 1) {
    let v = charValue(base8[i]);
    if (i % 2 === 1) {
      v *= 2;
    }
    const tens = (v - (v % 10)) / 10;
    const ones = v % 10;
    sum += tens + ones;
  }
  return String((10 - (sum % 10)) % 10);
}

/**
 * Validate a 9-character CUSIP strictly:
 *  - Must be a string of exact length 9
 *  - Uppercase ASCII alphanumeric only (lowercase rejected)
 *  - 9th character must equal the computed mod-10 check digit
 */
export function validateCusip(cusip) {
  if (typeof cusip !== "string") {
    return {
      ok: false,
      code: "CUSIP_CHECK_DIGIT",
      reason: "CUSIP must be a 9-character uppercase string."
    };
  }
  if (!CUSIP_FORMAT_RE.test(cusip)) {
    return {
      ok: false,
      code: "CUSIP_CHECK_DIGIT",
      reason: "CUSIP must be exactly 9 uppercase alphanumeric characters ending in a digit."
    };
  }
  const expected = computeCusipCheckDigit(cusip.slice(0, 8));
  const actual = cusip[8];
  if (expected !== actual) {
    return {
      ok: false,
      code: "CUSIP_CHECK_DIGIT",
      reason: `CUSIP check digit mismatch for ${cusip}: expected ${expected}, received ${actual}.`,
      expectedCheckDigit: expected,
      actualCheckDigit: actual
    };
  }
  return {
    ok: true,
    cusip
  };
}
