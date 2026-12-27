#!/usr/bin/env node
/**
 * Fixture verification runner (`npm run verify:fixtures`).
 * Executes every fixture in fixtures/golden/ and fixtures/negative/ offline
 * against src/money.mjs, src/cusip.mjs, src/pair.mjs, and src/receipt.mjs.
 */

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { sha256Hex } from "../src/sha256.mjs";
import { computeRolloverAmounts, formatCents } from "../src/money.mjs";
import { computeRollReceipt, REFUSAL_CODES } from "../src/pair.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const SNAPSHOTS_DIR = process.env.ROLL_RECEIPT_SNAPSHOTS_DIR
  ? path.resolve(process.env.ROLL_RECEIPT_SNAPSHOTS_DIR)
  : path.join(REPO_ROOT, "data", "snapshots");
const COMMITTED_SNAPSHOTS_DIR = path.join(REPO_ROOT, "data", "snapshots");

const manifest = JSON.parse(
  fs.readFileSync(path.join(SNAPSHOTS_DIR, "manifest.json"), "utf8")
);
const committedSnapshotText = fs.readFileSync(
  path.join(SNAPSHOTS_DIR, manifest.snapshot_file),
  "utf8"
);

function loadJsonDir(relDir) {
  const dir = path.join(REPO_ROOT, relDir);
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => ({
      file: path.join(relDir, f),
      data: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))
    }));
}

function buildSnapshotArgs(fixture) {
  if (fixture.snapshot_mode === "committed") {
    return {
      rawSnapshotText: committedSnapshotText,
      expectedSha256: manifest.sha256,
      snapshotFile: manifest.snapshot_file
    };
  }
  if (fixture.snapshot_mode === "committed_tampered") {
    const tampered =
      committedSnapshotText[0] === "{"
        ? ` ${committedSnapshotText.slice(1)}`
        : `X${committedSnapshotText.slice(1)}`;
    return {
      rawSnapshotText: tampered,
      expectedSha256: manifest.sha256,
      snapshotFile: manifest.snapshot_file
    };
  }
  if (fixture.snapshot_mode === "pinned_file") {
    const pinnedPath = path.join(COMMITTED_SNAPSHOTS_DIR, fixture.pinned_snapshot_file);
    const text = fs.readFileSync(pinnedPath, "utf8");
    return {
      rawSnapshotText: text,
      expectedSha256: fixture.pinned_snapshot_sha256,
      snapshotFile: fixture.pinned_snapshot_file
    };
  }
  if (fixture.snapshot_mode === "inline") {
    const text = JSON.stringify(fixture.inline_snapshot);
    return {
      rawSnapshotText: text,
      expectedSha256: sha256Hex(text),
      snapshotFile: `${fixture.fixture_id}.inline.json`
    };
  }
  throw new Error(`Unsupported snapshot_mode "${fixture.snapshot_mode}" in ${fixture.fixture_id}`);
}

let passed = 0;

// 1. Verify golden fixtures
for (const { file, data } of loadJsonDir("fixtures/golden")) {
  if (data.kind === "math_tie_cases") {
    for (const c of data.cases) {
      const amounts = computeRolloverAmounts({
        faceCents: c.face_cents,
        oldPricePer100: c.old_price_per100,
        newPricePer100: c.new_price_per100
      });
      assert.equal(amounts.costOldCents.toString(), c.expected.cost_old_cents, `${c.name}: cost_old_cents`);
      assert.equal(formatCents(amounts.costOldCents), c.expected.cost_old_dollars, `${c.name}: cost_old_dollars`);
      assert.equal(amounts.costNewCents.toString(), c.expected.cost_new_cents, `${c.name}: cost_new_cents`);
      assert.equal(amounts.interestEarnedCents.toString(), c.expected.interest_earned_cents, `${c.name}: interest`);
      assert.equal(amounts.cashRemainingCents.toString(), c.expected.cash_remaining_cents, `${c.name}: cash`);
      assert.equal(amounts.replacementDeltaCents.toString(), c.expected.replacement_delta_cents, `${c.name}: delta`);
      assert.equal(
        amounts.cashRemainingCents,
        amounts.interestEarnedCents + amounts.replacementDeltaCents,
        `${c.name}: identity`
      );
      passed += 1;
    }
    console.log(`[PASS] ${file} (${data.cases.length} tie cases)`);
    continue;
  }

  const snapArgs = buildSnapshotArgs(data);
  const res = computeRollReceipt({
    ...snapArgs,
    cusip: data.input.cusip,
    issueDate: data.input.issue_date,
    faceCents: data.input.face_cents,
    faceDollars: data.input.face_dollars,
    customOldPricePer100: data.input.custom_old_price_per100
  });
  assert.equal(res.ok, true, `${file}: expected ok=true, got ${JSON.stringify(res.refusal)}`);
  assert.equal(res.refusal, null, `${file}: expected refusal=null`);
  assert.match(res.receipt.receipt_id, /^[0-9a-f]{64}$/, `${file}: receipt_id must be 64-hex SHA-256`);

  if (data.expected.pricing_basis !== undefined) {
    assert.equal(res.receipt.pricing_basis, data.expected.pricing_basis, `${file}: pricing_basis`);
  }

  // Verify determinism across repeated evaluations
  const repeat = computeRollReceipt({
    ...snapArgs,
    cusip: data.input.cusip,
    issueDate: data.input.issue_date,
    faceCents: data.input.face_cents,
    faceDollars: data.input.face_dollars,
    customOldPricePer100: data.input.custom_old_price_per100
  });
  assert.equal(repeat.ok, true);
  assert.equal(res.receipt.receipt_id, repeat.receipt.receipt_id, `${file}: receipt_id determinism`);

  // Assert exact pinned receipt_id whenever running against the pinned snapshot hash
  if (
    !data.expected.pinned_snapshot_sha256 ||
    manifest.sha256 === data.expected.pinned_snapshot_sha256
  ) {
    if (data.expected.receipt_id) {
      assert.equal(res.receipt.receipt_id, data.expected.receipt_id, `${file}: pinned receipt_id`);
    }
  } else if (data.expected.pinned_snapshot_file) {
    // Also verify the historical pinned snapshot file if still present on disk
    const pinnedPath = path.join(REPO_ROOT, "data", "snapshots", data.expected.pinned_snapshot_file);
    if (fs.existsSync(pinnedPath)) {
      const pinnedRaw = fs.readFileSync(pinnedPath, "utf8");
      const pinnedRes = computeRollReceipt({
        rawSnapshotText: pinnedRaw,
        expectedSha256: data.expected.pinned_snapshot_sha256,
        snapshotFile: data.expected.pinned_snapshot_file,
        cusip: data.input.cusip,
        issueDate: data.input.issue_date,
        faceCents: data.input.face_cents,
        faceDollars: data.input.face_dollars,
        customOldPricePer100: data.input.custom_old_price_per100
      });
      assert.equal(pinnedRes.ok, true, `${file}: historical pinned snapshot failed`);
      assert.equal(
        pinnedRes.receipt.receipt_id,
        data.expected.receipt_id,
        `${file}: historical pinned receipt_id`
      );
    }
  }

  for (const [k, v] of Object.entries(data.expected.old_leg)) {
    assert.equal(res.receipt.old_leg[k], v, `${file}: old_leg.${k}`);
  }
  for (const [k, v] of Object.entries(data.expected.new_leg)) {
    assert.equal(res.receipt.new_leg[k], v, `${file}: new_leg.${k}`);
  }
  for (const [k, v] of Object.entries(data.expected.amounts)) {
    assert.equal(res.receipt.amounts[k], v, `${file}: amounts.${k}`);
  }
  // Independent BigInt identity assertion
  assert.equal(
    BigInt(res.receipt.amounts.cash_remaining_cents),
    BigInt(res.receipt.amounts.interest_earned_cents) +
      BigInt(res.receipt.amounts.replacement_delta_cents),
    `${file}: cent identity`
  );
  passed += 1;
  console.log(`[PASS] ${file} (receipt_id=${res.receipt.receipt_id.slice(0, 16)}...)`);
}

// 2. Verify negative fixtures + confirm full coverage of all refusal codes
const coveredRefusals = new Set();
for (const { file, data } of loadJsonDir("fixtures/negative")) {
  const snapArgs = buildSnapshotArgs(data);
  const res = computeRollReceipt({
    ...snapArgs,
    cusip: data.input.cusip,
    issueDate: data.input.issue_date,
    faceCents: data.input.face_cents,
    faceDollars: data.input.face_dollars,
    customOldPricePer100: data.input.custom_old_price_per100
  });
  assert.equal(res.ok, false, `${file}: expected refusal ${data.expected.refusal_code}, got receipt`);
  assert.equal(res.receipt, null, `${file}: refused call must never return a partial receipt`);
  assert.equal(res.refusal.code, data.expected.refusal_code, `${file}: refusal code`);
  // Ensure refusal payload contains zero dollar amounts (no "$<digit>")
  assert.equal(
    /\$\d[\d,]*\.\d{2}/.test(JSON.stringify(res.refusal)),
    false,
    `${file}: refusal payload must not contain formatted dollar figures`
  );
  if (data.expected.min_candidates !== undefined) {
    assert.ok(
      Array.isArray(res.refusal.candidates) &&
        res.refusal.candidates.length >= data.expected.min_candidates,
      `${file}: expected at least ${data.expected.min_candidates} reopening candidates`
    );
  }
  if (data.expected.max_candidates !== undefined) {
    assert.ok(
      Array.isArray(res.refusal.candidates) &&
        res.refusal.candidates.length <= data.expected.max_candidates,
      `${file}: expected at most ${data.expected.max_candidates} purchase-auction candidates`
    );
  }
  for (const [k, v] of Object.entries(data.expected.refusal_fields ?? {})) {
    assert.deepEqual(res.refusal[k], v, `${file}: refusal.${k}`);
  }
  for (const needle of data.expected.message_includes ?? []) {
    assert.ok(
      res.refusal.message.includes(needle),
      `${file}: refusal message must include "${needle}", got: ${res.refusal.message}`
    );
  }
  coveredRefusals.add(res.refusal.code);
  passed += 1;
  console.log(`[PASS] ${file} (${res.refusal.code})`);
}

for (const code of REFUSAL_CODES) {
  assert.ok(coveredRefusals.has(code), `Missing negative fixture coverage for refusal code ${code}`);
}

console.log(
  `[verify:fixtures] ALL ${passed} fixture checks passed (${REFUSAL_CODES.length}/${REFUSAL_CODES.length} refusal codes covered).`
);
