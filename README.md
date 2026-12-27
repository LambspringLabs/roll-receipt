# Lambspring Roll Receipt (`lambspring.ai/bills`)

Works out, to the cent, what happened when a US Treasury bill matured and rolled into a new one. Uses official US Treasury auction results, exact `BigInt` fixed-decimal arithmetic, SHA-256 verified static snapshots, and runs locally in your browser.

> **Not tax or financial advice.** Roll Receipt reconciles official US Treasury auction prices and dates for informational and recordkeeping purposes only. Verify tax reporting (including IRS Form 1099-INT Box 3) against your brokerage or TreasuryDirect statements and a qualified tax professional.

## What It Solves

When a US Treasury bill matures and rolls into a new bill of the same weekly term (`4, 6, 8, 13, 17, 26, 52` weeks), the interest earned on the maturing bill rarely equals the cash remaining in your account after reinvestment. Roll Receipt pairs the exact maturing purchase auction `(cusip, issue_date)` with the single non-CMB replacement bill settling on `old.maturity_date`, explains the difference down to the exact cent, reports official Treasury investment and discount rates with exact basis-point deltas, walks full-year auto-roll chains for IRS Form 1099-INT Box 3 reconciliation, and attaches the official US Treasury PDF links.

## Architecture and Guarantees

- **Zero runtime npm dependencies:** `dependencies` in `package.json` is empty (`devDependencies` uses `playwright` for Chromium browser verification only).
- **Zero floating-point math on money paths:** `src/money.mjs` uses pure `BigInt` fixed-decimal arithmetic with an explicit round-half-up contract documented in `docs/MATH_CONTRACT.md`.
- **Fail-closed integrity:** Every receipt verifies the raw snapshot bytes against `data/snapshots/manifest.json` SHA-256 before lookup. Any refusal returns `receipt: null` and renders no dollar figures.
- **Zero external runtime requests:** `web/bills/` loads only same-origin static files (including a local copy of `Source Sans 3`) and the committed snapshot JSON.

## Live Treasury Data Provenance (`2026-12-27`, `treasury-bills-snapshot/v2`)

The committed v2 snapshot `data/snapshots/auctions-2026-12-27.json` covers Bill issue dates from `2024-12-01` through the announced `2026-12-31` issues: **693 rows** (`690` priced with validated `investment_rate` and `discount_rate` + `3` announced and pending). The `2024-12-01` start covers every `4, 6, 8, 13, 17, 26, 52`-week bill maturing anywhere in calendar year 2026 (including the earliest 2026-maturing 52-Week bill `912797PD3`, issued `2025-01-23`, maturing `2026-01-22`, plus the `2024-12-26` 52-Week issue `912797NU7`). Fiscal Data returned `628` rows on `1` page (`total-count` `628`, reconciled), TreasuryDirect returned `693`, `625` overlapping priced rows agreed exactly on prices AND yields (`investment_rate` and `discount_rate`) with `0` conflicts, and all `690` results PDF URLs answered HTTP 200 with `application/pdf`. The earlier v1 snapshot `auctions-2026-12-26.json` (window from `2025-11-01`, `385` rows) is kept because pinned backward-compatibility fixtures verify against it.

Nearly every bill CUSIP is sold at more than one auction (reopenings), so the calculator requires the exact purchase issue date for any CUSIP with a reopening row and refuses with `AMBIGUOUS_PURCHASE_AUCTION` otherwise, even when the snapshot holds only one row for it.

Running `scripts/snapshot.mjs` live on `2026-12-26` (window from `2025-11-01` at that time) revealed an important upstream data lag in Fiscal Data:

1. **Fiscal Data `auctions_query`** (`https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/od/auctions_query`) returned 320 Bill rows from `2025-11-01` onward, but its latest priced Bill was issued `2026-10-20` (latest announced `2026-10-22`). It contained three auctions of `912797TC1` (including the verified `2026-06-25` 26-Week leg at `98.058667`, `R_20260622_1.pdf`), but did not yet contain `912797XN2` (`2026-12-24`) or Thanksgiving 2026 settlements (`2026-11-27`). In addition, Fiscal Data stripped trailing zeros on 5 of 320 price strings (for example `"99.545"` instead of `"99.545000"`).
2. **TreasuryDirect `TA_WS`** (`https://www.treasurydirect.gov/TA_WS/securities/search?format=json`), the official Bureau of the Fiscal Service upstream web service, was live through `2026-12-26` (`385` Bill rows through `2026-12-31` announced issues: `382` priced bills with exact 6-decimal `highPrice` plus `3` announced pending bills), and contained both the 4th reopening of `912797TC1` and the replacement bill `912797XN2` (`2026-12-24`, `97.725000`, `R_20261221_2.pdf`).
3. **Cross-source verification:** `scripts/snapshot.mjs` fetches both official Treasury APIs, requires every Fiscal Data row to exist in TreasuryDirect with exact agreement on `auction_date`, `maturity_date`, `security_term`, `is_cmb`, `reopening`, `price_per100`, and `pdf_results_filename` (**317 overlapping priced rows verified, 0 conflicts**), link-checks all **382** official results PDF URLs (`https://fiscaldata.treasury.gov/static-data/published-reports/auctions-query/results/<filename>`, all HTTP 200), commits raw API provenance files with SHA-256 hashes verified in `--offline` mode, and writes `data/snapshots/auctions-2026-12-26.json` + `data/snapshots/manifest.json`.

## Commands

```bash
npm test                        # Unit + property (10,000 random cases) + static source audit
npm run verify:fixtures         # Golden, tie-rounding, and all 11 refusal-code negative fixtures
npm run snapshot -- --offline   # Offline SHA-256, schema, and golden verification (zero network)
npm run test:browser            # Headless Chromium Playwright E2E, privacy, refusal, tamper, print tests
npm run build:site              # Stage the self-contained dist/bills/ bundle (zero ../ escapes)
```

To refresh the snapshot live from US Treasury APIs (defaults to the current `America/New_York` date, derives the fetch end date dynamically as `snapshot_date + 45 days`, and refuses to overwrite an existing snapshot with differing content unless `--allow-overwrite` is explicitly passed):

```bash
npm run snapshot
npm run snapshot -- --date 2027-01-05
npm run snapshot -- --date 2026-12-26 --allow-overwrite
```

A refresh fails closed, writing nothing, if Fiscal Data pagination metadata is missing or its page and row totals do not reconcile, if the two sources conflict, if a previously observed auction disappears or changes, or if any results PDF URL does not answer HTTP 200 with `application/pdf`.

`.github/workflows/refresh-snapshot.yml` runs the refresh on a schedule (Tuesday and Thursday evenings US Eastern, after bill settlements) and on manual dispatch, then runs `npm test` and `npm run verify:fixtures` and commits only if `data/snapshots/` changed.

## Directory Layout

- `src/money.mjs` Exact BigInt fixed-decimal arithmetic core (prices, cents, 3-decimal rates, tenth-bp deltas, custom price bounds)
- `src/cusip.mjs` Strict 9-char uppercase alphanumeric + mod-10 CUSIP validator
- `src/pair.mjs` Snapshot SHA-256 verifier (v1 + v2), deterministic `(cusip, issue_date)` matcher (4/6/8/13/17/26/52-week), optional custom old price override, all 12 refusal codes
- `src/receipt.mjs` Canonical JSON serializer, SHA-256 `receipt_id`, official yields/bps summary, official PDF URL builder
- `src/browse.mjs` Deterministic rollover pair browser, settlement date lister, and maturity-year chain start auction lister
- `src/chain.mjs` Full-year auto-roll chain and IRS Form 1099-INT Box 3 reconciler with fail-closed telescoping identity check and RFC-4180 formula-safe CSV exporter
- `src/sha256.mjs` Zero-dependency synchronous SHA-256 shared by Node and browser
- `scripts/snapshot.mjs` Live dual-source Treasury fetcher and `--offline` fail-closed verifier
- `scripts/verify-fixtures.mjs` Fixture runner for `fixtures/golden/` and `fixtures/negative/`
- `scripts/stage-site.mjs` Deterministic static staging of the self-contained `dist/bills/` bundle
- `data/snapshots/` Committed current snapshot (`auctions-2026-12-27.json`), pinned `auctions-2026-12-26.json`, `manifest.json`, and raw golden API responses
- `web/bills/` Static calculator UI (`index.html`, `app.mjs`, `tokens.css`, `print.css`, local font)
- `docs/MATH_CONTRACT.md` BigInt rounding and identity specification
- `docs/EMBED_SPEC.md` Iframe and query-parameter contract for newsletter embeds
- `tests/unit/` Node test suite (`node:test`)
- `tests/browser/` Headless Chromium Playwright verification suite

## License

Code is licensed under the [MIT License](LICENSE). The bundled `Source Sans 3` variable font (`web/bills/fonts/SourceSans3VF-Upright.woff2`) is Copyright 2023 Adobe and licensed under the SIL Open Font License 1.1 (`web/bills/fonts/OFL.txt`).
