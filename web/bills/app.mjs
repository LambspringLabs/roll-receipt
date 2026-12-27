import { computeRollReceipt, verifySnapshotText } from "../../src/pair.mjs";
import {
  listChainStartAuctions,
  listRolloverDates,
  listRolloverPairs
} from "../../src/browse.mjs";
import { chainToCsv, computeRollChain } from "../../src/chain.mjs";

// Repo-relative locations. `npm run build:site` (scripts/stage-site.mjs) rewrites the
// engine module imports above and this base URL to local "./" paths for the static bundle.
const SNAPSHOT_BASE_URL = "../../data/snapshots/";
const MANIFEST_URL = `${SNAPSHOT_BASE_URL}manifest.json`;

const COPY_LINK_LABEL = "Copy Shareable Link";
const COPY_CHAIN_LINK_LABEL = "Copy Permanent Link";
const DEFAULT_CUSIP = "912797TC1";
const DEFAULT_ISSUE = "2026-06-25";
const DEFAULT_FACE = "10000";
const DEFAULT_CHAIN_TERM = "13";
const DEFAULT_CHAIN_YEAR = "2026";
const BROWSE_INITIAL_LIMIT = 12;
const BROWSE_PAGE_STEP = 25;
const DEFAULT_DISCLAIMER =
  "For verification and reconciliation only. Excludes brokerage fees and taxes. Not tax advice.";

const els = {
  statusPill: document.getElementById("snapshot-status-pill"),
  statusText: document.getElementById("snapshot-status-text"),
  integrityBlock: document.getElementById("integrity-block"),
  integrityCode: document.getElementById("integrity-code"),
  integrityMessage: document.getElementById("integrity-message"),
  integrityHashes: document.getElementById("integrity-hashes"),
  workspace: document.getElementById("calculator-workspace"),

  // Mode tabs & panels
  tabBrowse: document.getElementById("tab-browse"),
  tabChain: document.getElementById("tab-chain"),
  tabLookup: document.getElementById("tab-lookup"),
  browsePanel: document.getElementById("browse-panel"),
  chainPanelWrap: document.getElementById("chain-panel-wrap"),
  lookupPanel: document.getElementById("lookup-panel"),

  // Mode 1: Browse controls
  browseTermChips: document.getElementById("browse-term-chips"),
  browseDateSelect: document.getElementById("browse-date-select"),
  browseFaceInput: document.getElementById("browse-face-input"),
  browseFaceSlider: document.getElementById("browse-face-slider"),
  browseCount: document.getElementById("browse-count"),
  browseTableBody: document.getElementById("browse-table-body"),
  browseEmpty: document.getElementById("browse-empty"),
  browsePagination: document.getElementById("browse-pagination"),
  browsePageStatus: document.getElementById("browse-page-status"),
  browseMoreBtn: document.getElementById("browse-more-btn"),
  browseAllBtn: document.getElementById("browse-all-btn"),

  // Mode 2: Chain controls & output
  chainForm: document.getElementById("chain-form"),
  chainTermSelect: document.getElementById("chain-term-select"),
  chainYearSelect: document.getElementById("chain-year-select"),
  chainStartSelect: document.getElementById("chain-start-select"),
  chainFaceInput: document.getElementById("chain-face-input"),
  chainFaceSlider: document.getElementById("chain-face-slider"),
  chainCustomPriceDetails: document.getElementById("chain-custom-price-details"),
  chainCustomPriceInput: document.getElementById("chain-custom-price-input"),
  chainCustomPriceClear: document.getElementById("chain-custom-price-clear"),
  chainRefusalPanel: document.getElementById("chain-refusal-panel"),
  chainPanel: document.getElementById("chain-panel"),

  // Mode 3: Direct CUSIP lookup controls
  form: document.getElementById("roll-form"),
  cusipInput: document.getElementById("cusip-input"),
  issueInput: document.getElementById("issue-input"),
  faceInput: document.getElementById("face-input"),
  faceSlider: document.getElementById("face-slider"),
  customPriceDetails: document.getElementById("custom-price-details"),
  customPriceInput: document.getElementById("custom-price-input"),
  customPriceClear: document.getElementById("custom-price-clear"),

  // Shared single-roll output panels
  refusalPanel: document.getElementById("refusal-panel"),
  receiptPanel: document.getElementById("receipt-panel")
};

let verifiedSnapshot = null;
let activeMode = "browse";
let currentFaceDollars = DEFAULT_FACE;
let selectedReceiptKey = null;
let selectedChainHopNumber = null;

const browseState = {
  termWeeks: "all",
  settlementDate: "",
  visibleLimit: BROWSE_INITIAL_LIMIT
};

function clearNode(node) {
  if (!node) return;
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "className") {
      node.className = v;
    } else if (k === "textContent") {
      node.textContent = v;
    } else if (v !== null && v !== undefined) {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (typeof child === "string") {
      node.appendChild(document.createTextNode(child));
    } else if (child) {
      node.appendChild(child);
    }
  }
  return node;
}

function scrollIntoViewSmooth(node) {
  if (node && typeof node.scrollIntoView === "function") {
    node.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

function bpsBadgeClass(display) {
  if (!display) return "bps-badge bps-badge--flat";
  if (display.startsWith("+")) return "bps-badge bps-badge--up";
  if (display.startsWith("-")) return "bps-badge bps-badge--down";
  return "bps-badge bps-badge--flat";
}

function yieldDeltaValueClass(display) {
  if (!display) return "summary-value";
  if (display.startsWith("+")) return "summary-value is-positive";
  if (display.startsWith("-")) return "summary-value is-negative";
  return "summary-value";
}

function parseSliderFaceValue(raw) {
  const cleaned = String(raw ?? "").trim().replaceAll("$", "").replaceAll(",", "");
  if (/^\d+$/.test(cleaned)) {
    const val = BigInt(cleaned);
    if (val >= 100n && val <= 100000n && val % 100n === 0n) {
      return val.toString();
    }
  }
  return null;
}

function syncAllFaceControls(rawFace, { skipInput = null } = {}) {
  currentFaceDollars = String(rawFace ?? DEFAULT_FACE);
  const inputs = [els.faceInput, els.browseFaceInput, els.chainFaceInput];
  for (const input of inputs) {
    if (input && input !== skipInput) {
      input.value = currentFaceDollars;
    }
  }
  const sliderVal = parseSliderFaceValue(currentFaceDollars);
  if (sliderVal !== null) {
    for (const slider of [els.faceSlider, els.browseFaceSlider, els.chainFaceSlider]) {
      if (slider) slider.value = sliderVal;
    }
  }
}

function syncSliderFromInput() {
  const sliderVal = parseSliderFaceValue(els.faceInput?.value);
  if (sliderVal !== null && els.faceSlider) {
    els.faceSlider.value = sliderVal;
  }
}

function blockUiIntegrity(code, message, details = {}) {
  if (els.statusPill) els.statusPill.classList.add("is-blocked");
  if (els.statusText) els.statusText.textContent = `Snapshot blocked (${code})`;

  if (els.workspace) els.workspace.hidden = true;
  clearNode(els.receiptPanel);
  if (els.receiptPanel) {
    els.receiptPanel.hidden = true;
    delete els.receiptPanel.dataset.receiptId;
  }
  clearNode(els.refusalPanel);
  if (els.refusalPanel) els.refusalPanel.hidden = true;
  clearNode(els.chainPanel);
  if (els.chainPanel) {
    els.chainPanel.hidden = true;
    delete els.chainPanel.dataset.chainId;
  }
  clearNode(els.chainRefusalPanel);
  if (els.chainRefusalPanel) els.chainRefusalPanel.hidden = true;

  if (els.integrityCode) els.integrityCode.textContent = code;
  if (els.integrityMessage) els.integrityMessage.textContent = message;
  clearNode(els.integrityHashes);

  if (els.integrityHashes) {
    if (details.expected_sha256) {
      els.integrityHashes.appendChild(
        el("div", { className: "provenance-row" }, [
          el("strong", { textContent: "Expected SHA-256" }),
          el("span", { className: "hash-mono", textContent: details.expected_sha256 })
        ])
      );
    }
    if (details.actual_sha256) {
      els.integrityHashes.appendChild(
        el("div", { className: "provenance-row" }, [
          el("strong", { textContent: "Actual SHA-256" }),
          el("span", { className: "hash-mono", textContent: details.actual_sha256 })
        ])
      );
    }
    els.integrityHashes.appendChild(
      el("div", { className: "disclaimer-bar", textContent: DEFAULT_DISCLAIMER })
    );
  }
  if (els.integrityBlock) els.integrityBlock.hidden = false;
}

function buildProvenanceRows(meta, extraRows = []) {
  const rows = [...extraRows];
  if (meta) {
    rows.push(
      el("div", { className: "provenance-row" }, [
        el("strong", { textContent: "Snapshot Date" }),
        el("span", {
          className: "hash-mono",
          "data-field": "refusal_snapshot_date",
          textContent: meta.snapshot_date
        })
      ]),
      el("div", { className: "provenance-row" }, [
        el("strong", { textContent: "Snapshot SHA-256" }),
        el("span", {
          className: "hash-mono",
          "data-field": "refusal_snapshot_sha256",
          textContent: meta.sha256
        })
      ])
    );
  }
  return rows;
}

function renderRefusal(refusal) {
  // Never leave any receipt, receipt id, or dollar figures in the DOM on a refusal state
  clearNode(els.receiptPanel);
  if (els.receiptPanel) {
    els.receiptPanel.hidden = true;
    delete els.receiptPanel.dataset.receiptId;
  }

  clearNode(els.refusalPanel);
  if (!els.refusalPanel) return;
  els.refusalPanel.hidden = false;
  els.refusalPanel.dataset.refusalCode = refusal.code;

  els.refusalPanel.appendChild(
    el("div", { className: "refusal-code", textContent: refusal.code })
  );
  els.refusalPanel.appendChild(
    el("h2", { textContent: "Rollover Receipt Refused" })
  );
  els.refusalPanel.appendChild(
    el("p", { textContent: refusal.message })
  );

  if (refusal.code === "AMBIGUOUS_PURCHASE_AUCTION" && Array.isArray(refusal.candidates)) {
    const single = refusal.candidates.length === 1;
    const pickerPanel = el("div", { className: "picker-panel", id: "purchase-auction-picker" }, [
      el("h3", { textContent: "Select Your Purchase Auction" }),
      el("p", {
        textContent: single
          ? "This CUSIP is a Treasury reopening, so it was sold at more than one auction, and this snapshot holds only the auction below. Confirm it only if its issue date matches your brokerage confirmation, or type your exact purchase issue date into the Purchase Issue Date field."
          : "This CUSIP was issued across multiple auctions. Choose the issue date on your brokerage confirmation to build the exact rollover receipt."
      })
    ]);
    if (refusal.earlier_auctions_may_predate_snapshot === true) {
      const startNote = refusal.snapshot_issue_date_start
        ? ` (it covers issue dates from ${refusal.snapshot_issue_date_start})`
        : "";
      pickerPanel.appendChild(
        el("p", {
          className: "picker-coverage-note",
          "data-field": "coverage_note",
          textContent:
            `Earlier auctions of this reopened CUSIP may predate this snapshot${startNote}. ` +
            "If your purchase issue date is not listed, this snapshot cannot build your receipt; do not choose a different date."
        })
      );
    }
    const list = el("div", { className: "picker-list" });
    for (const c of refusal.candidates) {
      const btn = el("button", {
        type: "button",
        className: "picker-btn",
        "data-pick-issue": c.issue_date
      }, [
        el("strong", { textContent: `${c.issue_date} (${c.security_term})` }),
        el("span", {
          textContent: `Auction ${c.auction_date ?? "N/A"} | Matures ${c.maturity_date} | ${c.reopening ? "Reopening" : "Original issue"}`
        })
      ]);
      btn.addEventListener("click", () => {
        if (els.issueInput) els.issueInput.value = c.issue_date;
        evaluateAndRender();
      });
      list.appendChild(btn);
    }
    pickerPanel.appendChild(list);
    els.refusalPanel.appendChild(pickerPanel);
  }

  // Always retain verified snapshot provenance and disclaimer even in embedded refusals
  if (verifiedSnapshot?.meta) {
    const prov = el("div", { className: "provenance-box provenance-box--spaced" }, buildProvenanceRows(verifiedSnapshot.meta));
    els.refusalPanel.appendChild(prov);
  }

  els.refusalPanel.appendChild(
    el("div", { className: "disclaimer-bar", textContent: DEFAULT_DISCLAIMER })
  );
}

function renderChainRefusal(refusal) {
  clearNode(els.chainPanel);
  if (els.chainPanel) {
    els.chainPanel.hidden = true;
    delete els.chainPanel.dataset.chainId;
  }
  clearNode(els.receiptPanel);
  if (els.receiptPanel) {
    els.receiptPanel.hidden = true;
    delete els.receiptPanel.dataset.receiptId;
  }

  clearNode(els.chainRefusalPanel);
  if (!els.chainRefusalPanel) return;
  els.chainRefusalPanel.hidden = false;
  els.chainRefusalPanel.dataset.refusalCode = refusal.code;

  els.chainRefusalPanel.appendChild(
    el("div", { className: "refusal-code", textContent: refusal.code })
  );
  els.chainRefusalPanel.appendChild(
    el("h2", { textContent: "Auto-Roll Chain Refused" })
  );
  els.chainRefusalPanel.appendChild(
    el("p", { textContent: refusal.message })
  );

  if (verifiedSnapshot?.meta) {
    const prov = el("div", { className: "provenance-box provenance-box--spaced" }, buildProvenanceRows(verifiedSnapshot.meta));
    els.chainRefusalPanel.appendChild(prov);
  }

  els.chainRefusalPanel.appendChild(
    el("div", { className: "disclaimer-bar", textContent: DEFAULT_DISCLAIMER })
  );
}

function makePdfCell(leg) {
  if (!leg.pdf_results_url || !leg.pdf_results_filename) {
    return el("td", { className: "col-pdf-file", textContent: "Not published" });
  }
  return el("td", { className: "col-pdf-file" }, [
    el("a", {
      className: "pdf-link",
      href: leg.pdf_results_url,
      target: "_blank",
      rel: "noopener noreferrer",
      textContent: leg.pdf_results_filename
    })
  ]);
}

function makeRatesCell(leg) {
  const inv = leg.investment_rate;
  const disc = leg.discount_rate;
  if (inv === null && disc === null) {
    return el("td", { className: "mono col-rates", textContent: "N/A" });
  }
  return el("td", { className: "mono col-rates" }, [
    el("span", { textContent: inv !== null ? `${inv}% APY` : "N/A" }),
    el("span", { className: "cell-sub", textContent: disc !== null ? `${disc}% disc` : "disc N/A" })
  ]);
}

function makePriceCell(leg) {
  const effective = leg.effective_price_per100 ?? leg.price_per100;
  if (leg.is_custom_price === true && leg.official_price_per100) {
    return el("td", { className: "mono col-money" }, [
      el("span", { "data-field": "effective_old_price", textContent: `$${effective}` }),
      el("span", {
        className: "cell-sub",
        "data-field": "official_old_price",
        textContent: `Official: $${leg.official_price_per100}`
      })
    ]);
  }
  return el("td", { className: "mono col-money", textContent: `$${effective}` });
}

function makePrintPdfSourcesBlock(oldLeg, newLeg) {
  const rows = [];
  if (oldLeg.pdf_results_url) {
    rows.push(
      el("div", { className: "print-pdf-row" }, [
        el("strong", { textContent: `Maturing bill (${oldLeg.cusip}): ` }),
        el("span", { className: "pdf-url-print", textContent: oldLeg.pdf_results_url })
      ])
    );
  }
  if (newLeg.pdf_results_url) {
    rows.push(
      el("div", { className: "print-pdf-row" }, [
        el("strong", { textContent: `Replacement bill (${newLeg.cusip}): ` }),
        el("span", { className: "pdf-url-print", textContent: newLeg.pdf_results_url })
      ])
    );
  }
  return el("div", { className: "print-pdf-sources" }, [
    el("h3", { textContent: "Official US Treasury Results PDF URLs" }),
    ...rows
  ]);
}

function buildShareUrl(cusip, issue, face, { customPrice = null } = {}) {
  const u = new URL(window.location.href);
  u.searchParams.delete("mode");
  u.searchParams.delete("term");
  u.searchParams.delete("start");
  u.searchParams.delete("year");
  u.searchParams.set("cusip", cusip);
  if (issue) {
    u.searchParams.set("issue", issue);
  } else {
    u.searchParams.delete("issue");
  }
  u.searchParams.set("face", face);
  if (customPrice) {
    u.searchParams.set("custom_price", customPrice);
  } else {
    u.searchParams.delete("custom_price");
  }
  return u.toString();
}

function buildChainShareUrl({ termWeeks, startIssueDate, face, yearScope, customPrice = null }) {
  const u = new URL(window.location.href);
  u.searchParams.delete("cusip");
  u.searchParams.delete("issue");
  u.searchParams.set("mode", "chain");
  u.searchParams.set("term", String(termWeeks));
  u.searchParams.set("start", startIssueDate);
  u.searchParams.set("face", String(face));
  u.searchParams.set("year", String(yearScope));
  if (customPrice) {
    u.searchParams.set("custom_price", customPrice);
  } else {
    u.searchParams.delete("custom_price");
  }
  return u.toString();
}

function renderReceipt(receipt) {
  clearNode(els.refusalPanel);
  if (els.refusalPanel) {
    els.refusalPanel.hidden = true;
    delete els.refusalPanel.dataset.refusalCode;
  }

  clearNode(els.receiptPanel);
  if (!els.receiptPanel) return;
  els.receiptPanel.hidden = false;
  els.receiptPanel.dataset.receiptId = receipt.receipt_id;

  const { old_leg: oldLeg, new_leg: newLeg, amounts, snapshot } = receipt;
  selectedReceiptKey = `${oldLeg.cusip}|${oldLeg.issue_date}`;

  // Derive submitted face dollars strictly from the rendered receipt's exact BigInt cents
  const renderedFaceDollars = (BigInt(amounts.face_cents) / 100n).toString();
  const isCustomPrice = receipt.pricing_basis === "custom_old_price" || oldLeg.is_custom_price === true;
  const customPriceForShare = isCustomPrice ? oldLeg.effective_price_per100 : null;

  // Header
  const printBtn = el("button", { type: "button", className: "btn btn-quiet", textContent: "Print Receipt" });
  printBtn.addEventListener("click", () => {
    const wasChain = document.body.classList.contains("mode-chain");
    if (wasChain) document.body.classList.remove("mode-chain");
    window.print();
    if (wasChain) document.body.classList.add("mode-chain");
  });

  const copyBtn = el("button", {
    type: "button",
    id: "copy-link-btn",
    className: "btn btn-quiet",
    textContent: COPY_LINK_LABEL
  });
  copyBtn.title =
    "Reopens this CUSIP, issue date, and face value against the latest verified snapshot. The receipt ID and snapshot SHA-256 may differ after a snapshot refresh.";
  const shareUrl = buildShareUrl(oldLeg.cusip, oldLeg.issue_date, renderedFaceDollars, {
    customPrice: customPriceForShare
  });
  copyBtn.dataset.shareUrl = shareUrl;
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      copyBtn.textContent = "Link Copied";
      setTimeout(() => {
        copyBtn.textContent = COPY_LINK_LABEL;
      }, 1800);
    } catch {
      window.history.replaceState(null, "", shareUrl);
    }
  });

  const titleChildren = [];
  if (isCustomPrice) {
    titleChildren.push(
      el("div", {
        className: "unverified-badge",
        "data-field": "custom_price_badge",
        textContent: "Custom Purchase Price (Unverified)"
      })
    );
  }
  titleChildren.push(
    el("h2", { textContent: `${oldLeg.security_term} Treasury Bill Rollover` }),
    el("p", {
      className: "receipt-subtitle",
      textContent: `Settlement ${newLeg.issue_date} | ${amounts.face_dollars} face value | ${oldLeg.cusip} to ${newLeg.cusip}`
    })
  );

  const header = el("div", { className: "receipt-header" }, [
    el("div", {}, titleChildren),
    el("div", { className: "receipt-actions no-print" }, [printBtn, copyBtn])
  ]);

  const yieldDeltaDisplay = amounts.investment_rate_delta_display ?? "N/A";
  const yieldSubText =
    amounts.old_investment_rate !== null && amounts.new_investment_rate !== null
      ? `${amounts.old_investment_rate}% to ${amounts.new_investment_rate}% APY`
      : "Rates unavailable on v1 snapshot";

  // 4 Summary Tiles
  const summaryGrid = el("div", { className: "summary-grid" }, [
    el("div", { className: "summary-tile" }, [
      el("div", { className: "summary-label", textContent: "Interest Earned (Old Bill)" }),
      el("div", { className: "summary-value", "data-field": "interest_earned", textContent: amounts.interest_earned_dollars }),
      el("div", { className: "summary-sub", textContent: `${amounts.face_dollars} face minus ${amounts.cost_old_dollars} cost` })
    ]),
    el("div", { className: "summary-tile is-highlight" }, [
      el("div", { className: "summary-label", textContent: "Cash Remaining After Roll" }),
      el("div", { className: "summary-value", "data-field": "cash_remaining", textContent: amounts.cash_remaining_dollars }),
      el("div", { className: "summary-sub", textContent: `${amounts.face_dollars} matured minus ${amounts.cost_new_dollars} reinvested` })
    ]),
    el("div", { className: "summary-tile" }, [
      el("div", { className: "summary-label", textContent: "Replacement Price Difference" }),
      el("div", { className: "summary-value", "data-field": "replacement_delta", textContent: amounts.replacement_delta_signed_dollars }),
      el("div", { className: "summary-sub", textContent: `${amounts.cost_old_dollars} old minus ${amounts.cost_new_dollars} new` })
    ]),
    el("div", { className: "summary-tile" }, [
      el("div", { className: "summary-label", textContent: "Yield Change (APY)" }),
      el("div", {
        className: yieldDeltaValueClass(amounts.investment_rate_delta_display),
        "data-field": "yield_delta",
        textContent: yieldDeltaDisplay
      }),
      el("div", { className: "summary-sub", "data-field": "yield_range", textContent: yieldSubText })
    ])
  ]);

  // Plain-language explanation + exact identity equation
  const explanationBox = el("div", { className: "explanation-box" }, [
    el("h3", { textContent: "Why Interest Earned Differs From Cash Remaining" }),
    el("p", { textContent: receipt.explanation }),
    el("div", { className: "identity-equation" }, [
      el("span", {
        textContent: `Cash remaining (${amounts.cash_remaining_dollars}) = Interest earned (${amounts.interest_earned_dollars}) + Replacement difference (${amounts.replacement_delta_signed_dollars})`
      })
    ])
  ]);

  // Legs comparison table (10 columns: includes APY / Disc rates and official vs custom price)
  const table = el("table", { className: "legs-table" }, [
    el("thead", {}, [
      el("tr", {}, [
        el("th", { textContent: "Leg" }),
        el("th", { textContent: "CUSIP" }),
        el("th", { textContent: "Term" }),
        el("th", { textContent: "Auction" }),
        el("th", { textContent: "Issue" }),
        el("th", { textContent: "Maturity" }),
        el("th", { textContent: "Price / $100" }),
        el("th", { textContent: "APY / Disc" }),
        el("th", { textContent: "Purchase Cost" }),
        el("th", { textContent: "Treasury PDF" })
      ])
    ]),
    el("tbody", {}, [
      el("tr", { "data-leg": "old" }, [
        el("td", { textContent: "Maturing" }),
        el("td", { className: "mono col-cusip", textContent: oldLeg.cusip }),
        el("td", { className: "col-term", textContent: oldLeg.security_term }),
        el("td", { className: "mono col-date", textContent: oldLeg.auction_date ?? "N/A" }),
        el("td", { className: "mono col-date", textContent: oldLeg.issue_date }),
        el("td", { className: "mono col-date", textContent: oldLeg.maturity_date }),
        makePriceCell(oldLeg),
        makeRatesCell(oldLeg),
        el("td", { className: "mono col-money", "data-field": "cost_old", textContent: amounts.cost_old_dollars }),
        makePdfCell(oldLeg)
      ]),
      el("tr", { "data-leg": "new" }, [
        el("td", { textContent: "Replacement" }),
        el("td", { className: "mono col-cusip", textContent: newLeg.cusip }),
        el("td", { className: "col-term", textContent: newLeg.security_term }),
        el("td", { className: "mono col-date", textContent: newLeg.auction_date ?? "N/A" }),
        el("td", { className: "mono col-date", textContent: newLeg.issue_date }),
        el("td", { className: "mono col-date", textContent: newLeg.maturity_date }),
        makePriceCell(newLeg),
        makeRatesCell(newLeg),
        el("td", { className: "mono col-money", "data-field": "cost_new", textContent: amounts.cost_new_dollars }),
        makePdfCell(newLeg)
      ])
    ])
  ]);

  const tableWrap = el("div", { className: "legs-table-wrap" }, [table]);
  const printPdfSources = makePrintPdfSourcesBlock(oldLeg, newLeg);

  // Provenance & verification box
  const provenanceRows = [
    el("div", { className: "provenance-row" }, [
      el("strong", { textContent: "Receipt ID (SHA-256)" }),
      el("span", { className: "hash-mono", "data-field": "receipt_id", textContent: receipt.receipt_id })
    ]),
    el("div", { className: "provenance-row" }, [
      el("strong", { textContent: "Snapshot Date" }),
      el("span", { className: "hash-mono", "data-field": "snapshot_date", textContent: snapshot.snapshot_date })
    ]),
    el("div", { className: "provenance-row" }, [
      el("strong", { textContent: "Snapshot SHA-256" }),
      el("span", { className: "hash-mono", "data-field": "snapshot_sha256", textContent: snapshot.snapshot_sha256 })
    ]),
    el("div", { className: "provenance-row" }, [
      el("strong", { textContent: "Pricing Basis" }),
      el("span", {
        className: "hash-mono",
        "data-field": "pricing_basis",
        textContent: isCustomPrice
          ? `Custom purchase price ($${oldLeg.effective_price_per100} vs official $${oldLeg.official_price_per100})`
          : "Official Treasury auction results"
      })
    ]),
    el("div", { className: "provenance-row" }, [
      el("strong", { textContent: "Rounding Contract" }),
      el("span", { className: "hash-mono", textContent: "BigInt fixed-decimal, round-half-up to nearest cent" })
    ])
  ];

  const provenanceBox = el("div", { className: "provenance-box" }, provenanceRows);
  const disclaimer = el("div", {
    className: "disclaimer-bar",
    textContent: receipt.disclaimer ?? DEFAULT_DISCLAIMER
  });

  els.receiptPanel.append(
    header,
    summaryGrid,
    explanationBox,
    tableWrap,
    printPdfSources,
    provenanceBox,
    disclaimer
  );
}

// ---------------------------------------------------------------------------
// Mode 1: Browse Recent & Historical Rollovers
// ---------------------------------------------------------------------------

function populateBrowseDates() {
  if (!verifiedSnapshot || !els.browseDateSelect) return;
  const termWeeks = browseState.termWeeks === "all" ? null : parseInt(browseState.termWeeks, 10);
  const dates = listRolloverDates(verifiedSnapshot, { termWeeks });

  clearNode(els.browseDateSelect);
  els.browseDateSelect.appendChild(
    el("option", { value: "", textContent: `All settlement dates (${dates.length})` })
  );
  for (const date of dates) {
    els.browseDateSelect.appendChild(el("option", { value: date, textContent: date }));
  }
  if (browseState.settlementDate && dates.includes(browseState.settlementDate)) {
    els.browseDateSelect.value = browseState.settlementDate;
  } else {
    browseState.settlementDate = "";
    els.browseDateSelect.value = "";
  }
}

function selectBrowsePair(pair, { scroll = true, updateHistory = true } = {}) {
  selectedReceiptKey = `${pair.old_cusip}|${pair.old_issue_date}`;
  if (els.cusipInput) els.cusipInput.value = pair.old_cusip;
  if (els.issueInput) els.issueInput.value = pair.old_issue_date;
  if (els.customPriceInput) els.customPriceInput.value = "";

  const faceToUse = els.browseFaceInput?.value ?? currentFaceDollars;
  syncAllFaceControls(faceToUse);

  const result = computeRollReceipt({
    verifiedSnapshot,
    cusip: pair.old_cusip,
    issueDate: pair.old_issue_date,
    faceDollars: faceToUse
  });

  if (result.ok) {
    renderReceipt(result.receipt);
    if (updateHistory) {
      const renderedFace = (BigInt(result.receipt.amounts.face_cents) / 100n).toString();
      const url = buildShareUrl(pair.old_cusip, pair.old_issue_date, renderedFace);
      window.history.replaceState(null, "", url);
    }
    if (scroll) {
      scrollIntoViewSmooth(els.receiptPanel);
    }
  } else {
    renderRefusal(result.refusal);
    if (scroll) {
      scrollIntoViewSmooth(els.refusalPanel);
    }
  }

  // Update selected row highlight in-place
  if (els.browseTableBody) {
    for (const tr of els.browseTableBody.children ?? []) {
      if (tr?.dataset?.pairKey === selectedReceiptKey) {
        tr.classList.add("is-selected");
      } else if (tr?.classList) {
        tr.classList.remove("is-selected");
      }
    }
  }
}

function renderBrowseTable() {
  if (!verifiedSnapshot || !els.browseTableBody) return;

  const termWeeks = browseState.termWeeks === "all" ? null : parseInt(browseState.termWeeks, 10);
  const settlementDate = browseState.settlementDate || null;
  const faceStr = els.browseFaceInput?.value ?? currentFaceDollars;

  let allPairs;
  try {
    allPairs = listRolloverPairs(verifiedSnapshot, {
      termWeeks,
      settlementDate,
      faceDollars: faceStr
    });
  } catch (err) {
    // Invalid face value in browse mode: refuse cleanly with zero dollar figures
    clearNode(els.browseTableBody);
    if (els.browseEmpty) els.browseEmpty.hidden = true;
    if (els.browsePagination) els.browsePagination.hidden = true;
    if (els.browseCount) els.browseCount.textContent = "Invalid face value";
    renderRefusal({
      code: "FACE_NOT_MULTIPLE_OF_100",
      message: err?.message ?? "Face value must be a positive multiple of 100 dollars."
    });
    return;
  }

  const total = allPairs.length;
  const visible = allPairs.slice(0, browseState.visibleLimit);

  clearNode(els.browseTableBody);
  if (total === 0) {
    if (els.browseEmpty) els.browseEmpty.hidden = false;
    if (els.browsePagination) els.browsePagination.hidden = true;
    if (els.browseCount) els.browseCount.textContent = "0 verified rollovers";
    return;
  }

  if (els.browseEmpty) els.browseEmpty.hidden = true;
  if (els.browseCount) {
    els.browseCount.textContent = `Showing ${visible.length} of ${total} verified rollovers`;
  }

  for (const pair of visible) {
    const pairKey = `${pair.old_cusip}|${pair.old_issue_date}`;
    const isSelected = pairKey === selectedReceiptKey;

    const yieldChildren = [];
    if (pair.old_investment_rate !== null && pair.new_investment_rate !== null) {
      yieldChildren.push(
        el("span", {
          className: "mono",
          textContent: `${pair.old_investment_rate}% -> ${pair.new_investment_rate}%`
        })
      );
      if (pair.investment_rate_delta_display) {
        yieldChildren.push(
          el("span", {
            className: bpsBadgeClass(pair.investment_rate_delta_display),
            textContent: pair.investment_rate_delta_display
          })
        );
      }
    } else {
      yieldChildren.push(el("span", { className: "mono", textContent: "N/A" }));
    }

    const viewBtn = el("button", {
      type: "button",
      className: "btn btn-quiet btn-sm",
      "data-browse-pick": pairKey,
      textContent: "Inspect"
    });
    viewBtn.addEventListener("click", (evt) => {
      evt.stopPropagation?.();
      selectBrowsePair(pair, { scroll: true, updateHistory: true });
    });

    const tr = el("tr", {
      tabindex: "0",
      className: isSelected ? "is-selected" : "",
      "data-pair-key": pairKey,
      "data-term-weeks": String(pair.term_weeks),
      "data-settlement": pair.settlement_date
    }, [
      el("td", { className: "mono", textContent: pair.settlement_date }),
      el("td", {}, [el("span", { className: "term-pill", textContent: pair.security_term })]),
      el("td", { className: "mono" }, [
        el("span", { textContent: `${pair.old_cusip} -> ${pair.new_cusip}` }),
        el("span", { className: "cell-sub", textContent: `Issued ${pair.old_issue_date}` })
      ]),
      el("td", {}, [el("div", { className: "yield-inline" }, yieldChildren)]),
      el("td", {}, [
        el("span", { className: "cell-cash", textContent: pair.preview.cash_remaining_dollars }),
        el("span", { className: "cell-sub", textContent: `Int ${pair.preview.interest_earned_dollars}` })
      ]),
      el("td", {}, [viewBtn])
    ]);

    tr.addEventListener("click", () => {
      selectBrowsePair(pair, { scroll: true, updateHistory: true });
    });
    tr.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" || evt.key === " ") {
        evt.preventDefault();
        selectBrowsePair(pair, { scroll: true, updateHistory: true });
      }
    });

    els.browseTableBody.appendChild(tr);
  }

  if (els.browsePagination) {
    const remaining = total - visible.length;
    if (remaining > 0) {
      els.browsePagination.hidden = false;
      if (els.browsePageStatus) {
        els.browsePageStatus.textContent = `${remaining} more verified ${remaining === 1 ? "rollover" : "rollovers"} available`;
      }
      if (els.browseMoreBtn) {
        const nextBatch = Math.min(BROWSE_PAGE_STEP, remaining);
        els.browseMoreBtn.textContent = `Show ${nextBatch} more`;
      }
    } else {
      els.browsePagination.hidden = true;
    }
  }
}

// ---------------------------------------------------------------------------
// Mode 2: Full-Year Auto-Roll Chain & 1099-INT Box 3 Reconciler
// ---------------------------------------------------------------------------

function populateChainStarts(preferredStartDate = null) {
  if (!verifiedSnapshot || !els.chainTermSelect || !els.chainYearSelect || !els.chainStartSelect) {
    return;
  }
  const termWeeks = parseInt(els.chainTermSelect.value || DEFAULT_CHAIN_TERM, 10);
  const yearScope = els.chainYearSelect.value || DEFAULT_CHAIN_YEAR;
  const filterYear = yearScope === "all" ? null : yearScope;

  let starts = listChainStartAuctions(verifiedSnapshot, { termWeeks, year: filterYear });
  // If filtering by 2026 yields none (e.g. tiny synthetic snapshot), fall back to all starts for that term
  if (starts.length === 0 && filterYear !== null) {
    starts = listChainStartAuctions(verifiedSnapshot, { termWeeks, year: null });
  }

  clearNode(els.chainStartSelect);
  for (const s of starts) {
    const val = `${s.issue_date}|${s.cusip}`;
    const label = `${s.issue_date} (${s.cusip}) -> matures ${s.maturity_date}`;
    els.chainStartSelect.appendChild(el("option", { value: val, textContent: label }));
  }

  if (starts.length === 0) {
    els.chainStartSelect.value = "";
    return;
  }

  if (preferredStartDate) {
    const exact = starts.find((s) => s.issue_date === preferredStartDate);
    if (exact) {
      els.chainStartSelect.value = `${exact.issue_date}|${exact.cusip}`;
      return;
    }
  }
  // Auto-select index 0 (earliest maturing auction in the chosen tax year)
  els.chainStartSelect.value = `${starts[0].issue_date}|${starts[0].cusip}`;
}

function downloadChainCsv(chain) {
  const csvText = chainToCsv(chain);
  const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  const yearTag = chain.parameters.tax_year ?? "all";
  const filename = `lambspring-tbill-chain-${chain.parameters.term_weeks}w-${yearTag}-${chain.parameters.first_included_issue_date}.csv`;

  const link = el("a", {
    href: objectUrl,
    download: filename,
    className: "no-print"
  });
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1000);
}

function inspectChainHop(chain, hop) {
  selectedChainHopNumber = hop.hop_number;
  if (els.chainPanel) {
    for (const tr of els.chainPanel.querySelectorAll?.("tr[data-hop-number]") ?? []) {
      if (Number(tr.dataset.hopNumber) === hop.hop_number) {
        tr.classList.add("is-selected");
      } else {
        tr.classList.remove("is-selected");
      }
    }
  }

  const customOldPrice =
    hop.old_leg.is_custom_price === true ? hop.old_leg.effective_price_per100 : null;
  const renderedFace = (BigInt(hop.amounts.face_cents) / 100n).toString();

  if (els.cusipInput) els.cusipInput.value = hop.old_leg.cusip;
  if (els.issueInput) els.issueInput.value = hop.old_leg.issue_date;
  if (els.customPriceInput) els.customPriceInput.value = customOldPrice ?? "";

  const res = computeRollReceipt({
    verifiedSnapshot,
    cusip: hop.old_leg.cusip,
    issueDate: hop.old_leg.issue_date,
    faceDollars: renderedFace,
    customOldPricePer100: customOldPrice
  });
  if (res.ok) {
    renderReceipt(res.receipt);
    scrollIntoViewSmooth(els.receiptPanel);
  } else {
    renderRefusal(res.refusal);
    scrollIntoViewSmooth(els.refusalPanel);
  }
}

function makeHopPdfCell(hop) {
  const links = [];
  if (hop.old_leg.pdf_results_url && hop.old_leg.pdf_results_filename) {
    links.push(
      el("a", {
        className: "pdf-link",
        href: hop.old_leg.pdf_results_url,
        target: "_blank",
        rel: "noopener noreferrer",
        textContent: `Old: ${hop.old_leg.pdf_results_filename}`
      })
    );
  }
  if (hop.new_leg.pdf_results_url && hop.new_leg.pdf_results_filename) {
    links.push(
      el("a", {
        className: "pdf-link",
        href: hop.new_leg.pdf_results_url,
        target: "_blank",
        rel: "noopener noreferrer",
        textContent: `New: ${hop.new_leg.pdf_results_filename}`
      })
    );
  }
  if (links.length === 0) {
    return el("td", { textContent: "Not published" });
  }
  return el("td", {}, [el("div", { className: "pdf-link-stack" }, links)]);
}

function renderChain(chain) {
  clearNode(els.chainRefusalPanel);
  if (els.chainRefusalPanel) {
    els.chainRefusalPanel.hidden = true;
    delete els.chainRefusalPanel.dataset.refusalCode;
  }

  clearNode(els.chainPanel);
  if (!els.chainPanel) return;
  els.chainPanel.hidden = false;
  els.chainPanel.dataset.chainId = chain.chain_id;

  const { parameters: p, summary: s, snapshot } = chain;
  const renderedFaceDollars = (BigInt(s.face_cents) / 100n).toString();
  const yearScope = p.tax_year ?? "all";
  const yearLabel = p.tax_year ? `${p.tax_year}` : "Full Snapshot";
  const rollWord = chain.hop_count === 1 ? "roll" : "rolls";
  const isCustomFirst = chain.pricing_basis === "custom_first_price";

  // Action buttons
  const csvBtn = el("button", {
    type: "button",
    id: "chain-csv-btn",
    className: "btn btn-primary btn-sm",
    textContent: "Download CSV"
  });
  csvBtn.addEventListener("click", () => downloadChainCsv(chain));

  const chainShareUrl = buildChainShareUrl({
    termWeeks: p.term_weeks,
    startIssueDate: p.start_issue_date,
    face: renderedFaceDollars,
    yearScope,
    customPrice: p.custom_first_price_per100
  });
  const copyChainBtn = el("button", {
    type: "button",
    id: "chain-copy-btn",
    className: "btn btn-quiet btn-sm",
    textContent: COPY_CHAIN_LINK_LABEL
  });
  copyChainBtn.dataset.shareUrl = chainShareUrl;
  copyChainBtn.title =
    "Reopens this auto-roll chain term, start date, scope, and face value against the latest verified snapshot.";
  copyChainBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(chainShareUrl);
      copyChainBtn.textContent = "Link Copied";
      setTimeout(() => {
        copyChainBtn.textContent = COPY_CHAIN_LINK_LABEL;
      }, 1800);
    } catch {
      window.history.replaceState(null, "", chainShareUrl);
    }
  });

  const printChainBtn = el("button", {
    type: "button",
    id: "chain-print-btn",
    className: "btn btn-quiet btn-sm",
    textContent: "Print Summary"
  });
  printChainBtn.addEventListener("click", () => window.print());

  const titleChildren = [];
  if (isCustomFirst) {
    titleChildren.push(
      el("div", {
        className: "unverified-badge",
        "data-field": "chain_custom_price_badge",
        textContent: "Custom First Purchase Price (Unverified)"
      })
    );
  }
  titleChildren.push(
    el("h2", { textContent: `${yearLabel} ${p.security_term} Auto-Roll Chain` }),
    el("p", {
      className: "chain-subtitle",
      textContent: `${chain.hop_count} verified ${rollWord} | ${s.face_dollars} face | Settlements ${s.first_settlement_date} to ${s.last_settlement_date}`
    })
  );

  const header = el("div", { className: "chain-header" }, [
    el("div", {}, titleChildren),
    el("div", { className: "chain-actions no-print" }, [csvBtn, copyChainBtn, printChainBtn])
  ]);

  const nodes = [header];

  // Clear stop-reason banner whenever chain stops early before a tax-year boundary
  if (chain.stop_reason && chain.stop_reason !== "TAX_YEAR_BOUNDARY") {
    nodes.push(
      el("div", {
        className: "stop-reason-banner",
        role: "status",
        "data-stop-reason": chain.stop_reason
      }, [
        el("span", { className: "stop-reason-code", textContent: chain.stop_reason }),
        el("span", { textContent: chain.stop_detail })
      ])
    );
  }

  // 4 Sharp KPI Tiles
  const avgRateLabel = s.weighted_average_investment_rate !== null
    ? `${s.weighted_average_investment_rate}%`
    : "N/A";
  const rateRangeSub = s.min_investment_rate !== null && s.max_investment_rate !== null
    ? `Weighted APY | Range ${s.min_investment_rate}% to ${s.max_investment_rate}%`
    : `${chain.hop_count} verified ${rollWord}`;

  const kpiGrid = el("div", { className: "chain-kpi-grid" }, [
    el("div", { className: "summary-tile" }, [
      el("div", {
        className: "summary-label",
        textContent: p.tax_year ? `${p.tax_year} Interest Earned (1099-INT Box 3 est.)` : "Total Interest Earned (Box 3 est.)"
      }),
      el("div", {
        className: "summary-value",
        "data-field": "chain_total_interest",
        textContent: s.total_interest_earned_dollars
      }),
      el("div", {
        className: "summary-sub",
        textContent: `Maturity-year Box 3 discount across ${chain.hop_count} ${rollWord}`
      })
    ]),
    el("div", { className: "summary-tile is-highlight" }, [
      el("div", { className: "summary-label", textContent: "Total Cash Returned on Rolls" }),
      el("div", {
        className: "summary-value",
        "data-field": "chain_total_cash",
        textContent: s.total_cash_returned_dollars
      }),
      el("div", {
        className: "summary-sub",
        textContent: `Ending bill: ${s.ending_holding.cusip} (${s.ending_holding.cost_dollars})`
      })
    ]),
    el("div", { className: "summary-tile" }, [
      el("div", { className: "summary-label", textContent: "Net Cash vs Interest Delta" }),
      el("div", {
        className: "summary-value",
        "data-field": "chain_total_delta",
        textContent: s.total_replacement_delta_signed_dollars
      }),
      el("div", {
        className: "summary-sub",
        textContent: `${s.first_cost_dollars} first minus ${s.last_replacement_cost_dollars} last`
      })
    ]),
    el("div", { className: "summary-tile" }, [
      el("div", { className: "summary-label", textContent: "Verified Rolls & Avg Yield" }),
      el("div", {
        className: "summary-value",
        "data-field": "chain_rolls_yield",
        textContent: `${chain.hop_count} (${avgRateLabel})`
      }),
      el("div", { className: "summary-sub", textContent: rateRangeSub })
    ])
  ]);
  nodes.push(kpiGrid);

  // Prominent Telescoping Identity Box
  const telescopingBox = el("div", { className: "telescoping-box", "data-field": "telescoping_box" }, [
    el("div", { className: "telescoping-head" }, [
      el("h3", { textContent: "Telescoping Identity Across the Full Chain" }),
      el("span", {
        className: "verified-badge",
        "data-field": "telescoping_status",
        textContent: s.telescoping_check_passed ? "Exact Cent Match" : "Failed"
      })
    ]),
    el("p", {
      textContent:
        "Across an auto-roll chain, every intermediate bill's purchase cost cancels out with its par payout at maturity. " +
        "Total Cash Returned minus Total Interest Earned equals First Bill Cost minus Last Replacement Cost to the exact cent."
    }),
    el("div", { className: "identity-equation", "data-field": "telescoping_equation" }, [
      el("span", {
        textContent:
          `Total cash (${s.total_cash_returned_dollars}) - Total interest (${s.total_interest_earned_dollars}) ` +
          `= First cost (${s.first_cost_dollars}) - Last replacement (${s.last_replacement_cost_dollars}) ` +
          `= ${s.total_replacement_delta_signed_dollars}`
      })
    ])
  ]);
  nodes.push(telescopingBox);

  // Hop-by-hop table
  const tbody = el("tbody");
  for (const hop of chain.hops) {
    const a = hop.amounts;
    const yieldKids = [];
    if (a.old_investment_rate !== null && a.new_investment_rate !== null) {
      yieldKids.push(
        el("span", { className: "mono", textContent: `${a.old_investment_rate}% -> ${a.new_investment_rate}%` })
      );
      if (a.investment_rate_delta_display) {
        yieldKids.push(
          el("span", {
            className: bpsBadgeClass(a.investment_rate_delta_display),
            textContent: a.investment_rate_delta_display
          })
        );
      }
    } else {
      yieldKids.push(el("span", { className: "mono", textContent: "N/A" }));
    }

    const tr = el("tr", {
      tabindex: "0",
      className: selectedChainHopNumber === hop.hop_number ? "is-selected" : "",
      "data-hop-number": String(hop.hop_number)
    }, [
      el("td", { className: "mono", textContent: String(hop.hop_number) }),
      el("td", { className: "mono col-date", textContent: hop.settlement_date }),
      el("td", { className: "mono col-cusip" }, [
        el("span", { textContent: `${hop.old_leg.cusip} -> ${hop.new_leg.cusip}` }),
        el("span", { className: "cell-sub", textContent: `${hop.holding_days}d | click to inspect receipt` })
      ]),
      el("td", {}, [el("div", { className: "yield-inline" }, yieldKids)]),
      el("td", { className: "mono col-money", textContent: a.interest_earned_dollars }),
      el("td", { className: "mono col-money", textContent: a.cash_remaining_dollars }),
      el("td", { className: "mono col-money", textContent: a.replacement_delta_signed_dollars }),
      makeHopPdfCell(hop)
    ]);

    tr.addEventListener("click", (evt) => {
      if (evt.target && evt.target.tagName === "A") return;
      inspectChainHop(chain, hop);
    });
    tr.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" || evt.key === " ") {
        evt.preventDefault();
        inspectChainHop(chain, hop);
      }
    });

    tbody.appendChild(tr);
  }

  const hopsTable = el("table", { className: "legs-table chain-hops-table" }, [
    el("thead", {}, [
      el("tr", {}, [
        el("th", { textContent: "Roll #" }),
        el("th", { textContent: "Settlement" }),
        el("th", { textContent: "Old -> New CUSIP" }),
        el("th", { textContent: "Yield (APY)" }),
        el("th", { textContent: "Interest" }),
        el("th", { textContent: "Cash Returned" }),
        el("th", { textContent: "Delta" }),
        el("th", { textContent: "Treasury PDFs" })
      ])
    ]),
    tbody
  ]);
  nodes.push(el("div", { className: "legs-table-wrap" }, [hopsTable]));

  // Chain provenance & disclaimer
  const provenanceBox = el("div", { className: "provenance-box" }, [
    el("div", { className: "provenance-row" }, [
      el("strong", { textContent: "Chain ID (SHA-256)" }),
      el("span", { className: "hash-mono", "data-field": "chain_id", textContent: chain.chain_id })
    ]),
    el("div", { className: "provenance-row" }, [
      el("strong", { textContent: "Snapshot Date" }),
      el("span", { className: "hash-mono", "data-field": "chain_snapshot_date", textContent: snapshot.snapshot_date })
    ]),
    el("div", { className: "provenance-row" }, [
      el("strong", { textContent: "Snapshot SHA-256" }),
      el("span", { className: "hash-mono", "data-field": "chain_snapshot_sha256", textContent: snapshot.snapshot_sha256 })
    ]),
    el("div", { className: "provenance-row" }, [
      el("strong", { textContent: "1099-INT Rule" }),
      el("span", { textContent: chain.tax_year_rule })
    ]),
    el("div", { className: "provenance-row" }, [
      el("strong", { textContent: "Ending Holding" }),
      el("span", {
        className: "hash-mono",
        textContent: `${s.ending_holding.cusip} (issued ${s.ending_holding.issue_date}, matures ${s.ending_holding.maturity_date}, cost ${s.ending_holding.cost_dollars})`
      })
    ])
  ]);
  nodes.push(provenanceBox);
  nodes.push(el("div", { className: "disclaimer-bar", textContent: chain.disclaimer ?? DEFAULT_DISCLAIMER }));

  els.chainPanel.append(...nodes);
}

function evaluateChainAndRender({ updateHistory = false } = {}) {
  if (!verifiedSnapshot || !els.chainTermSelect || !els.chainYearSelect || !els.chainStartSelect) {
    return;
  }
  selectedChainHopNumber = null;
  // Clear any previously inspected hop receipt so the chain view stays clean
  clearNode(els.receiptPanel);
  if (els.receiptPanel) {
    els.receiptPanel.hidden = true;
    delete els.receiptPanel.dataset.receiptId;
  }
  clearNode(els.refusalPanel);
  if (els.refusalPanel) {
    els.refusalPanel.hidden = true;
    delete els.refusalPanel.dataset.refusalCode;
  }

  const termWeeks = parseInt(els.chainTermSelect.value || DEFAULT_CHAIN_TERM, 10);
  const yearScope = els.chainYearSelect.value || DEFAULT_CHAIN_YEAR;
  const taxYear = yearScope === "all" ? null : yearScope;
  const startRaw = els.chainStartSelect.value || "";
  const [startIssueDate, startCusip] = startRaw.split("|");
  const faceDollars = els.chainFaceInput?.value ?? currentFaceDollars;
  const customFirstPrice = els.chainCustomPriceInput?.value?.trim() || null;

  const result = computeRollChain({
    verifiedSnapshot,
    termWeeks,
    startIssueDate: startIssueDate || "",
    startCusip: startCusip || null,
    faceDollars,
    taxYear,
    customFirstPricePer100: customFirstPrice
  });

  if (result.ok) {
    renderChain(result.chain);
    if (updateHistory) {
      const renderedFace = (BigInt(result.chain.summary.face_cents) / 100n).toString();
      const url = buildChainShareUrl({
        termWeeks,
        startIssueDate: result.chain.parameters.start_issue_date,
        face: renderedFace,
        yearScope,
        customPrice: result.chain.parameters.custom_first_price_per100
      });
      window.history.replaceState(null, "", url);
    }
  } else {
    renderChainRefusal(result.refusal);
  }
}

// ---------------------------------------------------------------------------
// Mode 3: Direct CUSIP Lookup & Mode Switching
// ---------------------------------------------------------------------------

function evaluateAndRender() {
  if (!verifiedSnapshot) {
    return;
  }
  const cusip = els.cusipInput?.value ?? "";
  const issueDate = els.issueInput?.value?.trim() || null;
  const faceDollars = els.faceInput?.value ?? DEFAULT_FACE;
  const customOldPricePer100 = els.customPriceInput?.value?.trim() || null;

  const result = computeRollReceipt({
    verifiedSnapshot,
    cusip,
    issueDate,
    faceDollars,
    customOldPricePer100
  });

  if (result.ok) {
    renderReceipt(result.receipt);
  } else {
    renderRefusal(result.refusal);
  }
}

function setActiveMode(mode, { updateHistory = false } = {}) {
  const validMode = mode === "chain" || mode === "lookup" ? mode : "browse";
  activeMode = validMode;

  document.body.classList.remove("mode-browse", "mode-chain", "mode-lookup");
  document.body.classList.add(`mode-${validMode}`);

  const tabMap = [
    ["browse", els.tabBrowse, els.browsePanel],
    ["chain", els.tabChain, els.chainPanelWrap],
    ["lookup", els.tabLookup, els.lookupPanel]
  ];
  for (const [m, tab, panel] of tabMap) {
    const active = m === validMode;
    if (tab) {
      if (active) tab.classList.add("is-active");
      else tab.classList.remove("is-active");
      tab.setAttribute("aria-selected", active ? "true" : "false");
    }
    if (panel) {
      panel.hidden = !active;
    }
  }

  if (validMode === "chain") {
    if (els.chainStartSelect && els.chainStartSelect.children.length === 0) {
      populateChainStarts();
    }
    evaluateChainAndRender({ updateHistory });
  } else if (validMode === "browse") {
    renderBrowseTable();
    // Ensure a receipt or refusal is shown cleanly below browse table
    if (els.receiptPanel?.hidden && els.refusalPanel?.hidden) {
      evaluateAndRender();
    }
  } else if (validMode === "lookup") {
    if (els.receiptPanel?.hidden && els.refusalPanel?.hidden) {
      evaluateAndRender();
    }
  }
}

function wireEvents() {
  // Mode tab buttons + Left/Right keyboard navigation
  const tabs = [els.tabBrowse, els.tabChain, els.tabLookup].filter(Boolean);
  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const targetMode = tab.getAttribute("data-mode");
      setActiveMode(targetMode, { updateHistory: targetMode === "chain" });
    });
    tab.addEventListener("keydown", (evt) => {
      if (evt.key !== "ArrowRight" && evt.key !== "ArrowLeft") return;
      evt.preventDefault();
      const idx = tabs.indexOf(tab);
      const nextIdx = (idx + (evt.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length;
      tabs[nextIdx].focus?.();
      const targetMode = tabs[nextIdx].getAttribute("data-mode");
      setActiveMode(targetMode, { updateHistory: targetMode === "chain" });
    });
  }

  // Mode 1: Browse term filter chips
  for (const chip of document.querySelectorAll("[data-term-filter]")) {
    chip.addEventListener("click", () => {
      const val = chip.getAttribute("data-term-filter") ?? "all";
      browseState.termWeeks = val;
      browseState.visibleLimit = BROWSE_INITIAL_LIMIT;
      for (const other of document.querySelectorAll("[data-term-filter]")) {
        const isCurrent = other === chip;
        if (isCurrent) other.classList.add("is-active");
        else other.classList.remove("is-active");
        other.setAttribute("aria-pressed", isCurrent ? "true" : "false");
      }
      populateBrowseDates();
      renderBrowseTable();
    });
  }

  // Mode 1: Browse date select
  els.browseDateSelect?.addEventListener("change", () => {
    browseState.settlementDate = els.browseDateSelect.value;
    browseState.visibleLimit = BROWSE_INITIAL_LIMIT;
    renderBrowseTable();
  });

  // Mode 1: Browse face value input & slider
  els.browseFaceInput?.addEventListener("input", () => {
    syncAllFaceControls(els.browseFaceInput.value, { skipInput: els.browseFaceInput });
    renderBrowseTable();
    evaluateAndRender();
  });
  els.browseFaceSlider?.addEventListener("input", () => {
    syncAllFaceControls(els.browseFaceSlider.value);
    renderBrowseTable();
    evaluateAndRender();
  });

  // Mode 1: Pagination buttons
  els.browseMoreBtn?.addEventListener("click", () => {
    browseState.visibleLimit += BROWSE_PAGE_STEP;
    renderBrowseTable();
  });
  els.browseAllBtn?.addEventListener("click", () => {
    browseState.visibleLimit = Number.MAX_SAFE_INTEGER;
    renderBrowseTable();
  });

  // Mode 2: Chain controls
  els.chainTermSelect?.addEventListener("change", () => {
    populateChainStarts();
    evaluateChainAndRender({ updateHistory: true });
  });
  els.chainYearSelect?.addEventListener("change", () => {
    populateChainStarts();
    evaluateChainAndRender({ updateHistory: true });
  });
  els.chainStartSelect?.addEventListener("change", () => {
    evaluateChainAndRender({ updateHistory: true });
  });
  els.chainForm?.addEventListener("submit", (evt) => {
    evt.preventDefault();
    syncAllFaceControls(els.chainFaceInput.value, { skipInput: els.chainFaceInput });
    evaluateChainAndRender({ updateHistory: true });
  });
  els.chainFaceSlider?.addEventListener("input", () => {
    syncAllFaceControls(els.chainFaceSlider.value);
    evaluateChainAndRender({ updateHistory: false });
  });
  els.chainCustomPriceClear?.addEventListener("click", () => {
    if (els.chainCustomPriceInput) els.chainCustomPriceInput.value = "";
    evaluateChainAndRender({ updateHistory: true });
  });

  // Mode 3: Lookup form & controls
  els.form?.addEventListener("submit", (evt) => {
    evt.preventDefault();
    syncSliderFromInput();
    evaluateAndRender();
  });

  els.faceSlider?.addEventListener("input", () => {
    syncAllFaceControls(els.faceSlider.value);
    evaluateAndRender();
  });

  els.customPriceClear?.addEventListener("click", () => {
    if (els.customPriceInput) els.customPriceInput.value = "";
    evaluateAndRender();
  });

  // Shared quick face presets across all modes
  for (const btn of document.querySelectorAll("[data-face-preset]")) {
    btn.addEventListener("click", () => {
      const v = btn.getAttribute("data-face-preset");
      syncAllFaceControls(v);
      if (activeMode === "chain") {
        evaluateChainAndRender({ updateHistory: true });
      } else if (activeMode === "browse") {
        renderBrowseTable();
        evaluateAndRender();
      } else {
        evaluateAndRender();
      }
    });
  }

  // Mode 3: Verified example chips
  for (const btn of document.querySelectorAll("[data-example-cusip]")) {
    btn.addEventListener("click", () => {
      if (els.cusipInput) els.cusipInput.value = btn.getAttribute("data-example-cusip") ?? "";
      if (els.issueInput) els.issueInput.value = btn.getAttribute("data-example-issue") ?? "";
      if (els.customPriceInput) els.customPriceInput.value = "";
      const f = btn.getAttribute("data-example-face") ?? DEFAULT_FACE;
      syncAllFaceControls(f);
      evaluateAndRender();
    });
  }
}

async function init() {
  const params = new URLSearchParams(window.location.search);
  if (params.get("embed") === "1") {
    document.body.classList.add("embed-mode");
  }

  // Load manifest and committed snapshot from same origin only (zero external requests)
  let manifest;
  let rawSnapshotText;
  try {
    const manifestRes = await fetch(MANIFEST_URL, { cache: "no-store" });
    if (!manifestRes.ok) {
      throw new Error(`HTTP ${manifestRes.status} loading snapshot manifest`);
    }
    manifest = await manifestRes.json();

    const snapshotUrl = `${SNAPSHOT_BASE_URL}${manifest.snapshot_file}`;
    const snapRes = await fetch(snapshotUrl, { cache: "no-store" });
    if (!snapRes.ok) {
      throw new Error(`HTTP ${snapRes.status} loading snapshot data`);
    }
    rawSnapshotText = await snapRes.text();
  } catch (err) {
    blockUiIntegrity(
      "SNAPSHOT_HASH_MISMATCH",
      `Unable to load verified Treasury snapshot: ${err.message}`
    );
    return;
  }

  const check = verifySnapshotText(rawSnapshotText, manifest.sha256, manifest.snapshot_file);
  if (!check.ok) {
    blockUiIntegrity(check.refusal.code, check.refusal.message, check.refusal);
    return;
  }

  verifiedSnapshot = check;
  if (els.statusText) {
    els.statusText.textContent = `Verified snapshot ${check.meta.snapshot_date} (${check.meta.sha256.slice(0, 12)}...)`;
  }

  // Dynamically bind Pending Auction Demo to an actual pending pair in the loaded snapshot (or hide if none)
  const pendingDemoBtn = document.getElementById("pending-demo-btn");
  if (pendingDemoBtn) {
    const rows = check.snapshot.rows;
    const pendingRepl = rows.find(
      (r) => !r.is_cmb && r.term_weeks !== null && r.price_per100 === null
    );
    const maturingForPending = pendingRepl
      ? rows.find(
          (old) =>
            !old.is_cmb &&
            old.term_weeks === pendingRepl.term_weeks &&
            old.maturity_date === pendingRepl.issue_date &&
            old.price_per100 !== null
        )
      : null;
    if (maturingForPending) {
      pendingDemoBtn.setAttribute("data-example-cusip", maturingForPending.cusip);
      pendingDemoBtn.setAttribute("data-example-issue", maturingForPending.issue_date);
      pendingDemoBtn.hidden = false;
    } else {
      pendingDemoBtn.hidden = true;
    }
  }

  // Determine initial default single-roll pair (golden Dec 24 26-week if present, else newest valid pair)
  const initialFace = params.has("face") ? params.get("face") : DEFAULT_FACE;
  syncAllFaceControls(initialFace);

  let defaultCusip = DEFAULT_CUSIP;
  let defaultIssue = DEFAULT_ISSUE;
  if (!params.has("cusip")) {
    const hasGolden = check.snapshot.rows.some(
      (r) => r.cusip === DEFAULT_CUSIP && r.issue_date === DEFAULT_ISSUE
    );
    if (!hasGolden) {
      const latestPairs = listRolloverPairs(check, { limit: 1 });
      if (latestPairs.length > 0) {
        defaultCusip = latestPairs[0].old_cusip;
        defaultIssue = latestPairs[0].old_issue_date;
      }
    }
  }

  if (els.cusipInput) {
    els.cusipInput.value = params.has("cusip") ? params.get("cusip") : defaultCusip;
  }
  if (els.issueInput) {
    els.issueInput.value = params.has("issue")
      ? params.get("issue")
      : params.has("cusip")
        ? ""
        : defaultIssue;
  }
  if (params.has("custom_price") && params.get("custom_price").trim() !== "") {
    const cp = params.get("custom_price").trim();
    if (els.customPriceInput) els.customPriceInput.value = cp;
    if (els.customPriceDetails) els.customPriceDetails.open = true;
    if (els.chainCustomPriceInput) els.chainCustomPriceInput.value = cp;
    if (els.chainCustomPriceDetails) els.chainCustomPriceDetails.open = true;
  }

  // Initialize Chain selectors from query params or defaults
  if (els.chainTermSelect) {
    const termParam = params.get("term");
    els.chainTermSelect.value =
      termParam && ["4", "6", "8", "13", "17", "26", "52"].includes(termParam)
        ? termParam
        : DEFAULT_CHAIN_TERM;
  }
  if (els.chainYearSelect) {
    const yearParam = params.get("year");
    els.chainYearSelect.value =
      yearParam === "all" || /^\d{4}$/.test(yearParam ?? "") ? yearParam : DEFAULT_CHAIN_YEAR;
  }
  populateChainStarts(params.get("start"));

  // Populate Browse dates
  populateBrowseDates();
  wireEvents();

  // Route to requested mode (preserving 100% backward compatibility with ?cusip=... deep links)
  const modeParam = params.get("mode");
  if (modeParam === "chain") {
    setActiveMode("chain");
  } else if (modeParam === "lookup" || (params.has("cusip") && modeParam !== "browse")) {
    setActiveMode("lookup");
    evaluateAndRender();
  } else {
    selectedReceiptKey = `${els.cusipInput?.value ?? defaultCusip}|${els.issueInput?.value ?? defaultIssue}`;
    setActiveMode("browse");
    evaluateAndRender();
    renderBrowseTable();
  }
}

init();
