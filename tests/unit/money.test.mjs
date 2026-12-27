import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  computeCostCents,
  computeRolloverAmounts,
  formatCents,
  formatSignedCents,
  parseFaceDollarsToCents,
  parsePriceMicro,
  roundHalfUpDiv,
  validateFaceCents
} from "../../src/money.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

test("golden 912797TC1 -> 912797XN2 independent BigInt calculation at $10,000 face", () => {
  const amounts = computeRolloverAmounts({
    faceCents: 1_000_000n,
    oldPricePer100: "98.058667",
    newPricePer100: "97.725000"
  });

  assert.equal(amounts.oldPriceMicro, 98_058_667n);
  assert.equal(amounts.newPriceMicro, 97_725_000n);
  assert.equal(amounts.costOldCents, 980_587n);
  assert.equal(amounts.costNewCents, 977_250n);
  assert.equal(amounts.interestEarnedCents, 19_413n);
  assert.equal(amounts.cashRemainingCents, 22_750n);
  assert.equal(amounts.replacementDeltaCents, 3_337n);

  assert.equal(formatCents(amounts.costOldCents), "$9,805.87");
  assert.equal(formatCents(amounts.costNewCents), "$9,772.50");
  assert.equal(formatCents(amounts.interestEarnedCents), "$194.13");
  assert.equal(formatCents(amounts.cashRemainingCents), "$227.50");
  assert.equal(formatCents(amounts.replacementDeltaCents), "$33.37");
  assert.equal(formatSignedCents(amounts.replacementDeltaCents), "+$33.37");
  assert.equal(
    amounts.cashRemainingCents,
    amounts.interestEarnedCents + amounts.replacementDeltaCents
  );
});

test("round-half-up contract and distinguishing tie cases", () => {
  // Spec boundary: 99.123500 at $100 -> 9912.35 cents -> 9912 cents ($99.12)
  assert.equal(computeCostCents(10_000n, parsePriceMicro("99.123500")), 9_912n);
  // Half-cent tie at $1,000: 99.123500 -> 99123.5 cents -> 99124 cents ($991.24)
  assert.equal(computeCostCents(100_000n, parsePriceMicro("99.123500")), 99_124n);
  // Distinguishes half-up (9913) from half-even (9912) at $100 face
  assert.equal(computeCostCents(10_000n, parsePriceMicro("99.125000")), 9_913n);
  // Distinguishes half-up (99123) from half-even (99122) at $1,000 face
  assert.equal(computeCostCents(100_000n, parsePriceMicro("99.122500")), 99_123n);
  // Direct roundHalfUpDiv boundary check
  assert.equal(roundHalfUpDiv(1n, 2n), 1n);
  assert.equal(roundHalfUpDiv(49n, 100n), 0n);
  assert.equal(roundHalfUpDiv(50n, 100n), 1n);
  assert.equal(roundHalfUpDiv(250n, 100n), 3n);
});

test("negative replacement delta (new bill more expensive than old bill) preserves identity", () => {
  const amounts = computeRolloverAmounts({
    faceCents: 1_000_000n,
    oldPricePer100: "97.725000",
    newPricePer100: "98.058667"
  });
  assert.equal(amounts.replacementDeltaCents, -3_337n);
  assert.equal(formatCents(amounts.replacementDeltaCents), "-$33.37");
  assert.equal(formatSignedCents(amounts.replacementDeltaCents), "-$33.37");
  assert.equal(
    amounts.cashRemainingCents,
    amounts.interestEarnedCents + amounts.replacementDeltaCents
  );
});

test("hostile price and face inputs are strictly rejected", () => {
  const hostilePrices = [
    "98.0586670",      // 7 decimals (trailing zero)
    "98.0586671",      // 7 decimals
    "98.05867",        // 5 decimals
    "98",              // no decimals
    "9.8058667e1",     // exponent notation
    "9.8058667E+1",    // uppercase exponent
    "-98.058667",      // negative
    "+98.058667",      // leading plus
    " 98.058667",      // leading whitespace
    "98.058667 ",      // trailing whitespace
    "098.058667",      // leading zero before integer
    "0.000000",        // zero price
    "",                // empty
    "NaN",
    "Infinity",
    98.058667,         // binary float number
    null,
    undefined
  ];
  for (const bad of hostilePrices) {
    assert.throws(
      () => parsePriceMicro(bad),
      (err) => err && err.code === "INVALID_PRICE_FORMAT",
      `Expected INVALID_PRICE_FORMAT for ${JSON.stringify(bad)}`
    );
  }

  const hostileDollarFaces = [
    "-100",
    "-10000",
    "0",
    "50",
    "150",
    "100.50",
    "100.005",
    "1e4",
    "1E4",
    "+10000",
    "10,00",
    "",
    "abc",
    10000,
    -10000,
    null
  ];
  for (const bad of hostileDollarFaces) {
    assert.throws(
      () => parseFaceDollarsToCents(bad),
      (err) => err && err.code === "FACE_NOT_MULTIPLE_OF_100",
      `Expected FACE_NOT_MULTIPLE_OF_100 for ${JSON.stringify(bad)}`
    );
  }

  for (const badCents of [-10_000n, 0n, 15_000n, 100n, 150, "15000", "-10000"]) {
    assert.throws(
      () => validateFaceCents(badCents),
      (err) => err && err.code === "FACE_NOT_MULTIPLE_OF_100",
      `Expected FACE_NOT_MULTIPLE_OF_100 for ${String(badCents)}`
    );
  }

  // Valid dollar strings
  assert.equal(parseFaceDollarsToCents("10000"), 1_000_000n);
  assert.equal(parseFaceDollarsToCents("$10,000"), 1_000_000n);
  assert.equal(parseFaceDollarsToCents("10000.00"), 1_000_000n);
  assert.equal(parseFaceDollarsToCents("$1,000,000.00"), 100_000_000n);
});

test("property test: 10,000 random cases satisfy cent identity and round-half-up bounds", () => {
  // Deterministic SplitMix64 PRNG in pure BigInt
  let state = 0x20261226912797n;
  function nextU64() {
    state = (state + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
    return z ^ (z >> 31n);
  }

  function formatMicroPrice(micro) {
    const whole = (micro / 1_000_000n).toString();
    const frac = (micro % 1_000_000n).toString().padStart(6, "0");
    return `${whole}.${frac}`;
  }

  for (let i = 0; i < 10_000; i += 1) {
    // Random multiple of $100 between $100 and $100,000,000
    const lots = (nextU64() % 1_000_000n) + 1n;
    const faceCents = lots * 10_000n;

    // Random prices between 85.000000 and 99.999999
    const oldMicro = 85_000_000n + (nextU64() % 15_000_000n);
    const newMicro = 85_000_000n + (nextU64() % 15_000_000n);

    const oldStr = formatMicroPrice(oldMicro);
    const newStr = formatMicroPrice(newMicro);

    const res = computeRolloverAmounts({
      faceCents,
      oldPricePer100: oldStr,
      newPricePer100: newStr
    });

    assert.equal(res.oldPriceMicro, oldMicro);
    assert.equal(res.newPriceMicro, newMicro);
    assert.equal(
      res.cashRemainingCents,
      res.interestEarnedCents + res.replacementDeltaCents,
      `Identity failed on case ${i}`
    );

    // Check exact round-half-up error bound: |cost * D - face * micro| <= D / 2
    const D = 100_000_000n;
    const exactOld = faceCents * oldMicro;
    const diffOld = res.costOldCents * D - exactOld;
    assert.ok(diffOld > -(D / 2n) && diffOld <= D / 2n, `Old rounding bound violated on case ${i}`);

    const exactNew = faceCents * newMicro;
    const diffNew = res.costNewCents * D - exactNew;
    assert.ok(diffNew > -(D / 2n) && diffNew <= D / 2n, `New rounding bound violated on case ${i}`);
  }
});

test("static source audit: zero parseFloat, Number(, toFixed in src/, zero runtime deps, zero em dashes, no heading periods", () => {
  const srcDir = path.join(REPO_ROOT, "src");
  const forbiddenMoneyTokens = ["parseFloat", "Number(", "toFixed"];
  for (const file of fs.readdirSync(srcDir).filter((f) => f.endsWith(".mjs"))) {
    const content = fs.readFileSync(path.join(srcDir, file), "utf8");
    for (const token of forbiddenMoneyTokens) {
      assert.equal(
        content.includes(token),
        false,
        `Forbidden float token "${token}" found in src/${file}`
      );
    }
  }

  // Zero runtime npm dependencies
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.deepEqual(pkg.dependencies ?? {}, {}, "package.json runtime dependencies must be empty");

  // Zero em dashes (\u2014) across authored text files
  const dirsToScan = ["src", "scripts", "docs", "web/bills", "fixtures/golden", "fixtures/negative", "tests/unit", "tests/browser"];
  const filesToScan = [path.join(REPO_ROOT, "README.md")];
  for (const rel of dirsToScan) {
    const full = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(full)) continue;
    for (const entry of fs.readdirSync(full)) {
      if (/\.(mjs|js|html|css|md|json)$/.test(entry)) {
        filesToScan.push(path.join(full, entry));
      }
    }
  }
  for (const f of filesToScan) {
    const text = fs.readFileSync(f, "utf8");
    assert.equal(
      text.includes("\u2014"),
      false,
      `Forbidden em dash found in ${path.relative(REPO_ROOT, f)}`
    );
  }

  // No heading periods in web/bills/index.html
  const html = fs.readFileSync(path.join(REPO_ROOT, "web", "bills", "index.html"), "utf8");
  for (const match of html.matchAll(/<h[1-6][^>]*>([^<]+)<\/h[1-6]>/gi)) {
    const headingText = match[1].trim();
    assert.equal(
      headingText.endsWith("."),
      false,
      `Heading in web/bills/index.html must not end with a period: "${headingText}"`
    );
  }
});
