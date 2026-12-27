# Math Contract (`lambspring-roll-receipt`)

This document declares the exact integer arithmetic, rounding, pairing, chaining, and refusal contract enforced by `src/money.mjs`, `src/cusip.mjs`, `src/pair.mjs`, `src/receipt.mjs`, `src/browse.mjs`, and `src/chain.mjs`.

## 1. Zero Floating-Point Arithmetic on Money and Rate Paths

All monetary and yield calculations use JavaScript `BigInt` fixed-decimal integer arithmetic exclusively. Binary floating-point parsing and formatting (`parseFloat`, `Number(`, `.toFixed`) are forbidden across `src/` code and verified absent by unit tests.

## 2. Exact Input Units

- **`price_micro` (`BigInt`):** parsed strictly from a decimal string with **exact** 6 fractional digits (`/^(?:0|[1-9]\d*)\.\d{6}$/`), representing price per `$100` par scaled by `10^6`.
  - Example: `"98.058667"` parses to `98058667n`.
  - Rejected inputs: 5 or 7 decimal places (e.g., `"98.0586670"`, `"98.0586671"`), exponent notation (`"9.8058667e1"`), leading signs (`"+98.058667"`, `"-98.058667"`), whitespace, non-strings, or non-positive values (`"0.000000"`).
  - Note on upstream API ingestion: Fiscal Data `auctions_query` strips trailing decimal zeros on a small fraction of rows (for example `"99.545"` where TreasuryDirect reports `"99.545000"`). Snapshot ingestion (`scripts/snapshot.mjs`) normalizes raw Fiscal Data strings with `1..6` fractional digits to exact 6 fractional digits and cross-checks them against TreasuryDirect before committing the snapshot. The runtime money core (`src/money.mjs`) never pads or coerces inputs and always requires exact 6 decimal places.
- **`face_cents` (`BigInt`):** strictly positive multiple of `10,000n` cents (`$100.00`), matching US Treasury bill minimum and multiple-to-issue rules (`100` dollar increments).
  - Any zero, negative, non-integer, or non-multiple of `10,000n` cents refuses with `FACE_NOT_MULTIPLE_OF_100`.
- **`rate_milli` (`BigInt`):** parsed strictly from a 3-decimal percentage string (`/^(?:0|[1-9]\d*)\.\d{3}$/`), representing official Treasury `investment_rate` (APY/BEY) or `discount_rate` in milli-percent (tenths of a basis point).
  - Example: `"3.970"` parses to `3970n` (`397.0 bps`); `"0.000"` parses to `0n`.
  - Signed basis-point delta in tenths of a bp is `new_milli - old_milli`, formatted deterministically in pure `BigInt`: plain decimal string for machine/CSV use (`"69.9"`, `"-21.5"`, `"0.0"`) and signed display string (`"+69.9 bps"`, `"-21.5 bps"`, `"0.0 bps"`).
  - Note on upstream API ingestion: Fiscal Data publishes `high_investment_rate` and `high_discnt_rate` with 6 fractional digits (e.g. `"3.970000"`), while TreasuryDirect publishes 3 fractional digits (`"3.970"`). Snapshot ingestion (`scripts/snapshot.mjs`) accepts 0..6 fractional digits from Fiscal Data, fails closed if digits 4..6 are non-zero (never truncates or rounds), normalizes to exact 3 decimal places, and cross-checks exact equality across both sources before committing `treasury-bills-snapshot/v2`.
- **Optional `customOldPricePer100` (secondary-market override):** accepts a decimal string with 1 to 6 fractional digits strictly between `0.000000` and `100.000000`, normalized to exact 6 decimal places. Malformed or out-of-range values refuse with `CUSTOM_PRICE_INVALID`. Custom-price receipts carry `pricing_basis: "custom_old_price"`, `old_leg.is_custom_price: true`, `old_leg.official_price_per100`, and `old_leg.effective_price_per100` in canonical JSON and `receipt_id` so they can never masquerade as official auction receipts.

## 3. Declared Rounding Contract: Round-Half-Up to Nearest Cent

For purchase cost in exact cents:

```text
cost_cents = round_half_up( (face_cents * price_micro) / 100_000_000n )
```

Where `round_half_up(N / D)` for non-negative `BigInt` numerator `N` and positive `BigInt` denominator `D` is:

```text
q = N / D
r = N % D
result = (2n * r >= D) ? (q + 1n) : q
```

### Why Round-Half-Up Is Explicitly Declared

At `$10,000` face (`1,000,000n` cents), the verified golden maturing bill `912797TC1` (`98.058667`) has an unrounded cost of `980,586.67` cents. Rounding to `980,587` cents (`$9,805.87`) rules out truncation (which would give `$9,805.86` and `$194.14` interest), but cannot distinguish round-half-up from round-half-even because `.67` is not a half-cent tie.

This contract explicitly declares **round-half-up** (ties at exactly `.5` cent round upward away from zero) and pins four tie-boundary cases in `fixtures/golden/rounding_half_up_tie.json`:

| Case | Face | `price_per100` | Exact unrounded cents | Round-half-up result | Round-half-even result |
|---|---:|---:|---:|---:|---:|
| Spec boundary | `$100` (`10,000n`) | `99.123500` | `9,912.35` | `9,912` (`$99.12`) | `9,912` (`$99.12`) |
| Half-cent tie (odd) | `$1,000` (`100,000n`) | `99.123500` | `99,123.5` | `99,124` (`$991.24`) | `99,124` (`$991.24`) |
| Distinguishing tie at `$100` | `$100` (`10,000n`) | `99.125000` | `9,912.5` | **`9,913` (`$99.13`)** | `9,912` (`$99.12`) |
| Distinguishing tie at `$1,000` | `$1,000` (`100,000n`) | `99.122500` | `99,122.5` | **`99,123` (`$991.23`)** | `99,122` (`$991.22`) |

## 4. Rollover Identities

Given validated `face_cents`, `cost_old_cents`, and `cost_new_cents`:

```text
interest_earned_cents   = face_cents - cost_old_cents
cash_remaining_cents    = face_cents - cost_new_cents
replacement_delta_cents = cost_old_cents - cost_new_cents
```

Every receipt asserts the exact cent identity before returning:

```text
cash_remaining_cents === interest_earned_cents + replacement_delta_cents
```

### Verified Golden Example (`912797TC1` -> `912797XN2`, `$10,000` Face)

- Old leg: `912797TC1`, 26-Week, auction `2026-06-22`, issue `2026-06-25`, maturity `2026-12-24`, price `98.058667` (`R_20260622_1.pdf`)
- New leg: `912797XN2`, 26-Week, auction `2026-12-21`, issue `2026-12-24`, maturity `2027-06-24`, price `97.725000` (`R_20261221_2.pdf`)

| Quantity | Exact Cents (`BigInt`) | Formatted USD |
|---|---:|---:|
| `face` | `1000000` | `$10,000.00` |
| `cost_old` | `980587` | `$9,805.87` |
| `cost_new` | `977250` | `$9,772.50` |
| `interest_earned` | `19413` | `$194.13` |
| `cash_remaining` | `22750` | `$227.50` |
| `replacement_delta` | `3337` | `$33.37` |

Check: `19413n + 3337n === 22750n`.

## 5. Pairing and Fail-Closed Refusal Contract

- Snapshots are verified against the manifest SHA-256 hash before any lookup (`SNAPSHOT_HASH_MISMATCH`).
- Maturing legs are keyed strictly by `(cusip, issue_date)`.
- When `issue_date` is omitted, the purchase auction is auto-selected only if the snapshot holds exactly one row for the CUSIP and that row is the original issue (`reopening === false`). If the snapshot holds several auctions of the CUSIP, or any matching row is a reopening (including a single `reopening === true` row, whose earlier auctions predate snapshot coverage), the engine refuses with `AMBIGUOUS_PURCHASE_AUCTION`, lists the snapshot issue date(s), and requires the exact purchase `issue_date`. An `issue_date` the snapshot does not hold refuses with `CUSIP_NOT_IN_SNAPSHOT`; it never falls back to another auction.
- Every snapshot row must satisfy `term_weeks === parseTermWeeks(security_term)`; a mismatch fails snapshot validation (`SNAPSHOT_HASH_MISMATCH`) before any pairing.
- Supported weekly terms are `4, 6, 8, 13, 17, 26, 52` weeks. Cash Management Bills (CMBs) and unsupported or day-only terms are refused.
- Replacement legs match strictly on actual snapshot dates (`new.issue_date === old.maturity_date`, same weekly term, non-CMB). Holiday-shifted settlements (such as Thanksgiving 2026 Friday settlement `2026-11-27` and Christmas-shifted 363-day 52-week bills) pair naturally without weekday arithmetic.
- With no exact-date replacement, a same-term non-CMB bill issued within `[-3, +4]` calendar days of `old.maturity_date` refuses with `ISSUE_DATE_GAP` (a holiday-style settlement shift the engine will not bridge). Anything further away, including the next ordinary weekly issue at `+7` days, refuses with `NO_REPLACEMENT`.
- On any of the 12 refusal codes (`CUSIP_CHECK_DIGIT`, `CUSIP_NOT_IN_SNAPSHOT`, `AMBIGUOUS_PURCHASE_AUCTION`, `NO_REPLACEMENT`, `MULTIPLE_REPLACEMENTS`, `ISSUE_DATE_GAP`, `CMB_EXCLUDED`, `TERM_UNSUPPORTED`, `PRICE_PENDING`, `FACE_NOT_MULTIPLE_OF_100`, `SNAPSHOT_HASH_MISMATCH`, `CUSTOM_PRICE_INVALID`), the engine returns `receipt: null` and the UI renders no dollar figures.

## 6. Auto-Roll Chain, 1099-INT Box 3, Telescoping Identity, and CSV Export

- **IRS Form 1099-INT Box 3 timing:** US Treasury bill discount interest is recognized in the calendar year the bill matures, not when purchased. `computeRollChain` walks exact verified hops (`next.issue_date === curr.maturity_date`, same `term_weeks`, non-CMB, priced) and stops at `TAX_YEAR_BOUNDARY` before rolling any bill maturing after `taxYear` (or earlier on `PRICE_PENDING`, `NO_REPLACEMENT`, `ISSUE_DATE_GAP`, or `MULTIPLE_REPLACEMENTS`).
- **Exact telescoping identity:** Across any contiguous chain of `n` verified rolls, `computeRollChain` asserts fail-closed:

```text
total_cash_returned_cents - total_interest_earned_cents === first_cost_cents - last_replacement_cost_cents
```

- **Weighted and simple average investment rate:** Computed in exact `BigInt` with `roundHalfUpDiv` (day-weighted by exact calendar holding days `dayIndex(maturity) - dayIndex(issue)`, and unweighted mean across maturing legs), formatted to exact 3 decimal places.
- **CSV export (`chainToCsv`):** Emits RFC-4180 CSV with CRLF line endings. Numeric columns emit plain signed decimals without currency symbols or leading `+` (preserving negative numbers such as `-33.37` and `-21.5` as real numbers in spreadsheets and failing closed on non-numeric values). Text columns neutralize leading spreadsheet formula triggers (`=`, `+`, `-`, `@`, tab, CR, or leading whitespace before `=`, `+`, `-`, `@`) with a leading single quote before RFC-4180 quoting.
