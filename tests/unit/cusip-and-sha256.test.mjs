import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { computeCusipCheckDigit, validateCusip } from "../../src/cusip.mjs";
import { sha256Hex } from "../../src/sha256.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

test("valid Treasury bill CUSIPs pass strict mod-10 check digit validation", () => {
  const valid = ["912797TC1", "912797XN2", "912797SU2", "912797XE2", "912797VA2", "912797VJ3"];
  for (const c of valid) {
    const res = validateCusip(c);
    assert.equal(res.ok, true, `Expected valid CUSIP ${c}: ${JSON.stringify(res)}`);
    assert.equal(computeCusipCheckDigit(c.slice(0, 8)), c[8]);
  }
});

test("hostile CUSIPs fail with CUSIP_CHECK_DIGIT", () => {
  const invalid = [
    "912797TC2",     // bad check digit
    "912797CT1",     // transposed letters
    "192797TC1",     // transposed leading digits
    "912797tc1",     // lowercase letters
    "912797xn2",     // lowercase letters
    "912797TC",      // 8 chars
    "912797TC10",    // 10 chars
    " 912797TC1",    // leading space
    "912797TC1 ",    // trailing space
    "912797*C1",     // non-alphanumeric
    "912797TCA",     // non-digit check char
    "",
    null,
    undefined,
    912797111
  ];

  for (const bad of invalid) {
    const res = validateCusip(bad);
    assert.equal(res.ok, false, `Expected failure for CUSIP ${JSON.stringify(bad)}`);
    assert.equal(res.code, "CUSIP_CHECK_DIGIT");
  }
});

test("pure-JS sha256Hex matches node:crypto across test vectors and full committed snapshot", () => {
  const vectors = [
    "",
    "abc",
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(63),
    "a".repeat(64),
    "a".repeat(65),
    "a".repeat(128),
    "lambspring-roll-receipt:912797TC1->912797XN2:$10,000.00",
    "UTF-8 test: \u00e9 \u20ac \u2603"
  ];

  for (const input of vectors) {
    const expected = crypto.createHash("sha256").update(input, "utf8").digest("hex");
    assert.equal(sha256Hex(input), expected, `SHA-256 mismatch on vector length ${input.length}`);
  }

  const manifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "data", "snapshots", "manifest.json"), "utf8")
  );
  const rawSnapshot = fs.readFileSync(
    path.join(REPO_ROOT, "data", "snapshots", manifest.snapshot_file),
    "utf8"
  );
  const nodeHash = crypto.createHash("sha256").update(rawSnapshot, "utf8").digest("hex");
  assert.equal(sha256Hex(rawSnapshot), nodeHash);
  assert.equal(sha256Hex(rawSnapshot), manifest.sha256);
});
