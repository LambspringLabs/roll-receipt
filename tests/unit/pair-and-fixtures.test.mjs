import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sha256Hex } from "../../src/sha256.mjs";
import {
  REFUSAL_CODES,
  computeRollReceipt,
  verifySnapshotText
} from "../../src/pair.mjs";
import {
  buildAnnouncementPdfUrl,
  buildResultsPdfUrl,
  canonicalJson
} from "../../src/receipt.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const manifest = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "data", "snapshots", "manifest.json"), "utf8")
);
const committedSnapshotText = fs.readFileSync(
  path.join(REPO_ROOT, "data", "snapshots", manifest.snapshot_file),
  "utf8"
);

test("canonicalJson produces deterministic sorted output and deterministic receipt_id", () => {
  const a = canonicalJson({ z: 1, a: { d: "x", b: [3, 2, 1] } });
  const b = canonicalJson({ a: { b: [3, 2, 1], d: "x" }, z: 1 });
  assert.equal(a, b);
  assert.equal(a, '{"a":{"b":[3,2,1],"d":"x"},"z":1}');

  const r1 = computeRollReceipt({
    rawSnapshotText: committedSnapshotText,
    expectedSha256: manifest.sha256,
    snapshotFile: manifest.snapshot_file,
    cusip: "912797TC1",
    issueDate: "2026-06-25",
    faceCents: 1_000_000n
  });
  const r2 = computeRollReceipt({
    rawSnapshotText: committedSnapshotText,
    expectedSha256: manifest.sha256,
    snapshotFile: manifest.snapshot_file,
    cusip: "912797TC1",
    issueDate: "2026-06-25",
    faceDollars: "$10,000.00"
  });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.receipt.receipt_id, r2.receipt.receipt_id);
  assert.match(r1.receipt.receipt_id, /^[0-9a-f]{64}$/);
});

test("PDF URL builder accepts only API-formatted filenames and never guesses", () => {
  assert.equal(
    buildResultsPdfUrl("R_20260622_1.pdf"),
    "https://fiscaldata.treasury.gov/static-data/published-reports/auctions-query/results/R_20260622_1.pdf"
  );
  assert.equal(
    buildAnnouncementPdfUrl("A_20261217_3.pdf"),
    "https://fiscaldata.treasury.gov/static-data/published-reports/auctions-query/announcements/A_20261217_3.pdf"
  );
  assert.equal(buildResultsPdfUrl(null), null);
  assert.equal(buildResultsPdfUrl(""), null);
  assert.throws(() => buildResultsPdfUrl("../evil.pdf"));
  assert.throws(() => buildResultsPdfUrl("R_20260622.pdf"));
  assert.throws(() => buildAnnouncementPdfUrl("R_20260622_1.pdf"));
});

test("tampering with a single byte of the snapshot refuses with SNAPSHOT_HASH_MISMATCH", () => {
  const idx = committedSnapshotText.indexOf("98.058667");
  assert.ok(idx > 0);
  const tampered =
    committedSnapshotText.slice(0, idx) +
    "98.058668" +
    committedSnapshotText.slice(idx + "98.058667".length);

  const res = computeRollReceipt({
    rawSnapshotText: tampered,
    expectedSha256: manifest.sha256,
    snapshotFile: manifest.snapshot_file,
    cusip: "912797TC1",
    issueDate: "2026-06-25",
    faceCents: 1_000_000n
  });
  assert.equal(res.ok, false);
  assert.equal(res.receipt, null);
  assert.equal(res.refusal.code, "SNAPSHOT_HASH_MISMATCH");
});

test("schema validator fails closed on missing required row fields even when hash matches", () => {
  const broken = JSON.stringify({
    schema_version: "treasury-bills-snapshot/v1",
    snapshot_date: "2026-12-26",
    rows: [
      {
        cusip: "912797TC1",
        security_type: "Bill",
        security_term: "26-Week",
        term_weeks: 26,
        auction_date: "2026-06-22",
        issue_date: "2026-06-25"
        // missing maturity_date, is_cmb, reopening, price_per100, pdfs, source
      }
    ]
  });
  const check = verifySnapshotText(broken, sha256Hex(broken), "broken.json");
  assert.equal(check.ok, false);
  assert.equal(check.refusal.code, "SNAPSHOT_HASH_MISMATCH");
});

test("all negative fixtures cover all refusal codes with exact code and zero dollar amounts", () => {
  const negDir = path.join(REPO_ROOT, "fixtures", "negative");
  const files = fs.readdirSync(negDir).filter((f) => f.endsWith(".json")).sort();
  const seen = new Set();

  for (const file of files) {
    const fixture = JSON.parse(fs.readFileSync(path.join(negDir, file), "utf8"));
    let rawSnapshotText;
    let expectedSha256;
    if (fixture.snapshot_mode === "committed") {
      rawSnapshotText = committedSnapshotText;
      expectedSha256 = manifest.sha256;
    } else if (fixture.snapshot_mode === "pinned_file") {
      rawSnapshotText = fs.readFileSync(
        path.join(REPO_ROOT, "data", "snapshots", fixture.pinned_snapshot_file),
        "utf8"
      );
      expectedSha256 = fixture.pinned_snapshot_sha256;
    } else if (fixture.snapshot_mode === "committed_tampered") {
      rawSnapshotText = ` ${committedSnapshotText.slice(1)}`;
      expectedSha256 = manifest.sha256;
    } else if (fixture.snapshot_mode === "inline") {
      rawSnapshotText = JSON.stringify(fixture.inline_snapshot);
      expectedSha256 = sha256Hex(rawSnapshotText);
    }

    const res = computeRollReceipt({
      rawSnapshotText,
      expectedSha256,
      snapshotFile: manifest.snapshot_file,
      cusip: fixture.input.cusip,
      issueDate: fixture.input.issue_date,
      faceCents: fixture.input.face_cents,
      faceDollars: fixture.input.face_dollars,
      customOldPricePer100: fixture.input.custom_old_price_per100
    });

    assert.equal(res.ok, false, `${file}: expected refusal`);
    assert.equal(res.receipt, null, `${file}: receipt must be null on refusal`);
    assert.equal(res.refusal.code, fixture.expected.refusal_code, `${file}: code`);
    assert.equal(
      /\$\d/.test(JSON.stringify(res.refusal)),
      false,
      `${file}: refusal payload must contain zero dollar figures`
    );
    seen.add(res.refusal.code);
  }

  for (const code of REFUSAL_CODES) {
    assert.ok(seen.has(code), `Missing test coverage for refusal code ${code}`);
  }
});
