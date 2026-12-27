# Embed Specification (`lambspring.ai/bills`)

Status: Specification only (no billing, checkout, or subscription code in V1).
Target offer: Branded rollover calculator embed for fixed-income newsletters and financial educators (`$49/month` pricing hypothesis).

## 1. Embed URL and Query Parameters

Hosted path on `lambspring.ai`:

```text
https://lambspring.ai/bills/?embed=1&cusip=912797TC1&issue=2026-06-25&face=10000
```

| Parameter | Required | Format | Behavior |
|---|---|---|---|
| `embed` | Yes (for iframe) | `1` | Hides outer Lambspring site header and footer while retaining snapshot SHA-256 provenance, official Treasury PDF links, and the "Not tax advice" notice. |
| `cusip` | No | 9 uppercase chars | Pre-populates the maturing bill CUSIP. Invalid check digits trigger `CUSIP_CHECK_DIGIT` fail-closed. Defaults to the latest featured verified rollover when omitted. |
| `issue` | Conditional | `YYYY-MM-DD` | Required whenever `cusip` has Treasury reopenings (for example `912797TC1`), which is nearly every bill CUSIP. Without it the embed refuses with `AMBIGUOUS_PURCHASE_AUCTION` and shows the purchase-auction picker, even when the snapshot holds a single reopening row. Always publish deep links with `issue`. |
| `face` | No | Positive integer multiple of `100` | Pre-populates face value in USD (default `10000`). Non-multiples of `100` refuse with `FACE_NOT_MULTIPLE_OF_100`. |

## 2. Recommended Iframe Markup

```html
<iframe
  src="https://lambspring.ai/bills/?embed=1&cusip=912797TC1&issue=2026-06-25&face=10000"
  title="US Treasury Bill Rollover Receipt by Lambspring Labs"
  loading="lazy"
  sandbox="allow-scripts allow-same-origin allow-popups allow-modals"
  referrerpolicy="no-referrer"
  style="width:100%;min-height:760px;border:1px solid #403a4b;border-radius:16px;background:#101014;"
></iframe>
```

## 3. Security, Privacy, and Zero-Runtime-API Guarantees

- **Same-origin static assets only:** The embedded document loads only its own CSS, local `Source Sans 3` WOFF2 font, ES modules, and the SHA-256 verified snapshot JSON from `lambspring.ai`. It makes zero third-party network calls and injects zero analytics or advertising scripts.
- **No user data collection:** All inputs and calculations remain in browser memory.
- **Fail-closed integrity:** If the snapshot JSON fails SHA-256 verification against `manifest.json`, the iframe blocks the calculator and displays `SNAPSHOT_HASH_MISMATCH` with zero dollar figures.
- **Shareable, not frozen, links:** The "Copy Shareable Link" URL carries only `cusip`, `issue`, and `face`. It is re-evaluated against whichever verified snapshot is deployed when the link is opened, so the amounts for a priced pair stay the same while the snapshot SHA-256 and `receipt_id` change after a snapshot refresh. The link does not pin a snapshot hash.
- **Immutable attribution and disclaimer:** Even in `embed=1` mode, official US Treasury PDF links, snapshot date, SHA-256 hash, and "Not tax advice" remain visible and cannot be suppressed via query parameters.

## 4. Framing Headers on `lambspring.ai`

Production `lambspring.ai` response headers enforce `Content-Security-Policy: frame-ancestors 'none'`, so browsers refuse to render any `lambspring.ai` page inside a third-party iframe. The iframe markup in section 2 therefore does not work against production as deployed today.

Third-party embedding requires an explicit header override on the `/bills/` route only (for example `frame-ancestors` listing the approved partner origins), together with removing or relaxing any `X-Frame-Options: DENY` sent for that route. Keep `frame-ancestors 'none'` everywhere else. Until that override ships, `embed=1` is usable only as a first-party layout mode (same-site navigation or direct links).

## 5. Static Staging Into the Site (`npm run build:site`)

Inside this repository `web/bills/app.mjs` imports `../../src/pair.mjs` and fetches `../../data/snapshots/`, which only resolves from the repo root. `npm run build:site` (`scripts/stage-site.mjs`) stages a self-contained bundle in `dist/bills/` (gitignored) ready for static web hosting under `/bills/`:

```text
dist/bills/
  index.html  app.mjs  tokens.css  print.css  fonts/
  src/                      engine modules (pair, money, cusip, receipt, sha256)
  data/snapshots/           manifest.json + the current verified snapshot only
  site-manifest.json        sorted file list with SHA-256 hashes
```

- The staged `app.mjs` uses `./src/pair.mjs` and `./data/snapshots/`; the build fails if any staged text file still contains a `../` escape or if any module import or HTML/CSS asset reference does not resolve inside the bundle.
- The snapshot is SHA-256 and schema verified before staging and copied byte-for-byte, so the in-browser integrity check is unchanged.
- Output is deterministic (no timestamps). `npm run build:site -- --out <dir>` stages elsewhere; an existing non-empty directory is replaced only if it holds a `site-manifest.json` from a previous build.
- The bundle must be served from a directory URL ending in `/` (for example `/bills/`) so its relative paths resolve.

## 6. Planned Partner Customization (Future Paid Tier)

Planned partner embeds will add:

- Verified partner allowlist token mapped to an accent color pair (passing WCAG AA contrast against `#101014`).
- Optional `postMessage` height notification (`{ type: "lambspring-roll-receipt:height", height }`) for seamless responsive iframe sizing without scrollbars.
- Weekly pre-configured rollover deep links published after each Monday/Tuesday/Thursday Treasury bill auction settlement.
