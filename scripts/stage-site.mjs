#!/usr/bin/env node
/**
 * Deterministic, zero-dependency static staging for the bills calculator (`npm run build:site`).
 *
 * `web/bills/app.mjs` runs from the repo root by importing `../../src/*.mjs` and fetching
 * `../../data/snapshots/`. That layout cannot be dropped into another site's `public/bills/`
 * directory, so this script stages a self-contained bundle with fixed non-rotating snapshot paths:
 *
 *   dist/bills/
 *     index.html, app.mjs, *.css, fonts/        (from web/bills/)
 *     src/*.mjs                                 (engine modules reachable from app.mjs)
 *     data/snapshots/manifest.json              (staged manifest pointing to auctions-current.json)
 *     data/snapshots/auctions-current.json      (byte-identical verified snapshot, SHA-256 checked)
 *     site-manifest.json                        (sorted file list with SHA-256 hashes)
 *
 * Fail-closed guarantees:
 *   - The committed snapshot must pass SHA-256 + schema verification before it is staged.
 *   - Every repo-relative `../../src/*.mjs` import and `SNAPSHOT_BASE_URL` in app.mjs are rewritten;
 *     no `../` escape may survive anywhere in the bundle.
 *   - Every relative module import and HTML/CSS asset reference must resolve to a file inside the bundle.
 *   - Output is byte-deterministic (no timestamps): the same inputs give the same bundle.
 *
 * Usage:
 *   node scripts/stage-site.mjs                # stages dist/bills/
 *   node scripts/stage-site.mjs --out <dir>    # stages into <dir>
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { computeRollReceipt, verifySnapshotText } from "../src/pair.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

export const DEFAULT_OUT_DIR = path.join(REPO_ROOT, "dist", "bills");
export const SITE_MANIFEST_NAME = "site-manifest.json";
export const STAGED_SNAPSHOT_FILE = "auctions-current.json";

const SRC_IMPORT_RE = /from\s+"(\.\.\/\.\.\/src\/([A-Za-z0-9_.-]+\.mjs))";/g;
const SNAPSHOT_BASE_FROM = 'const SNAPSHOT_BASE_URL = "../../data/snapshots/";';
const SNAPSHOT_BASE_TO = 'const SNAPSHOT_BASE_URL = "./data/snapshots/";';

const TEXT_EXTENSIONS = new Set([".mjs", ".js", ".html", ".css", ".json"]);
const IMPORT_SPECIFIER_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;
const HTML_REF_RE = /\b(?:src|href)\s*=\s*["']([^"']+)["']/g;
const CSS_URL_RE = /url\(\s*["']?([^"')]+)["']?\s*\)/g;

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

function listFilesRecursive(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, base));
    } else if (entry.isFile()) {
      out.push(toPosix(path.relative(base, full)));
    }
  }
  return out;
}

/**
 * Apply repo-relative -> bundle-local path rewrites to app.mjs source text.
 * Every `../../src/<name>.mjs` import is rewritten to `./src/<name>.mjs` (at least one required,
 * no duplicate specifiers), `SNAPSHOT_BASE_URL` must match exactly once, and no `../` may survive.
 */
export function rewriteAppSource(source) {
  const seenImports = new Set();
  let importCount = 0;
  let out = source.replace(SRC_IMPORT_RE, (full, _spec, fileName) => {
    if (seenImports.has(fileName)) {
      throw new Error(
        `build:site expected exactly 1 occurrence of ../../src/${fileName} in web/bills/app.mjs, found duplicate.`
      );
    }
    seenImports.add(fileName);
    importCount += 1;
    return `from "./src/${fileName}";`;
  });

  if (importCount < 1) {
    throw new Error(
      'build:site expected exactly 1 occurrence of "../../src/*.mjs" import in web/bills/app.mjs, found 0.'
    );
  }

  const baseCount = out.split(SNAPSHOT_BASE_FROM).length - 1;
  if (baseCount !== 1) {
    throw new Error(
      `build:site expected exactly 1 occurrence of ${JSON.stringify(SNAPSHOT_BASE_FROM)} in web/bills/app.mjs, found ${baseCount}.`
    );
  }
  out = out.replace(SNAPSHOT_BASE_FROM, SNAPSHOT_BASE_TO);

  if (out.includes("../")) {
    throw new Error('build:site rewrite left a "../" path escape in staged app.mjs.');
  }
  return out;
}

/**
 * Collect all engine modules reachable from one or more entry modules in src/ (relative `./x.mjs` imports only).
 */
function collectEngineModules(srcDir, entries) {
  const entryList = Array.isArray(entries) ? entries : [entries];
  const seen = new Set();
  const queue = [...entryList];
  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    const full = path.join(srcDir, name);
    if (!fs.existsSync(full)) {
      throw new Error(`build:site cannot find engine module src/${name}.`);
    }
    seen.add(name);
    const text = fs.readFileSync(full, "utf8");
    for (const m of text.matchAll(IMPORT_SPECIFIER_RE)) {
      const spec = m[1];
      if (!/^\.\/[A-Za-z0-9_.-]+\.mjs$/.test(spec)) {
        throw new Error(
          `build:site only supports same-directory "./name.mjs" engine imports; src/${name} imports "${spec}".`
        );
      }
      queue.push(spec.slice(2));
    }
  }
  return Array.from(seen).sort();
}

function extractLocalSrcEntries(stagedAppSource) {
  const entries = [];
  for (const m of stagedAppSource.matchAll(IMPORT_SPECIFIER_RE)) {
    const spec = m[1];
    const match = /^\.\/src\/([A-Za-z0-9_.-]+\.mjs)$/.exec(spec);
    if (match) {
      entries.push(match[1]);
    }
  }
  return Array.from(new Set(entries)).sort();
}

function isExternalRef(ref) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref) || ref.startsWith("//") || ref.startsWith("#");
}

/**
 * Verify an in-memory bundle (Map of posix relative path -> Buffer) is self-contained.
 * Throws on any `../` escape, absolute path, or reference to a file outside the bundle.
 */
export function assertSelfContained(files) {
  const problems = [];

  function checkRef(fromFile, ref, kind) {
    if (isExternalRef(ref)) {
      if (kind === "import") {
        problems.push(`${fromFile}: external module import "${ref}"`);
      }
      return;
    }
    const clean = ref.split("#")[0].split("?")[0];
    if (clean === "") return;
    if (clean.startsWith("/")) {
      problems.push(`${fromFile}: absolute ${kind} path "${ref}"`);
      return;
    }
    if (kind === "import" && !clean.startsWith("./")) {
      problems.push(`${fromFile}: bare module import "${ref}"`);
      return;
    }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), clean));
    if (resolved.startsWith("..")) {
      problems.push(`${fromFile}: ${kind} "${ref}" escapes the bundle`);
    } else if (!files.has(resolved)) {
      problems.push(`${fromFile}: ${kind} "${ref}" does not resolve to a staged file (${resolved})`);
    }
  }

  for (const [rel, buf] of files) {
    const ext = path.posix.extname(rel).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext)) continue;
    const text = buf.toString("utf8");
    if (text.includes("../") || text.includes("..\\")) {
      problems.push(`${rel}: contains a "../" path escape`);
    }
    if (ext === ".mjs" || ext === ".js") {
      for (const m of text.matchAll(IMPORT_SPECIFIER_RE)) checkRef(rel, m[1], "import");
    } else if (ext === ".html") {
      for (const m of text.matchAll(HTML_REF_RE)) checkRef(rel, m[1], "asset reference");
      for (const m of text.matchAll(CSS_URL_RE)) checkRef(rel, m[1], "asset reference");
    } else if (ext === ".css") {
      for (const m of text.matchAll(CSS_URL_RE)) checkRef(rel, m[1], "asset reference");
    }
  }

  if (problems.length > 0) {
    throw new Error(`build:site bundle is not self-contained:\n  - ${problems.join("\n  - ")}`);
  }
}

/**
 * Build the complete bundle in memory from the repo (no disk writes).
 */
export function buildSiteBundle({ repoRoot = REPO_ROOT } = {}) {
  const webDir = path.join(repoRoot, "web", "bills");
  const srcDir = path.join(repoRoot, "src");
  const snapshotsDir = path.join(repoRoot, "data", "snapshots");

  // 1. Verify the committed snapshot fail-closed before staging a single byte of it
  const manifestBuf = fs.readFileSync(path.join(snapshotsDir, "manifest.json"));
  const manifest = JSON.parse(manifestBuf.toString("utf8"));
  if (
    typeof manifest.snapshot_file !== "string" ||
    !/^auctions-(?:\d{4}-\d{2}-\d{2}|current)\.json$/.test(manifest.snapshot_file)
  ) {
    throw new Error(`build:site refuses unexpected manifest snapshot_file "${String(manifest.snapshot_file)}".`);
  }
  const snapshotBuf = fs.readFileSync(path.join(snapshotsDir, manifest.snapshot_file));
  const verified = verifySnapshotText(snapshotBuf.toString("utf8"), manifest.sha256, manifest.snapshot_file);
  if (!verified.ok) {
    throw new Error(
      `build:site refuses to stage an unverified snapshot: ${verified.refusal.code} - ${verified.refusal.message}`
    );
  }
  if (sha256Buffer(snapshotBuf) !== manifest.sha256) {
    throw new Error("build:site snapshot bytes do not match the manifest SHA-256.");
  }

  const files = new Map();

  // 2. Static UI assets (app.mjs is rewritten, everything else is copied byte-for-byte)
  let stagedAppSource = "";
  for (const rel of listFilesRecursive(webDir)) {
    const buf = fs.readFileSync(path.join(webDir, rel));
    if (rel === "app.mjs") {
      stagedAppSource = rewriteAppSource(buf.toString("utf8"));
      files.set(rel, Buffer.from(stagedAppSource, "utf8"));
    } else {
      files.set(rel, buf);
    }
  }
  if (!files.has("app.mjs") || !files.has("index.html")) {
    throw new Error("build:site expected web/bills/app.mjs and web/bills/index.html.");
  }

  // 3. Engine modules reachable from all ./src/*.mjs imports in staged app.mjs
  const entryModules = extractLocalSrcEntries(stagedAppSource);
  if (entryModules.length === 0) {
    throw new Error("build:site found zero ./src/*.mjs imports in staged app.mjs.");
  }
  for (const name of collectEngineModules(srcDir, entryModules)) {
    files.set(`src/${name}`, fs.readFileSync(path.join(srcDir, name)));
  }

  // 4. Fixed non-rotating live snapshot path: auctions-current.json + matching manifest.json
  const stagedVerified = verifySnapshotText(snapshotBuf.toString("utf8"), manifest.sha256, STAGED_SNAPSHOT_FILE);
  if (!stagedVerified.ok) {
    throw new Error(
      `build:site failed staged snapshot verification: ${stagedVerified.refusal.code} - ${stagedVerified.refusal.message}`
    );
  }
  const { raw_provenance_files: _omitRaw, ...manifestWithoutRaw } = manifest;
  const stagedManifest = {
    ...manifestWithoutRaw,
    snapshot_file: STAGED_SNAPSHOT_FILE
  };
  for (const key of ["golden_verification", "golden_52week_verification"]) {
    const entry = manifest[key];
    if (
      entry &&
      typeof entry.old_cusip === "string" &&
      typeof entry.old_issue_date === "string"
    ) {
      const faceCents = entry.amounts?.face_cents
        ? BigInt(entry.amounts.face_cents)
        : 1_000_000n;
      const goldenCheck = computeRollReceipt({
        verifiedSnapshot: stagedVerified,
        cusip: entry.old_cusip,
        issueDate: entry.old_issue_date,
        faceCents
      });
      if (!goldenCheck.ok) {
        throw new Error(
          `build:site ${key} failed for ${STAGED_SNAPSHOT_FILE}: ${goldenCheck.refusal.code}`
        );
      }
      stagedManifest[key] = {
        ...entry,
        receipt_id: goldenCheck.receipt.receipt_id
      };
    }
  }
  const stagedManifestBuf = Buffer.from(`${JSON.stringify(stagedManifest, null, 2)}\n`, "utf8");
  files.set("data/snapshots/manifest.json", stagedManifestBuf);
  files.set(`data/snapshots/${STAGED_SNAPSHOT_FILE}`, snapshotBuf);

  assertSelfContained(files);

  // 5. Deterministic bundle manifest (sorted paths, no timestamps)
  const sortedPaths = Array.from(files.keys()).sort();
  const siteManifest = {
    schema_version: "roll-receipt-site-bundle/v1",
    snapshot_date: manifest.snapshot_date,
    snapshot_file: STAGED_SNAPSHOT_FILE,
    source_snapshot_file: manifest.snapshot_file,
    snapshot_sha256: manifest.sha256,
    file_count: sortedPaths.length,
    files: sortedPaths.map((p) => ({
      path: p,
      sha256: sha256Buffer(files.get(p)),
      byte_length: files.get(p).length
    }))
  };
  files.set(SITE_MANIFEST_NAME, Buffer.from(`${JSON.stringify(siteManifest, null, 2)}\n`, "utf8"));

  return { files, siteManifest };
}

/**
 * Stage the bundle to outDir. An existing outDir is replaced only when it is empty or was
 * produced by a previous build (it holds site-manifest.json), so a mistyped --out can never
 * delete an unrelated directory.
 */
export function stageSite({ outDir = DEFAULT_OUT_DIR, repoRoot = REPO_ROOT } = {}) {
  const resolvedOut = path.resolve(outDir);
  const { files, siteManifest } = buildSiteBundle({ repoRoot });

  if (fs.existsSync(resolvedOut)) {
    if (!fs.statSync(resolvedOut).isDirectory()) {
      throw new Error(`build:site output path is not a directory: ${resolvedOut}`);
    }
    const existing = fs.readdirSync(resolvedOut);
    if (existing.length > 0 && !existing.includes(SITE_MANIFEST_NAME)) {
      throw new Error(
        `build:site refuses to replace non-empty directory ${resolvedOut}: it has no ${SITE_MANIFEST_NAME} from a previous build.`
      );
    }
    fs.rmSync(resolvedOut, { recursive: true, force: true });
  }

  for (const rel of Array.from(files.keys()).sort()) {
    const dest = path.join(resolvedOut, ...rel.split("/"));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, files.get(rel));
  }

  // Re-read from disk and prove what was written matches what was verified
  const onDisk = new Map();
  for (const rel of listFilesRecursive(resolvedOut)) {
    onDisk.set(rel, fs.readFileSync(path.join(resolvedOut, ...rel.split("/"))));
  }
  if (onDisk.size !== files.size) {
    throw new Error(`build:site staged ${onDisk.size} files on disk, expected ${files.size}.`);
  }
  for (const [rel, buf] of files) {
    const got = onDisk.get(rel);
    if (!got || !got.equals(buf)) {
      throw new Error(`build:site staged file differs from verified content: ${rel}`);
    }
  }
  assertSelfContained(onDisk);

  return { outDir: resolvedOut, siteManifest };
}

function parseArgs(argv) {
  let outDir = DEFAULT_OUT_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--out=")) {
      outDir = path.resolve(arg.slice("--out=".length));
    } else if (arg === "--out") {
      if (i + 1 >= argv.length) {
        throw new Error("--out requires a directory path.");
      }
      outDir = path.resolve(argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { outDir };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const { outDir } = parseArgs(process.argv.slice(2));
  const { outDir: staged, siteManifest } = stageSite({ outDir });
  console.log(
    `[build:site] Staged ${siteManifest.file_count + 1} files to ${staged} ` +
    `(snapshot ${siteManifest.snapshot_file}, sha256=${siteManifest.snapshot_sha256}; zero "../" escapes, all imports and assets local).`
  );
}
