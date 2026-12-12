const sceduledLoss = [
  { label: "FOOD", time: 15, type: "breakFast", from: "08:30", to: "08:45" },
  { label: "FOOD", time: 20, type: "Lunch", from: "12:30", to: "12:50" },
  { label: "FOOD", time: 20, type: "Dinner", from: "20:30", to: "20:50" },
  {
    label: "FOOD",
    time: 20,
    type: "nightBreakFast",
    from: "02:00",
    to: "02:20",
  },
  { label: "TEA", time: 5, type: "earlyTea", from: "07:00", to: "07:05" },
  { label: "TEA", time: 10, type: "morningTea", from: "10:30", to: "10:40" },
  { label: "TEA", time: 5, type: "afternoonTea", from: "16:30", to: "16:35" },
  { label: "TEA", time: 10, type: "eveningTea", from: "00:00", to: "00:10" },
  { label: "TEA", time: 10, type: "nightTea", from: "04:00", to: "04:10" },
  { label: "PRAYER", time: 20, type: "fajar", from: "05:40", to: "06:00" },
  { label: "PRAYER", time: 10, type: "zuhar", from: "12:50", to: "13:00" },
  { label: "PRAYER", time: 10, type: "asar", from: "16:35", to: "16:45" },
  { label: "PRAYER", time: 15, type: "maghrib", from: "18:30", to: "18:45" },
  { label: "PRAYER", time: 10, type: "isha", from: "20:50", to: "21:00" },
  { label: "DRM", time: 0, type: "drm", from: "nil", to: "nil" },
  { label: "INSPECTION", time: 0, type: "inspection", from: "nil", to: "nil" },
  {
    label: "COMMUNICATION",
    time: 0,
    type: "communication",
    from: "nil",
    to: "nil",
  },
];

/**
 * Bulk entry configs keyed by target processId (where the Bulk Insert button shows).
 * - blankMultiCreate: single-entry form + add-row multi table (Quotation)
 * - parentFetchCreate: fetch parent rows, select, create child rows (Dockets)
 */
const bulkEntryConfigs = {
  "MS/R/005": {
    mode: "blankMultiCreate",
    processId: "MS/R/005",
    sourceProcessId: "MS/R/005",
    filtersOptional: true,
    filterHeaders: ["ENQUIRY NO", "QL STATUS"],
    singleEntryHeaders: [
      "ENQUIRY NO",
      "DATE",
      "ENQ BY",
      "CUSTOMER-NAME",
      "LOCATION",
      "QUOTATION DATE",
      "QUOTATION NO",
      "QL STATUS",
      "PO NO",
      "ORDER DATE",
      "LEAD TIME",
    ],
  },
  "MS/R/006A": {
    mode: "parentFetchCreate",
    processId: "MS/R/006A",
    sourceProcessId: "MS/R/006",
    filtersOptional: true,
    filterHeaders: ["ORDER STATUS", "INVOICE NO", "PO NO"],
    defaultFilters: { "ORDER STATUS": "OPEN" },
    instructions:
      "From Dockets: fill any of ORDER STATUS / INVOICE NO / PO NO, Fetch Order List parents, enter shared docket fields, set DELIVERY QTY / VALUE per row. Submit creates Dockets linked to each parent order.",
    singleEntryHeaders: [
      "INVOICE NO",
      "DELIVERY DATE",
      "CREDIT PERIOD",
      "GRN",
      "PAYMENT",
    ],
    parentDisplayHeaders: [
      "CUSTOMER NAME",
      "PO NO",
      "PART NO",
      "PART NAME",
      "QTY",
      "PENDING QTY",
      "LOCATION",
    ],
    multipleEntryHeaders: ["DELIVERY QTY", "VALUE"],
  },
  "PR/R/003": {
    mode: "blankMultiCreate",
    processId: "PR/R/003",
    sourceProcessId: "PR/R/003",
    filtersOptional: true,
    filterHeaders: [
      "ITEM CATEGORY",
      "ITEM NAME",
      "VENDOR-NAME",
      "PR STATUS",
    ],
    instructions:
      "From Procurement Register: fill any of ITEM CATEGORY / ITEM NAME / VENDOR-NAME / PR STATUS, then Fetch. Only filled filters are applied. Shared fields apply to every selected row on Submit.",
    singleEntryHeaders: ["VENDOR-NAME", "PO NO", "LEAD TIME", "PR STATUS"],
  },
  "PR/R/003A": {
    mode: "parentFetchCreate",
    processId: "PR/R/003A",
    sourceProcessId: "PR/R/003",
    filtersOptional: true,
    filterHeaders: ["ITEM CATEGORY", "ITEM NAME", "PO NO", "VENDOR-NAME"],
    // CLOSED procurement rows must not appear — prevents duplicate inward entries
    excludeParentValues: { "PR STATUS": ["CLOSED"] },
    instructions:
      "From Inward: fill any of ITEM CATEGORY / ITEM NAME / PO NO / VENDOR-NAME, then Fetch open procurement parents (PR STATUS CLOSED is hidden). Enter shared fields; PAYMENT is taken from the parent when present. Set QTY / DEFECT QTY / VALUE per row.",
    singleEntryHeaders: [
      "INVOICE NO",
      "DELIVERY DATE",
      "QC QUALITY INSPECTION",
      "CREDIT PERIOD",
      "PAYMENT",
    ],
    parentDisplayHeaders: [
      "ITEM CATEGORY",
      "ITEM NAME",
      "VENDOR-NAME",
      "PO NO",
      "PENDING QTY",
      "PR STATUS",
    ],
    multipleEntryHeaders: ["QTY", "DEFECT QTY", "VALUE"],
  },
  "QA/R/003": {
    mode: "parentFetchCreate",
    processId: "QA/R/003A",
    sourceProcessId: "QA/R/003",
    filtersOptional: true,
    filterHeaders: [
      "ITEM CATEGORY",
      "ITEM NAME",
      "GRADE",
      "VENDOR NAME",
      "INVOICE NO",
      "ITEM CODE",
    ],
    excludeParentValues: { "INSPECTION-STATUS": ["Done"] },
    markParentDone: true,
    instructions:
      "From Incoming Inspection: fill any of ITEM CATEGORY / ITEM NAME / GRADE / VENDOR NAME / INVOICE NO / ITEM CODE, Fetch pending rows (not Done), enter shared Quality Inspection fields, set DEFECT QUANTITY per row. Submit creates Quality Inspection records and marks each parent INSPECTION-STATUS as Done.",
    singleEntryHeaders: [
      "DIMENSION",
      "DEFECT FOUND",
      "SHORT QUANITY",
      "ITEM CHANGED",
      "REPORT RECEIVED",
      "DESCRIPTION",
    ],
    parentDisplayHeaders: [
      "ITEM CATEGORY",
      "ITEM NAME",
      "ITEM CODE",
      "SUB PART NAME",
      "GRADE",
      "QTY",
      "UNITS",
      "VENDOR NAME",
      "INVOICE NO",
      "DELIVERY DATE",
      "INSPECTION-STATUS",
    ],
    multipleEntryHeaders: ["DEFECT QUANTITY"],
  },
  "QA/R/003A": {
    mode: "parentFetchCreate",
    processId: "QA/R/003A",
    sourceProcessId: "QA/R/003",
    filtersOptional: true,
    filterHeaders: [
      "ITEM CATEGORY",
      "ITEM NAME",
      "GRADE",
      "VENDOR NAME",
      "INVOICE NO",
      "ITEM CODE",
    ],
    excludeParentValues: { "INSPECTION-STATUS": ["Done"] },
    markParentDone: true,
    instructions:
      "From Quality Inspection: fill any of ITEM CATEGORY / ITEM NAME / GRADE / VENDOR NAME / INVOICE NO / ITEM CODE, Fetch Incoming Inspection parents (not Done), enter shared QI fields, set DEFECT QUANTITY per row. Submit creates Quality Inspection records and marks each parent INSPECTION-STATUS as Done.",
    singleEntryHeaders: [
      "DIMENSION",
      "DEFECT FOUND",
      "SHORT QUANITY",
      "ITEM CHANGED",
      "REPORT RECEIVED",
      "DESCRIPTION",
    ],
    parentDisplayHeaders: [
      "ITEM CATEGORY",
      "ITEM NAME",
      "ITEM CODE",
      "SUB PART NAME",
      "GRADE",
      "QTY",
      "UNITS",
      "VENDOR NAME",
      "INVOICE NO",
      "DELIVERY DATE",
      "INSPECTION-STATUS",
    ],
    multipleEntryHeaders: ["DEFECT QUANTITY"],
  },
};

/**
 * Quotation List (MS/R/005) QL STATUS values a user sets on purpose. On save, any other value is
 * re-derived from QUOTATION NO (blank → WAITING FOR QUOTE, filled → WAITING FOR ORDER); these are kept.
 * ORDER_HOLDED is set internally while an order is being moved to the Order List.
 */
const QL_STATUS_KEPT = ["ORDER", "ORDER_HOLDED", "REGRET", "WITHDRAW"];

module.exports = {
  sceduledLoss,
  bulkEntryConfigs,
  QL_STATUS_KEPT,
};
