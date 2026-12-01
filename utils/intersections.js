const mongoose = require("mongoose");
const Process = require("../models/process");
const History = require("../models/history");
const { sceduledLoss } = require("./constants");

const ErrorHandler = require("../utils/errorHandler");
const catchAsyncErrors = require("../middleware/catchAsyncErrors");

function toMinutes(t) {
  if (!t || t === "nil" || typeof t !== "string") return null;
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}

const calculateBreaks = (start, end, lossArray) => {
  const breakValues = {};
  lossArray.forEach((b) => {
    if (!b.from || b.from === "nil" || !b.to || b.to === "nil") return;

    let bStart = toMinutes(b.from);
    let bEnd = toMinutes(b.to);
    if (bEnd < bStart) bEnd += 1440;

    // Check three cycles: yesterday, today, and tomorrow to handle overlaps properly
    [0, 1440, -1440].forEach((offset) => {
      const s = bStart + offset;
      const e = bEnd + offset;

      const intersectStart = Math.max(start, s);
      const intersectEnd = Math.min(end, e);

      if (intersectStart < intersectEnd) {
        const overlap = intersectEnd - intersectStart;
        const key = b.label.toUpperCase();
        breakValues[key] = (breakValues[key] || 0) + (overlap > 0 ? overlap : 0);
      }
    });
  });
  return breakValues;
};

exports.calculateBreaks = calculateBreaks;

const STOCK_QTY_KEYS = ["IN", "OUT", "REJECT", "REQUEST", "STOCK", "FOLLOW UP"];

const getStockNum = (items, key) => {
  const item = (items || []).find((i) => String(i.key || "").trim() === key);
  const n = parseFloat(item?.value ?? 0);
  return Number.isFinite(n) && !Number.isNaN(n) ? n : 0;
};

const ensureStockItem = (items, key, fallback = "0") => {
  let item = items.find((i) => String(i.key || "").trim() === key);
  if (!item) {
    item = { key, value: fallback, process: "value" };
    items.push(item);
  } else if (item.value === "" || item.value == null) {
    item.value = fallback;
  }
  return item;
};

/**
 * Stock Data (ST/R/006) formulas:
 *   STOCK = IN - OUT - REJECT
 *   FOLLOW UP = REQUEST - REJECT - OUT
 * Ensures qty cells exist (default 0) and recomputes STOCK / FOLLOW UP in place.
 */
const recalculateStockDataItems = (items) => {
  if (!Array.isArray(items)) return items;
  for (const key of STOCK_QTY_KEYS) {
    ensureStockItem(items, key, "0");
  }
  const inn = getStockNum(items, "IN");
  const out = getStockNum(items, "OUT");
  const reject = getStockNum(items, "REJECT");
  const request = getStockNum(items, "REQUEST");
  const stockItem = items.find((i) => String(i.key || "").trim() === "STOCK");
  const followItem = items.find(
    (i) => String(i.key || "").trim() === "FOLLOW UP",
  );
  if (stockItem) stockItem.value = String(inn - out - reject);
  if (followItem) followItem.value = String(request - reject - out);
  return items;
};

/** Build a full Stock Data items array from identity + optional qty overrides. */
const buildStockDataItems = ({
  itemCategory = "",
  itemCode = "",
  itemName = "",
  inn = 0,
  out = 0,
  reject = 0,
  request = 0,
} = {}) => {
  const items = [
    { key: "ITEM CATEGORY", value: itemCategory, process: "value" },
    { key: "ITEM CODE", value: itemCode, process: "value" },
    { key: "ITEM NAME", value: itemName, process: "value" },
    { key: "IN", value: String(inn), process: "value" },
    { key: "OUT", value: String(out), process: "value" },
    { key: "REJECT", value: String(reject), process: "value" },
    { key: "REQUEST", value: String(request), process: "value" },
    { key: "STOCK", value: "0", process: "value" },
    { key: "FOLLOW UP", value: "0", process: "value" },
  ];
  recalculateStockDataItems(items);
  return items;
};

exports.recalculateStockDataItems = recalculateStockDataItems;
exports.buildStockDataItems = buildStockDataItems;

const linkProcessIdItems = async (rowItems) => {
  if (!rowItems || !Array.isArray(rowItems)) return rowItems;
  for (const item of rowItems) {
    if (item.process === "processId" && item.value) {
      const relatedProcess = await Process.findOne({ processId: item.value });
      if (relatedProcess?._id) {
        item.value = `processId - ${relatedProcess._id}`;
        item.process = "";
      }
    }
  }
  return rowItems;
};

/** Build Incoming Inspection (QA/R/003) items from procurement parent + inward items */
const buildIncomingInspectionItems = (procurementRow, inwardItems = []) => {
  const p = (key) =>
    procurementRow?.items?.find((i) => i.key === key)?.value;
  const i = (key) => inwardItems.find((it) => it.key === key)?.value;
  return [
    { key: "PART NO", value: p("PART NO"), process: "value" },
    // The sub part this material is for (Procurement Register SUB PART NAME, from the BOM).
    // Not PART NAME: that is the finished product's name, the same for every line of a product.
    { key: "SUB PART NAME", value: p("SUB PART NAME") || "", process: "value" },
    { key: "ITEM CATEGORY", value: p("ITEM CATEGORY"), process: "value" },
    { key: "ITEM CODE", value: p("ITEM CODE"), process: "value" },
    { key: "ITEM NAME", value: p("ITEM NAME") || i("ITEM NAME"), process: "value" },
    { key: "GRADE", value: p("GRADE"), process: "value" },
    { key: "QTY", value: i("QTY"), process: "value" },
    { key: "UNITS", value: p("UNITS"), process: "value" },
    {
      key: "VENDOR NAME",
      value: p("VENDOR-NAME") || p("VENDOR NAME") || i("VENDOR NAME"),
      process: "value",
    },
    { key: "INVOICE NO", value: i("INVOICE NO"), process: "value" },
    { key: "DELIVERY DATE", value: i("DELIVERY DATE"), process: "date" },
    { key: "QUALITY INSPECTION", value: "QA/R/003A", process: "processId" },
    { key: "INSPECTION-STATUS", value: "", process: "select" },
  ];
};

const parseEpochOrDate = (value) => {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && !isNaN(value)) return value;
  const str = String(value).trim();
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    return isNaN(num) ? null : num;
  }
  const parsed = new Date(str).getTime();
  return isNaN(parsed) ? null : parsed;
};

/** Normalize + validate Shift Schedule WEEK / FROM / TO. Mutates items in place. */
const handleShiftScheduleItems = (items) => {
  const weekItem = items.find((i) => i.key === "WEEK");
  const fromItem = items.find((i) => i.key === "FROM");
  const toItem = items.find((i) => i.key === "TO");

  if (weekItem) weekItem.process = "value";
  if (fromItem) fromItem.process = "date";
  if (toItem) toItem.process = "date";

  if (!fromItem && !toItem) return { success: true };

  let fromEpoch = null;
  let toEpoch = null;

  if (fromItem && fromItem.value !== "" && fromItem.value != null) {
    fromEpoch = parseEpochOrDate(fromItem.value);
    if (fromEpoch == null) {
      return {
        success: false,
        message: "Invalid FROM date",
        statusCode: 400,
      };
    }
    fromItem.value = String(fromEpoch);
  }

  if (toItem && toItem.value !== "" && toItem.value != null) {
    toEpoch = parseEpochOrDate(toItem.value);
    if (toEpoch == null) {
      return {
        success: false,
        message: "Invalid TO date",
        statusCode: 400,
      };
    }
    toItem.value = String(toEpoch);
  }

  if (fromEpoch != null && toEpoch != null && fromEpoch > toEpoch) {
    return {
      success: false,
      message: "FROM date must be less than or equal to TO date",
      statusCode: 400,
    };
  }

  return { success: true };
};

// ---- NPD Proto Model (DD/R/012) identity columns ----
// ENQ NO / PART / FROM are copied from the parent NPD Register row (DD/R/010: NO / PART / FROM)
// and can't be changed from the proto row. They are NOT process steps, so status roll-ups
// (Pending / In Progress / Completed → PROTO colour) must ignore them.
const PROTO_IDENTITY_FIELDS = [
  { key: "ENQ NO", from: ["NO", "ENQ NO", "ENQUIRY NO"] },
  { key: "PART", from: ["PART", "PART NAME"] },
  { key: "FROM", from: ["FROM"] },
];
const PROTO_IDENTITY_KEYS = new Set(PROTO_IDENTITY_FIELDS.map((f) => f.key));
const normKeyUpper = (k) => String(k || "").trim().toUpperCase();

/** Proto row items that are process steps (identity columns removed). */
const protoStatusItems = (items = []) =>
  (items || []).filter((i) => !PROTO_IDENTITY_KEYS.has(normKeyUpper(i.key)));

/** Values for ENQ NO / PART / FROM taken from an NPD Register row's items. */
const protoIdentityFromNpd = (npdItems = []) =>
  Object.fromEntries(
    PROTO_IDENTITY_FIELDS.map(({ key, from }) => {
      const hit = from
        .map((k) => (npdItems || []).find((i) => normKeyUpper(i.key) === k))
        .find(Boolean);
      return [key, hit?.value == null ? "" : String(hit.value)];
    }),
  );

/**
 * Copy columns from a parent row onto a child row's items (mutates `items`).
 * keys    — the columns, in the order they sit at the front of the child row
 * values  — { KEY: { value, process } } (process defaults to "value")
 * Only columns that exist on the child process (headers) are written; values the client sent are
 * overwritten, missing cells are inserted at their position. Returns true when anything changed.
 */
const writeParentFields = (items, headers = [], keys = [], values = {}) => {
  const headerSet = new Set((headers || []).map(normKeyUpper));
  let changed = false;
  keys.forEach((key, order) => {
    if (!headerSet.has(key)) return;
    const value = values[key]?.value ?? "";
    const process = values[key]?.process || "value";
    const existing = items.find((i) => normKeyUpper(i.key) === key);
    if (existing) {
      if (String(existing.value ?? "") !== String(value) || existing.process !== process) changed = true;
      existing.value = value;
      existing.process = process;
    } else {
      items.splice(Math.min(order, items.length), 0, { key, value, process });
      changed = true;
    }
  });
  return changed;
};

/**
 * Sets ENQ NO / PART / FROM on a proto row's items (mutates `items`) — only for identity columns
 * that exist on the proto process (after script:up). Values the client sent are overwritten.
 */
const writeProtoIdentity = (items, headers = [], values = {}) =>
  writeParentFields(
    items,
    headers,
    PROTO_IDENTITY_FIELDS.map((f) => f.key),
    Object.fromEntries(Object.entries(values).map(([k, v]) => [k, { value: v, process: "value" }])),
  );

/** Fill the identity columns of a proto row from its parent NPD Register row. */
const applyProtoIdentity = async (process, items, npdRowId) => {
  if (!npdRowId) return;
  const npd = await Process.findOne({ processId: "DD/R/010" }).select("data").lean();
  const npdRow = npd?.data?.find((r) => String(r._id) === String(npdRowId));
  if (!npdRow) return;
  writeProtoIdentity(items, process.headers, protoIdentityFromNpd(npdRow.items));
};

exports.protoStatusItems = protoStatusItems;
exports.PROTO_IDENTITY_KEYS = PROTO_IDENTITY_KEYS;

// ---- Break Hour (MR/R/002B) identity columns ----
// Copied from the parent Production Report row (MR/R/002) and read-only on the break row, so the
// Break Hour table shows which report each entry belongs to. Never summed into BREAK HOUR / OEE.
const BREAK_IDENTITY_FIELDS = [
  "DATE",
  "SHIFT",
  "START TIME",
  "END TIME",
  "MACHINE NAME",
  "PART NO",
  "PART NAME",
  "PROGRAM NO",
];

/** { KEY: { value, process } } for the break identity columns, from Production Report items. */
const breakIdentityFromReport = (reportItems = []) =>
  Object.fromEntries(
    BREAK_IDENTITY_FIELDS.map((key) => {
      const hit = (reportItems || []).find((i) => normKeyUpper(i.key) === key);
      return [key, { value: hit?.value == null ? "" : String(hit.value), process: hit?.process || "value" }];
    }),
  );

/** Fill the identity columns of a Break Hour row from its Production Report row. */
const applyBreakIdentity = async (process, items, productionRowId) => {
  if (!productionRowId) return;
  const report = await Process.findOne({ processId: "MR/R/002" }).select("data").lean();
  const reportRow = report?.data?.find((r) => String(r._id) === String(productionRowId));
  if (!reportRow) return;
  writeParentFields(items, process.headers, BREAK_IDENTITY_FIELDS, breakIdentityFromReport(reportRow.items));
};

/** After a Production Report row is saved, push its identity values to its Break Hour row(s). */
const syncBreakIdentityFromReport = async (reportRowId, reportItems) => {
  const breakProcess = await Process.findOne({ processId: "MR/R/002B" });
  if (!breakProcess) return;
  const values = breakIdentityFromReport(reportItems);
  let changed = false;
  for (const r of breakProcess.data || []) {
    if (String(r.rowDataId) !== String(reportRowId)) continue;
    if (writeParentFields(r.items, breakProcess.headers, BREAK_IDENTITY_FIELDS, values)) changed = true;
  }
  if (changed) {
    breakProcess.markModified("data");
    await breakProcess.save();
  }
};

exports.BREAK_IDENTITY_FIELDS = BREAK_IDENTITY_FIELDS;

// ---- Rejection Report (MR/R/003) ← Production Report: MACHINE NAME / OPERATED BY ----
// Copied when the report creates/updates its rejection row. They stay editable on the rejection row,
// so an existing value is only filled when empty (a user's correction is kept).
const REJECTION_FROM_REPORT = ["MACHINE NAME", "OPERATED BY"];

const fillRejectionFromReport = (rejectItems, rejectHeaders = [], reportItems = [], { onlyIfEmpty = false } = {}) => {
  const headerSet = new Set((rejectHeaders || []).map(normKeyUpper));
  let changed = false;
  REJECTION_FROM_REPORT.forEach((key, order) => {
    if (!headerSet.has(key)) return;
    const src = (reportItems || []).find((i) => normKeyUpper(i.key) === key);
    const value = src?.value == null ? "" : String(src.value).trim();
    let item = rejectItems.find((i) => normKeyUpper(i.key) === key);
    if (!item) {
      // New cell goes after SHIFT (MACHINE NAME, then OPERATED BY)
      const shiftAt = rejectItems.findIndex((i) => normKeyUpper(i.key) === "SHIFT");
      item = { key, value: "", process: "value" };
      rejectItems.splice(shiftAt >= 0 ? shiftAt + 1 + order : rejectItems.length, 0, item);
      changed = true;
    }
    if (onlyIfEmpty && String(item.value ?? "").trim() !== "") return;
    if (String(item.value ?? "") !== value) {
      item.value = value;
      changed = true;
    }
  });
  return changed;
};

// ---- Action Taken (MR/R/003B) identity columns ← parent Rejection row (read-only) ----
const ACTION_IDENTITY_FIELDS = ["MACHINE NAME", "PART NO", "PART NAME", "SHIFT", "OPERATED BY"];

const actionIdentityFromRejection = (rejectItems = []) =>
  Object.fromEntries(
    ACTION_IDENTITY_FIELDS.map((key) => {
      const hit = (rejectItems || []).find((i) => normKeyUpper(i.key) === key);
      return [key, { value: hit?.value == null ? "" : String(hit.value), process: "value" }];
    }),
  );

/** Fill the identity columns of an Action Taken row from its Rejection row. */
const applyActionIdentity = async (process, items, rejectionRowId) => {
  if (!rejectionRowId) return;
  const rejection = await Process.findOne({ processId: "MR/R/003" }).select("data").lean();
  const rejectionRow = rejection?.data?.find((r) => String(r._id) === String(rejectionRowId));
  if (!rejectionRow) return;
  writeParentFields(items, process.headers, ACTION_IDENTITY_FIELDS, actionIdentityFromRejection(rejectionRow.items));
};

/** After a Rejection row changes, push its identity values to its Action Taken row(s). */
const syncActionIdentityFromRejection = async (rejectionRowId, rejectItems) => {
  const actionProcess = await Process.findOne({ processId: "MR/R/003B" });
  if (!actionProcess) return;
  const values = actionIdentityFromRejection(rejectItems);
  let changed = false;
  for (const r of actionProcess.data || []) {
    if (String(r.rowDataId) !== String(rejectionRowId)) continue;
    if (writeParentFields(r.items, actionProcess.headers, ACTION_IDENTITY_FIELDS, values)) changed = true;
  }
  if (changed) {
    actionProcess.markModified("data");
    await actionProcess.save();
  }
};

exports.ACTION_IDENTITY_FIELDS = ACTION_IDENTITY_FIELDS;

// ---- Settings (MR/R/002A) identity columns ← parent Production Report row (read-only) ----
// Settings rows link to the report row by rowDataId = report row _id (the SETTING button).
const SETTINGS_IDENTITY_FIELDS = ["MACHINE NAME", "PART NO", "PART NAME", "OPT NO", "PROGRAM NO"];
/** Settings column → Production Report column it is copied from (when the names differ). */
const SETTINGS_SOURCE_KEYS = { "OPT NO": "OPT. NAME" };

const settingsIdentityFromReport = (reportItems = []) =>
  Object.fromEntries(
    SETTINGS_IDENTITY_FIELDS.map((key) => {
      const src = SETTINGS_SOURCE_KEYS[key] || key;
      const hit = (reportItems || []).find((i) => normKeyUpper(i.key) === src);
      return [key, { value: hit?.value == null ? "" : String(hit.value), process: "value" }];
    }),
  );

/** Fill the identity columns of a Settings row from its Production Report row. */
const applySettingsIdentity = async (process, items, productionRowId) => {
  if (!productionRowId) return;
  const report = await Process.findOne({ processId: "MR/R/002" }).select("data").lean();
  const reportRow = report?.data?.find((r) => String(r._id) === String(productionRowId));
  if (!reportRow) return;
  writeParentFields(items, process.headers, SETTINGS_IDENTITY_FIELDS, settingsIdentityFromReport(reportRow.items));
};

/** After a Production Report row is saved, push its identity values to its Settings row(s). */
const syncSettingsIdentityFromReport = async (reportRowId, reportItems) => {
  const settingsProcess = await Process.findOne({ processId: "MR/R/002A" });
  if (!settingsProcess) return;
  const values = settingsIdentityFromReport(reportItems);
  let changed = false;
  for (const r of settingsProcess.data || []) {
    if (String(r.rowDataId) !== String(reportRowId)) continue;
    if (writeParentFields(r.items, settingsProcess.headers, SETTINGS_IDENTITY_FIELDS, values)) changed = true;
  }
  if (changed) {
    settingsProcess.markModified("data");
    await settingsProcess.save();
  }
};

exports.SETTINGS_IDENTITY_FIELDS = SETTINGS_IDENTITY_FIELDS;

// ---- Rework Report (MR/R/003A) identity columns (read-only) ----
// Rework row.rowDataId = Rejection row _id; Rejection row.rowDataId = Production Report row.rowDataId.
// DATE / SHIFT / MACHINE NAME / OPERATED BY come from the Rejection row, START / END TIME from the report.
const REWORK_IDENTITY_FIELDS = ["DATE", "SHIFT", "MACHINE NAME", "START TIME", "END TIME", "OPERATED BY"];
const REWORK_FROM_REPORT = new Set(["START TIME", "END TIME"]);

const reworkIdentity = (rejectItems = [], reportItems = []) =>
  Object.fromEntries(
    REWORK_IDENTITY_FIELDS.map((key) => {
      const source = REWORK_FROM_REPORT.has(key) ? reportItems : rejectItems;
      const hit = (source || []).find((i) => normKeyUpper(i.key) === key);
      const process = key === "DATE" && hit?.process === "date" ? "date" : "value";
      return [key, { value: hit?.value == null ? "" : String(hit.value), process }];
    }),
  );

/** Production Report row a Rejection row was created from (null for hand-added rejection rows). */
const findReportRowForRejection = async (rejectionRow) => {
  if (!rejectionRow?.rowDataId) return null;
  const report = await Process.findOne({ processId: "MR/R/002" }).select("data").lean();
  return report?.data?.find((r) => r.rowDataId && String(r.rowDataId) === String(rejectionRow.rowDataId)) || null;
};

/** Fill the identity columns of a Rework row (items) from its Rejection row (+ that row's report). */
const applyReworkIdentity = async (reworkHeaders, items, rejectionRow, reportRow) => {
  if (!rejectionRow) return false;
  const rep = reportRow === undefined ? await findReportRowForRejection(rejectionRow) : reportRow;
  return writeParentFields(items, reworkHeaders, REWORK_IDENTITY_FIELDS, reworkIdentity(rejectionRow.items, rep?.items));
};

/** After a Rejection row changes, push its identity values to its Rework row(s). */
const syncReworkIdentityFromRejection = async (rejectionRow, reportRow) => {
  if (!rejectionRow?._id) return;
  const reworkProcess = await Process.findOne({ processId: "MR/R/003A" });
  if (!reworkProcess) return;
  const linked = (reworkProcess.data || []).filter((r) => String(r.rowDataId) === String(rejectionRow._id));
  if (!linked.length) return;
  const rep = reportRow === undefined ? await findReportRowForRejection(rejectionRow) : reportRow;
  let changed = false;
  for (const r of linked) {
    if (await applyReworkIdentity(reworkProcess.headers, r.items, rejectionRow, rep)) changed = true;
  }
  if (changed) {
    reworkProcess.markModified("data");
    await reworkProcess.save();
  }
};

/** After a Production Report row is saved, refresh the Rework rows of its Rejection row(s). */
const syncReworkIdentityFromReport = async (reportRowDataId, reportItems) => {
  if (!reportRowDataId) return;
  const rejection = await Process.findOne({ processId: "MR/R/003" }).select("data").lean();
  const rejectRows = (rejection?.data || []).filter((r) => String(r.rowDataId) === String(reportRowDataId));
  for (const rj of rejectRows) await syncReworkIdentityFromRejection(rj, { items: reportItems });
};

exports.REWORK_IDENTITY_FIELDS = REWORK_IDENTITY_FIELDS;

exports.handleAddIntersection = async (process, items, rowDataId, userId) => {
  try {
    if (!Array.isArray(items))
      return { success: false, message: "Items must be an array" };

    // ---- MR/R/007 (Shift Schedule) — validate WEEK/FROM/TO; no linking ----
    if (process.processId === "MR/R/007") {
      return handleShiftScheduleItems(items);
    }

    // ---- DD/R/012 (NPD Proto Model) — ENQ NO / PART / FROM from the parent NPD row ----
    if (process.processId === "DD/R/012") {
      await applyProtoIdentity(process, items, rowDataId);
    }

    // ---- MR/R/002B (Break Hour) — report identity columns from the parent Production Report ----
    if (process.processId === "MR/R/002B") {
      await applyBreakIdentity(process, items, rowDataId);
    }

    // ---- MR/R/002A (Settings) — MACHINE / PART / OPT / PROGRAM from the parent Production Report ----
    if (process.processId === "MR/R/002A") {
      await applySettingsIdentity(process, items, rowDataId);
    }

    // ---- MR/R/003B (Action Taken) — MACHINE / PART / SHIFT / OPERATOR from the Rejection row ----
    if (process.processId === "MR/R/003B") {
      await applyActionIdentity(process, items, rowDataId);
    }

    // ---- MR/R/003B (Action Taken -> Rework) ----
    if (process.processId === "MR/R/003B") {
      const moveToItem = items.find((i) => i.key === "MOVE TO");

      if (moveToItem && moveToItem.value === "Rework") {
        const rejectionProcess = await Process.findOne({
          processId: "MR/R/003",
        });

        if (!rejectionProcess) {
          return {
            success: false,
            message: "Rejection Process (MR/R/003) not found",
            statusCode: 404,
          };
        }

        const rejectionRow = rejectionProcess.data.id(rowDataId);

        if (!rejectionRow) {
          return {
            success: false,
            message: `Row with ID ${rowDataId} not found in MR/R/003`,
            statusCode: 404,
          };
        }

        const partNo = rejectionRow.items.find(
          (i) => i.key === "PART NO",
        )?.value;
        const partName = rejectionRow.items.find(
          (i) => i.key === "PART NAME",
        )?.value;
        const problemDesc = rejectionRow.items.find(
          (i) => i.key === "PROBLEM DESCRIPTION",
        )?.value;
        const rejectStage = rejectionRow.items.find(
          (i) => i.key === "REJECT STAGE",
        )?.value;
        const rejectQty =
          rejectionRow.items.find((i) => i.key === "REJECT QTY")?.value || 0;

        const verifiedBy = items.find((i) => i.key === "VERIFIED BY")?.value;
        const status = items.find((i) => i.key === "ACTION PLAN STATUS")?.value;

        const reworkProcess = await Process.findOne({
          processId: "MR/R/003A",
        });

        if (!reworkProcess) {
          return {
            success: false,
            message: "Rework Process (MR/R/003A) not found",
            statusCode: 404,
          };
        }

        let reworkRow = {
          items: [
            { key: "PART NO", value: partNo, process: "value" },
            { key: "PART NAME", value: partName, process: "value" },
            {
              key: "PROBLEM DESCRIPTION",
              value: problemDesc,
              process: "value",
            },
            { key: "REWORK QTY", value: rejectQty, process: "value" },
            { key: "REJECT STAGE", value: rejectStage, process: "value" },
            { key: "VERIFIED BY", value: verifiedBy, process: "value" },
            { key: "RR STATUS", value: "", process: "select" },
          ],
          rowDataId,
        };

        // Link internal process IDs safely
        reworkRow.items = await linkProcessIdItems(reworkRow.items);

        // DATE / SHIFT / MACHINE / START-END TIME / OPERATOR from the Rejection row and its report
        await applyReworkIdentity(reworkProcess.headers, reworkRow.items, rejectionRow);

        // Push row into rework process
        reworkProcess.data.push(reworkRow);
        reworkProcess.updatedBy = userId;
        await reworkProcess.save();

        // Log history
        await History.create({
          collectionName: "Process",
          documentId: reworkProcess._id,
          rowId: reworkProcess.data[reworkProcess.data.length - 1]._id,
          operation: "create",
          oldData: null,
          newData: reworkRow,
          changedBy: userId,
        });
      }
    }

    // ---- PR/R/003A → QA/R/003 ---- Procurement → Inward -> Inspection
    else if (process.processId === "PR/R/003A") {
      const inspectionProcess = await Process.findOne({
        processId: "QA/R/003",
      });
      const procurementProcess = await Process.findOne({
        processId: "PR/R/003",
      });

      if (!inspectionProcess)
        return {
          success: false,
          message: "Inspection Process (QA/R/003) not found",
          statusCode: 404,
        };
      if (!procurementProcess)
        return {
          success: false,
          message: "Procurement Process (PR/R/003) not found",
          statusCode: 404,
        };

      const procurementRow = procurementProcess.data.find(
        (row) => row._id.toString() === rowDataId?.toString(),
      );
      if (!procurementRow)
        return {
          success: false,
          message: "Procurement row not found",
          statusCode: 404,
        };

      const isMoving = items.find(
        (i) => i.key === "QC QUALITY INSPECTION",
      )?.value;
      if (isMoving !== "Move to Inspection") return { success: true };

      const newInwardRowId = new mongoose.Types.ObjectId();

      const inspectionRow = {
        items: buildIncomingInspectionItems(procurementRow, items),
        rowDataId: newInwardRowId.toString(),
      };

      inspectionRow.items = await linkProcessIdItems(inspectionRow.items);
      inspectionProcess.data.push(inspectionRow);
      inspectionProcess.updatedBy = userId;
      await inspectionProcess.save();

      return { success: true, newRowId: newInwardRowId };
    }

    // ---- MR/R/001 → PR/R/003 ---- Production Plan → Procurement Register
    else if (process.processId === "MR/R/001") {
      const procurementRegisterProcess = await Process.findOne({
        processId: "PR/R/003",
      });
      const itemListProcess = await Process.findOne({ processId: "PR/R/002" });
      const vendorListProcess = await Process.findOne({
        processId: "PR/R/004",
      });
      const BOM = await Process.findOne({ processId: "DD/R/002" });
      const Products = await Process.findOne({ processId: "DD/R/002A" });

      if (!procurementRegisterProcess)
        return {
          success: false,
          message: "Procurement Register (PR/R/003) not found",
          statusCode: 404,
        };
      if (!BOM)
        return {
          success: false,
          message: "BOM (DD/R/002) not found",
          statusCode: 404,
        };
      if (!Products)
        return {
          success: false,
          message: "Products (DD/R/002A) not found",
          statusCode: 404,
        };

      const MoveItem = items.find((i) => i.key === "RM")?.value;
      if (MoveItem !== "Planning_holded") return { success: true };

      const planNo = items.find((i) => i.key === "PLAN NO")?.value;
      const date = items.find((i) => i.key === "DATE")?.value;
      const partNo = items.find((i) => i.key === "PART-NO")?.value;
      const partName = items.find((i) => i.key === "PART-NAME")?.value;
      const type = items.find((i) => i.key === "TYPE")?.value;
      const material = items.find((i) => i.key === "MATERIAL")?.value;
      const planQty = parseFloat(
        items.find((i) => i.key === "PLAN QTY")?.value || 0,
      );

      const bomDict = Object.fromEntries(
        BOM.data.map((b) => [b._id.toString(), b]),
      );
      const matchingProducts = Products.data.filter((productRow) => {
        const p = Object.fromEntries(
          productRow.items.map((i) => [i.key, i.value]),
        );
        return (
          p["PART NO"] === partNo &&
          p["PART NAME"] === partName &&
          p["TYPE"] === type &&
          p["MATERIAL"] === material
        );
      });

      for (const productRow of matchingProducts) {
        const detailingIds =
          productRow.items.find((i) => i.key === "DETAILING PRODUCT")?.value ||
          [];
        for (const bomId of detailingIds) {
          const bomRow = bomDict[bomId.toString()];
          if (!bomRow) continue;

          const b = Object.fromEntries(
            bomRow.items.map((i) => [i.key, i.value]),
          );
          const totalQty = parseFloat(b["QTY"] || 0) * planQty;

          const inputItemCode = b["ITEM CODE"];
          const matchRow = itemListProcess.data.find((itemRow) => {
            const rowItemCode = itemRow.items
              .find((i) => i.key === "ITEM CODE")
              ?.value?.trim();
            return rowItemCode === inputItemCode;
          });

          let procurementRegisterRow = {
            items: [
              { key: "DATE", value: date, process: "date" },
              { key: "PL NO", value: planNo },
              { key: "PART NO", value: partNo },
              // Sub part comes from the BOM row (DD/R/002 SUB PARTS) of this product
              { key: "SUB PART NAME", value: b["SUB PARTS"] || "" },
              { key: "TYPE", value: type },
              {
                key: "ITEM CATEGORY",
                value:
                  matchRow.items.find((i) => i.key === "ITEM CATEGORY")
                    ?.value || "",
              },
              { key: "ITEM CODE", value: b["ITEM CODE"] },
              { key: "ITEM NAME", value: b["ITEM-NAME"] },
              { key: "GRADE", value: b["GRADE"] },
              { key: "QTY", value: totalQty.toString() },
              { key: "PENDING QTY", value: totalQty.toString() },
              { key: "UNITS", value: b["UNITS"] },
              { key: "VENDOR NAME", value: "" },
              { key: "VALUE", value: "" },
              { key: "PO NO", value: "" },
              { key: "LEAD TIME", value: "" },
              { key: "INWARD", value: "PR/R/003A", process: "processId" },
              { key: "PR STATUS", value: "PENDING" },
            ],
            rowDataId,
          };

          procurementRegisterRow.items = await linkProcessIdItems(
            procurementRegisterRow.items,
          );
          procurementRegisterProcess.data.push(procurementRegisterRow);
        }
      }

      procurementRegisterProcess.updatedBy = userId;
      await procurementRegisterProcess.save();
    }

    // ---- DD/R/002 ---- Product Code Generation

    // ---- PR/R/002 → ST/R/006 ---- Item List → Stock Data
    else if (process.processId === "PR/R/002") {
      const stockDataProcess = await Process.findOne({ processId: "ST/R/006" });
      if (!stockDataProcess)
        return {
          success: false,
          message: "Stock Data Process (ST/R/006) not found",
          statusCode: 404,
        };

      const itemName = items.find((i) => i.key === "ITEM NAME")?.value;
      const itemCode = items.find((i) => i.key === "ITEM CODE")?.value;
      const itemCategory = items.find((i) => i.key === "ITEM CATEGORY")?.value;

      const stockDataRow = {
        items: buildStockDataItems({
          itemCategory,
          itemCode,
          itemName,
        }),
        rowDataId,
      };

      stockDataProcess.data.push(stockDataRow);
      stockDataProcess.updatedBy = userId;
      await stockDataProcess.save();
    }

    // ---- MR/R/006 → ST/R/005 ---- Dispatch -> Store Register ----
    else if (process.processId === "MR/R/006") {
      const storeRegisterProcess = await Process.findOne({
        processId: "ST/R/005",
      });
      const productsProcess = await Process.findOne({ processId: "DD/R/002A" });
      const stockDataProcess = await Process.findOne({ processId: "ST/R/006" });
      const itemListProcess = await Process.findOne({ processId: "PR/R/002" });
      const bomProcess = await Process.findOne({ processId: "DD/R/002" });

      if (
        !storeRegisterProcess ||
        !itemListProcess ||
        !productsProcess ||
        !bomProcess ||
        !stockDataProcess
      )
        return {
          success: false,
          message:
            "Required processes (ST/R/005, PR/R/002, DD/R/002A, DD/R/002, ST/R/006) not found",
          statusCode: 404,
        };

      const inputCode = (
        items.find((i) => i.key === "PART-NO") ||
        items.find((i) => i.key === "PART NO")
      )?.value;
      const quantityValue = items.find((i) => i.key === "QTY")?.value;
      const quantity = parseFloat(quantityValue || 0);
      const date = items.find((i) => i.key === "DATE")?.value;
      const dcNo = items.find((i) => i.key === "DC NO")?.value;

      // The same PART NO can exist as several Products (e.g. CPX18 WV / CPX18-0 WOV, MALE / FEMALE):
      // when the dispatch row has TYPE / PART-NAME, match on them too so the right BOM is booked
      // out of stock; rows without them fall back to the PART NO match used before.
      const norm = (v) => String(v ?? "").replace(/\s+/g, " ").trim().toUpperCase();
      const inputType = norm(items.find((i) => i.key === "TYPE")?.value);
      const inputPartName = norm(
        (items.find((i) => i.key === "PART-NAME") || items.find((i) => i.key === "PART NAME"))?.value,
      );
      const productMap = (productRow) =>
        Object.fromEntries(productRow.items.map((i) => [i.key, i.value]));
      const samePartNo = productsProcess.data.filter(
        (productRow) => productMap(productRow)["PART NO"] === inputCode,
      );
      const matchedProductRow =
        samePartNo.find((productRow) => {
          const p = productMap(productRow);
          return (
            (!inputType || norm(p["TYPE"]) === inputType) &&
            (!inputPartName || norm(p["PART NAME"]) === inputPartName)
          );
        }) || samePartNo[0];

      if (!matchedProductRow)
        return {
          success: false,
          message: "Product not found in Products Process (DD/R/002A)",
          statusCode: 404,
        };

      // 1. Process "IN" for the Finished Good
      const matchedRow = itemListProcess.data.find((itemRow) => {
        const rowItemCode = itemRow.items.find(
          (i) => i.key === "ITEM CODE",
        )?.value;
        return rowItemCode === inputCode;
      });

      if (matchedRow) {
        const itemName = matchedRow.items.find(
          (i) => i.key === "ITEM NAME",
        )?.value;
        const itemCode = matchedRow.items.find(
          (i) => i.key === "ITEM CODE",
        )?.value;
        const itemCategory = matchedRow.items.find(
          (i) => i.key === "ITEM CATEGORY",
        )?.value;

        const storeRegisterRow = {
          items: [
            { key: "DATE", value: date, process: "value" },
            { key: "IN / OUT", value: "IN", process: "value" },
            {
              key: "ITEM CATEGORY",
              value: itemCategory || "",
              process: "value",
            },
            { key: "ITEM CODE", value: itemCode || "", process: "value" },
            { key: "ITEM NAME", value: itemName || "", process: "value" },
            { key: "VENDOR / CUSTOMER", value: "In House", process: "value" },
            { key: "QTY", value: quantityValue, process: "value" },
            { key: "DOC &REPORT NO", value: dcNo, process: "value" },
          ],
          rowDataId,
        };

        storeRegisterProcess.data.push(storeRegisterRow);

        // Update Stock for Finished Good (IN)
        let stockRow = stockDataProcess.data.find(
          (r) => r.items.find((i) => i.key === "ITEM CODE")?.value === itemCode,
        );

        if (stockRow) {
          const inItem = ensureStockItem(stockRow.items, "IN");
          const currentIn = parseFloat(inItem.value || 0) || 0;
          inItem.value = String(currentIn + quantity);
          recalculateStockDataItems(stockRow.items);
        } else {
          stockDataProcess.data.push({
            items: buildStockDataItems({
              itemCategory: itemCategory || "",
              itemCode: itemCode || "",
              itemName: itemName || "",
              inn: quantity,
            }),
            rowDataId,
          });
        }
      }

      // 2. Process "OUT" for BOM Components
      const detailingIds =
        matchedProductRow.items.find((i) => i.key === "DETAILING PRODUCT")
          ?.value || [];

      for (const bomId of detailingIds) {
        const bomRow = bomProcess.data.id(bomId);
        if (!bomRow) continue;

        const b = Object.fromEntries(bomRow.items.map((i) => [i.key, i.value]));
        const bomQty = parseFloat(b["QTY"] || 0);
        const totalOutQty = bomQty * quantity;

        const bomItemCode = b["ITEM CODE"];
        const bomItemName = b["ITEM-NAME"];

        const compItemRow = itemListProcess.data.find(
          (r) =>
            r.items.find((i) => i.key === "ITEM CODE")?.value === bomItemCode,
        );
        const bomItemCategory =
          compItemRow?.items.find((i) => i.key === "ITEM CATEGORY")?.value ||
          "";

        // Add to Store Register (OUT)
        storeRegisterProcess.data.push({
          items: [
            { key: "DATE", value: date, process: "value" },
            { key: "IN / OUT", value: "OUT", process: "value" },
            { key: "ITEM CATEGORY", value: bomItemCategory, process: "value" },
            { key: "ITEM CODE", value: bomItemCode, process: "value" },
            { key: "ITEM NAME", value: bomItemName, process: "value" },
            { key: "VENDOR / CUSTOMER", value: "In House", process: "value" },
            { key: "QTY", value: totalOutQty.toString(), process: "value" },
            { key: "DOC &REPORT NO", value: dcNo, process: "value" },
          ],
          rowDataId,
        });

        // Update Stock for Component (OUT)
        let compStockRow = stockDataProcess.data.find(
          (r) =>
            r.items.find((i) => i.key === "ITEM CODE")?.value === bomItemCode,
        );

        if (compStockRow) {
          const outItem = ensureStockItem(compStockRow.items, "OUT");
          const currentOut = parseFloat(outItem.value || 0) || 0;
          outItem.value = String(currentOut + totalOutQty);
          recalculateStockDataItems(compStockRow.items);
        } else {
          stockDataProcess.data.push({
            items: buildStockDataItems({
              itemCategory: bomItemCategory,
              itemCode: bomItemCode,
              itemName: bomItemName,
              out: totalOutQty,
            }),
            rowDataId,
          });
        }
      }

      storeRegisterProcess.updatedBy = userId;
      stockDataProcess.updatedBy = userId;
      await storeRegisterProcess.save();
      await stockDataProcess.save();
    }
    
    else if (process.processId === "MS/R/006A") {
      const itemListProcess = await Process.findOne({
        processId: "PR/R/002",
      });
      const orderProcess = await Process.findOne({
        processId: "MS/R/006",
      });
      const storeRegisterProcess = await Process.findOne({
        processId: "ST/R/005",
      });
      const stockDataProcess = await Process.findOne({ processId: "ST/R/006" });
      if (
        !storeRegisterProcess ||
        !stockDataProcess ||
        !orderProcess ||
        !itemListProcess
      )
        return {
          success: false,
          message: "Required processes not found",
          statusCode: 404,
        };

      const quantityVal = items.find((i) => i.key === "DELIVERY QTY")?.value;
      const quantity = parseFloat(quantityVal || 0);

      const orderRow = orderProcess.data.find(
        (row) => row._id.toString() === rowDataId.toString(),
      );
      if (!orderRow)
        return {
          success: false,
          message: "No order row found",
          statusCode: 404,
        };

      const itemCodeRaw = orderRow.items.find(
        (item) => item.key === "PART NO" || item.key === "PART-NO",
      )?.value;
      const itemCode = String(itemCodeRaw ?? "").trim();
      const itemCodeUpper = itemCode.toUpperCase();

      if (!itemCode) {
        return {
          success: false,
          message: "Order PART NO is empty — cannot match stores Item List",
          statusCode: 400,
        };
      }

      // Prefer exact ITEM CODE match; fall back to trim + case-insensitive
      let itemListRow = itemListProcess.data.find((row) => {
        const code = row.items.find(
          (item) => item.key === "ITEM CODE" || item.key === "ITEM-CODE",
        )?.value;
        return String(code ?? "").trim() === itemCode;
      });
      if (!itemListRow) {
        itemListRow = itemListProcess.data.find((row) => {
          const code = row.items.find(
            (item) => item.key === "ITEM CODE" || item.key === "ITEM-CODE",
          )?.value;
          return String(code ?? "").trim().toUpperCase() === itemCodeUpper;
        });
      }

      // Soft miss: allow docket save without Item List / store-stock side effects
      if (!itemListRow) {
        return { success: true };
      }

      const itemName = itemListRow.items.find(
        (i) => i.key === "ITEM NAME",
      )?.value;
      const itemCategory = itemListRow.items.find(
        (i) => i.key === "ITEM CATEGORY",
      )?.value;
      const date = items.find((i) => i.key === "DELIVERY DATE")?.value;

      const storeRegisterRow = {
        items: [
          { key: "DATE", value: date, process: "value" },
          { key: "IN / OUT", value: "OUT", process: "value" },
          { key: "ITEM CATEGORY", value: itemCategory || "", process: "value" },
          { key: "ITEM CODE", value: itemCode || "", process: "value" },
          { key: "ITEM NAME", value: itemName || "", process: "value" },
          { key: "VENDOR / CUSTOMER", value: "Customer", process: "value" },
          { key: "QTY", value: quantityVal, process: "value" },
          { key: "DOC &REPORT NO", value: "MS/R/006A", process: "value" },
        ],
        rowDataId,
      };

      storeRegisterProcess.data.push(storeRegisterRow);
      storeRegisterProcess.updatedBy = userId;

      let stockRow = stockDataProcess.data.find((r) => {
        const code = r.items.find((i) => i.key === "ITEM CODE")?.value;
        return String(code ?? "").trim() === itemCode;
      });
      if (!stockRow) {
        stockRow = stockDataProcess.data.find((r) => {
          const code = r.items.find((i) => i.key === "ITEM CODE")?.value;
          return String(code ?? "").trim().toUpperCase() === itemCodeUpper;
        });
      }

      if (stockRow) {
        const outItem = ensureStockItem(stockRow.items, "OUT");
        const currentOut = parseFloat(outItem.value || 0) || 0;
        outItem.value = String(currentOut + quantity);
        recalculateStockDataItems(stockRow.items);
      } else {
        stockDataProcess.data.push({
          items: buildStockDataItems({
            itemCategory: itemCategory || "",
            itemCode: itemCode || "",
            itemName: itemName || "",
            out: quantity,
          }),
          rowDataId,
        });
      }
      stockDataProcess.updatedBy = userId;

      await storeRegisterProcess.save();
      await stockDataProcess.save();
    }

    // ---- MR/R/002A -> MR/R/002 (OEE Calculation) ----
    else if (process.processId === "MR/R/002A") {
      const breakHourProcess = await Process.findOne({
        processId: "MR/R/002B",
      });
      const productionReportProcess = await Process.findOne({
        processId: "MR/R/002",
      });
      if (!breakHourProcess || !productionReportProcess)
        return {
          success: false,
          message: "No production report or Break Process Found",
          statusCode: 404,
        };

      // find the matchrow of the production report by _id of the each data row with rowDataId we have now 69197d26a7e0a3fff476f0b2
      const productionReportRow = productionReportProcess.data.find(
        (row) => row._id.toString() === rowDataId.toString(),
      );

      // if (!productionReportRow) throw new Error("No production report row found");
      if (!productionReportRow)
        return {
          success: false,
          message: "No production report row found",
          statusCode: 404,
        };

      const start = toMinutes(
        productionReportRow.items.find((i) => i.key === "START TIME")?.value,
      );
      const endRaw = toMinutes(
        productionReportRow.items.find((i) => i.key === "END TIME")?.value,
      );
      const statusSetting = items.find((i) => i.key === "STATUS OF SETTINGS")?.value;

      const settingColor = productionReportRow.items.find(
        (i) => i.key === "SETTING",
      );

      const status = items.find((i) => i.key === "STATUS OF SETTINGS")?.value;

      if (status === "No") {
        settingColor.process = "blue";
      } else if (status === "Completed") {
        settingColor.process = "green";
      } else if (status === "Under Process") {
        settingColor.process = "orange";
      } else {
        settingColor.process = "yellow";
      }

      const end = endRaw < start ? endRaw + 1440 : endRaw;
      const totalTimeElapsed = end - start;

      const settings = items.find((i) => i.key === "SETTING TIME")?.value;
      const setupLoss = items.find((i) => i.key === "SET UP LOSS")?.value;

      // ---- calculate break minutes ----
      const breakValues = calculateBreaks(start, end, sceduledLoss);
      const breakMinutes = Object.values(breakValues).reduce((acc, val) => acc + val, 0);

      const workingTime = totalTimeElapsed - breakMinutes - Number(settings || 0);

      const planItem = productionReportRow.items.find((i) => i.key === "PLAN");
      const actualItem = productionReportRow.items.find(
        (i) => i.key === "ACTUAL",
      )?.value;
      const cycleTime = Number(productionReportRow.items.find(
        (i) => i.key === "CYCLE TIME",
      )?.value || 1);
      const reject = Number(
        productionReportRow.items.find((i) => i.key === "REJECT")?.value || 0,
      );
      const breakHour = productionReportRow.items.find(
        (i) => i.key === "BREAK HOUR",
      );
      const oeeItem = productionReportRow.items.find((i) => i.key === "OEE");

      const actualPlan = Math.floor(workingTime / cycleTime);

      let valueOfProcess =
        (actualPlan - Number(actualItem)) * cycleTime;
      
      let oeeCalculation = 0;
      if (statusSetting?.toLowerCase() === 'under process') {
        oeeCalculation = (Number(settings) / (totalTimeElapsed - breakMinutes)) * 100;
      } else if (actualPlan > 0 && workingTime > 0 && Number(actualItem) > 0) {
        oeeCalculation =
          (((Number(actualItem) / actualPlan) *
            ((Number(actualItem) - reject) / Number(actualItem)) *
            (workingTime - valueOfProcess)) /
            workingTime) *
          100;
      }

      if (!planItem)
        return {
          success: false,
          message: "PLAN field not found",
          statusCode: 404,
        };
      if (breakHour) breakHour.process = valueOfProcess.toString();
      planItem.value = actualPlan.toString();
      if (oeeItem) oeeItem.value = Math.floor(oeeCalculation).toString();

      productionReportProcess.markModified("data");
      productionReportProcess.updatedBy = userId;

      await productionReportProcess.save();

      // ---- BREAK VALUES ----
      // (reuse existing breakValues)

      // ---- FINAL ROW ----
      const asVal = (k) => breakValues[k] || 0;

      const newItems = [
        { key: "DRM", value: asVal("DRM").toString(), process: "value" },
        {
          key: "TEA BREAK",
          value: asVal("TEA").toString(),
          process: "value",
        },
        { key: "FOOD", value: asVal("FOOD").toString(), process: "value" },
        {
          key: "INSPECTION",
          value: asVal("INSPECTION").toString(),
          process: "value",
        },
        {
          key: "PRAYER",
          value: asVal("PRAYER").toString(),
          process: "value",
        },
        {
          key: "COMMUNICATION",
          value: asVal("COMMUNICATION").toString(),
          process: "value",
        },
        {
          key: "SETTINGS",
          value: settings.toString() || "",
          process: "value",
        },
        {
          key: "SETUP LOSS",
          value: setupLoss.toString() || "",
          process: "value",
        },
        ...[
          "TOOL CHANGE",
          "VERIFICATION",
          "LOAD/ UNLOAD LOSS",
          "DEFECTS/ REWORK",
          "BREAKDOWN",
          "MAINTENANCE",
          "NO POWER",
          "NO MAN POWER",
          "NO SCHEDULE",
          "NO MATERIAL",
          "NO DRAWING",
          "NPD",
        ].map((k) => ({ key: k, value: "0", process: "value" })),
      ];

      // Checking if already break Hour exists.
      const matchRowOfbreakHour = breakHourProcess.data.find(
        (row) =>
          row.rowDataId && row.rowDataId.toString() === rowDataId.toString(),
      );

      if (matchRowOfbreakHour) {
        matchRowOfbreakHour.items = newItems;
        matchRowOfbreakHour.updatedAt = new Date(); // Ensure updated time is set if schema supports it
      } else {
        const breakHourRow = {
          rowDataId,
          items: newItems,
        };
        breakHourProcess.data.push(breakHourRow);
      }

      breakHourProcess.updatedBy = userId;
      await breakHourProcess.save();
    }

    // ---- MS/R/005 -> MS/R/006 ---- Order List -> Quotation list
    else if (process.processId === "MS/R/005") {
      const orderListProcess = await Process.findOne({
        processId: "MS/R/006",
      });

      const isMoving = items.find((i) => i.key === "QL STATUS")?.value;

      if (!orderListProcess)
        return {
          success: false,
          message: "No order list process found",
          statusCode: 404,
        };

      if (isMoving === "ORDER_HOLDED") {  
        let orderListRow = {
          items: [
            {
              key: "DATE",
              value: items.find((i) => i.key === "DATE")?.value,
              process: "value",
            },
            {
              key: "QUOTE NO",
              value: items.find((i) => i.key === "QUOTATION NO")?.value,
              process: "value",
            },
            {
              key: "PART NO",
              value: items.find((i) => i.key === "PART-NO")?.value,
              process: "value",
            },
            {
              key: "PART NAME",
              value: items.find((i) => i.key === "PART-NAME")?.value,
              process: "value",
            },
            {
              key: "ENQ BY",
              value: items.find((i) => i.key === "ENQ BY")?.value,
              process: "value",
            },
            {
              key: "CUSTOMER NAME",
              value: items.find((i) => i.key === "CUSTOMER-NAME")?.value,
              process: "value",
            },
            {
              key: "LOCATION",
              value: items.find((i) => i.key === "LOCATION")?.value,
              process: "value",
            },
            {
              key: "DESCRIPTION",
              value: items.find((i) => i.key === "DESCRIPTION")?.value,
              process: "value",
            },
            {
              key: "QTY",
              value: items.find((i) => i.key === "QTY")?.value,
              process: "value",
            },
            {
              key: "PENDING QTY",
              value: items.find((i) => i.key === "QTY")?.value,
              process: "value",
            },
            {
              key: "UNITS",
              value: items.find((i) => i.key === "UNITS")?.value,
              process: "value",
            },
            {
              key: "VALUE",
              value: "",
              process: "value",
            },
            {
              key: "ORDER DATE",
              value: items.find((i) => i.key === "ORDER DATE")?.value,
              process: "value",
            },
            {
              key: "PO NO",
              value: items.find((i) => i.key === "PO NO")?.value,
              process: "value",
            },
            {
              key: "LEAD TIME",
              value: items.find((i) => i.key === "LEAD TIME")?.value,
              process: "value",
            },
            {
              key: "DOCKET",
              value: "MS/R/006A",
              process: "processId",
            },
            {
              key: "ORDER STATUS",
              value: "OPEN",
              process: "select",
            },
          ],
          rowDataId: rowDataId,
        };

        orderListRow.items = await linkProcessIdItems(orderListRow.items);

        orderListProcess.data.push(orderListRow);
        orderListProcess.updatedBy = userId;
        await orderListProcess.save();
      }
    } 
    
    else if (process.processId === "DD/R/012") {
      const NPDRegisterProcess = await Process.findOne({
        processId: "DD/R/010",
      });

      // if (!NPDRegisterProcess)
      //   return {
      //     success: false,
      //     message: "NPD Register Process not found",
      //     statusCode: 404,
      //   };

      // const correspondingItem = NPDRegisterProcess.data.find(
      //   (d) => d._id.toString() === rowDataId.toString(),
      // );

      // if (!correspondingItem)
      //   return {
      //     success: false,
      //     message: "Corresponding NPD row not found",
      //     statusCode: 404,
      //   };

      // const protoItem = correspondingItem.items.find((i) => i.key === "PROTO");
      // const validationItem = correspondingItem.items.find(
      //   (i) => i.key === "VALIDATION",
      // );
      // const masterPieceItem = correspondingItem.items.find(
      //   (i) => i.key === "MASTER PIECE",
      // );

      // if (!protoItem)
      //   return {
      //     success: false,
      //     message: "PROTO item not found",
      //     statusCode: 404,
      //   };

      // const hasPending = items.some((i) => i.value === "Pending");
      // const hasInProgress = items.some((i) => i.value === "In Progress");
      // const allCompleted =
      //   items.length > 0 && items.every((i) => i.value === "Completed");

      // const validationColor = items.find((i) => i.key === "VALIDATION");
      // const masterColor = items.find((i) => i.key === "MASTER PIECE");

      // if (validationItem) {
      //   if (validationColor?.value === "Pending") {
      //     validationItem.process = "red";
      //   } else if (validationColor?.value === "In Progress") {
      //     validationItem.process = "orange";
      //   } else if (validationColor?.value === "Completed") {
      //     validationItem.process = "green";
      //   } else {
      //     validationItem.process = "red";
      //   }
      // }

      // if (masterPieceItem) {
      //   if (masterColor?.value === "Pending") {
      //     masterPieceItem.process = "red";
      //   } else if (masterColor?.value === "In Progress") {
      //     masterPieceItem.process = "orange";
      //   } else if (masterColor?.value === "Completed") {
      //     masterPieceItem.process = "green";
      //   } else {
      //     masterPieceItem.process = "red";
      //   }
      // }

      // if (hasPending) {
      //   protoItem.process = "red";
      // } else if (hasInProgress) {
      //   protoItem.process = "orange";
      // } else if (allCompleted) {
      //   protoItem.process = "green";
      // } else {
      //   protoItem.process = "gray";
      // }

      // NPDRegisterProcess.markModified("data");
      // NPDRegisterProcess.updatedBy = userId;

      // await NPDRegisterProcess.save();
    }
    // Write one else of the Break hour creation.
    else if (process.processId === "MR/R/002B") {
      const productionReportProcess = await Process.findOne({
        processId: "MR/R/002",
      });

      if (!productionReportProcess) {
        return {
          success: false,
          message: "Production Report Process (MR/R/002) not found",
          statusCode: 404,
        };
      }

      const productionReportRow = productionReportProcess.data.find(
        (row) => row._id.toString() === rowDataId,
      );

      if (productionReportRow) {
        const start = toMinutes(
          productionReportRow.items.find((i) => i.key === "START TIME")?.value,
        );
        const endRaw = toMinutes(
          productionReportRow.items.find((i) => i.key === "END TIME")?.value,
        );

        if (start !== null && endRaw !== null) {
          const end = endRaw < start ? endRaw + 1440 : endRaw;

          // ---- BREAK VALUES ----
          const breakValues = calculateBreaks(start, end, sceduledLoss);

          const asVal = (k) => breakValues[k] || 0;

          // Update the current row (MR/R/002B row) with calculated values
          const updateItem = (key, val) => {
            const item = items.find((i) => i.key === key);
            if (item) item.value = val.toString();
          };

          updateItem("DRM", asVal("DRM"));
          updateItem("TEA BREAK", asVal("TEA"));
          updateItem("FOOD", asVal("FOOD"));
          updateItem("INSPECTION", asVal("INSPECTION"));
          updateItem("PRAYER", asVal("PRAYER"));
          updateItem("COMMUNICATION", asVal("COMMUNICATION"));
        }
      }
    } else if (process.processId === "MR/R/002") {
      const rejectionReportProcess = await Process.findOne({
        processId: "MR/R/003",
      });

      if (rejectionReportProcess) {
        const rejectQty = items.find((i) => i.key === "REJECT")?.value;

        if (Number(rejectQty) > 0) {
          const partNo =
            items.find((i) => i.key === "PART NO")?.value ||
            items.find((i) => i.key === "PART-NO")?.value ||
            "";
          const partName =
            items.find((i) => i.key === "PART NAME")?.value ||
            items.find((i) => i.key === "PART-NAME")?.value ||
            "";

          const date = items.find((i) => i.key === "DATE")?.value || "";
          const shift = items.find((i) => i.key === "SHIFT")?.value || "";
          const existingRejectRow = rejectionReportProcess.data.find(
            (r) =>
              r.rowDataId && r.rowDataId.toString() === rowDataId.toString(),
          );

          if (existingRejectRow) {
            const updateItem = (key, val) => {
              const item = existingRejectRow.items.find((i) => i.key === key);
              if (item) item.value = val;
            };

            updateItem("PART NO", partNo);
            updateItem("PART NAME", partName);
            updateItem("REJECT QTY", rejectQty.toString());
            // MACHINE NAME / OPERATED BY from the report — only where still empty (they're editable)
            fillRejectionFromReport(existingRejectRow.items, rejectionReportProcess.headers, items, {
              onlyIfEmpty: true,
            });

            rejectionReportProcess.markModified("data");
            // Its Action Taken rows show SHIFT / PART / MACHINE / OPERATOR from it
            await syncActionIdentityFromRejection(existingRejectRow._id, existingRejectRow.items);
          } else {
            const newRejectRow = {
              items: [
                {
                  key: "DATE",
                  value: date,
                  process: "value",
                },
                { key: "SHIFT", value: shift, process: "value" },
                { key: "STAGE", value: "", process: "value" },
                { key: "PART NO", value: partNo, process: "value" },
                { key: "PART NAME", value: partName, process: "value" },
                {
                  key: "PROBLEM DESCRIPTION",
                  value: "",
                  process: "value",
                },
                {
                  key: "REJECT QTY",
                  value: rejectQty.toString(),
                  process: "value",
                },
                {
                  key: "REJECT STAGE",
                  value: "Production",
                  process: "value",
                },
                { key: "INSPECT BY", value: "", process: "value" },
                {
                  key: "ACTION TAKEN",
                  value: "MR/R/003B",
                  process: "processId",
                },
              ],
              rowDataId,
            };

            newRejectRow.items = await linkProcessIdItems(newRejectRow.items);
            // MACHINE NAME / OPERATED BY from the Production Report
            fillRejectionFromReport(newRejectRow.items, rejectionReportProcess.headers, items);
            rejectionReportProcess.data.push(newRejectRow);
          }
          rejectionReportProcess.updatedBy = userId;
          await rejectionReportProcess.save();
        }
      }
    } else if (process.processId === "ST/R/005") {
      const stockDataProcess = await Process.findOne({ processId: "ST/R/006" });
      if (!stockDataProcess) {
        return {
          success: false,
          message: "Stock Data Process (ST/R/006) not found",
          statusCode: 404,
        };
      }

      const itemCategory = (items.find((i) => i.key === "ITEM CATEGORY")?.value || "").toString().trim();
      const itemCode = (items.find((i) => i.key === "ITEM CODE")?.value || "").toString().trim();
      const itemName = (items.find((i) => i.key === "ITEM NAME")?.value || "").toString().trim();
      const inOut = (items.find((i) => i.key === "IN / OUT" || i.key === "IN/OUT")?.value || "").toString().trim().toUpperCase();
      const qty = parseFloat(items.find((i) => i.key === "QTY")?.value || 0) || 0;

      if (!itemCode) return { success: true };

      let stockRow = stockDataProcess.data.find((r) => {
        const rCode = (r.items.find((i) => i.key.trim() === "ITEM CODE")?.value || "").toString().trim();
        const rCategory = (r.items.find((i) => i.key.trim() === "ITEM CATEGORY")?.value || "").toString().trim();
        if (itemCategory) {
          return rCode.toLowerCase() === itemCode.toLowerCase() && rCategory.toLowerCase() === itemCategory.toLowerCase();
        }
        return rCode.toLowerCase() === itemCode.toLowerCase();
      });

      if (!stockRow) {
        stockRow = stockDataProcess.data.find((r) => {
          const rCode = (r.items.find((i) => i.key.trim() === "ITEM CODE")?.value || "").toString().trim();
          return rCode.toLowerCase() === itemCode.toLowerCase();
        });
      }

      if (stockRow) {
        const inItem = ensureStockItem(stockRow.items, "IN");
        const outItem = ensureStockItem(stockRow.items, "OUT");

        let currentIn = parseFloat(inItem.value || 0) || 0;
        let currentOut = parseFloat(outItem.value || 0) || 0;

        if (inOut === "IN") {
          currentIn += qty;
          inItem.value = currentIn.toString();
        } else if (inOut === "OUT") {
          currentOut += qty;
          outItem.value = currentOut.toString();
        }

        recalculateStockDataItems(stockRow.items);
      } else {
        const initialIn = inOut === "IN" ? qty : 0;
        const initialOut = inOut === "OUT" ? qty : 0;

        stockDataProcess.data.push({
          items: buildStockDataItems({
            itemCategory,
            itemCode,
            itemName,
            inn: initialIn,
            out: initialOut,
          }),
          rowDataId,
        });
      }

      stockDataProcess.markModified("data");
      stockDataProcess.updatedBy = userId;
      await stockDataProcess.save();
    }

    return { success: true };
  } catch (error) {
    return {
      success: false,
      message: error.message,
      statusCode: error.statusCode || 500,
    };
  }
};

exports.handleUpdateIntersection = async (
  process,
  items,
  row,
  userId,
  rowId,
  previousItems,
) => {
  try {
    if (!Array.isArray(items))
      return { success: false, message: "Items must be an array" };

    // ---- MR/R/007 (Shift Schedule) — validate WEEK/FROM/TO; no linking ----
    if (process.processId === "MR/R/007") {
      return handleShiftScheduleItems(items);
    }

    // ---- DD/R/012 (NPD Proto Model) — ENQ NO / PART / FROM always follow the parent NPD row ----
    if (process.processId === "DD/R/012") {
      await applyProtoIdentity(process, items, row?.rowDataId);
    }

    // ---- MR/R/002B (Break Hour) — report identity columns always follow the Production Report ----
    if (process.processId === "MR/R/002B") {
      await applyBreakIdentity(process, items, row?.rowDataId);
    }

    // ---- MR/R/002A (Settings) — identity columns always follow the Production Report ----
    if (process.processId === "MR/R/002A") {
      await applySettingsIdentity(process, items, row?.rowDataId);
    }

    // ---- MR/R/003B (Action Taken) — identity always follows the Rejection row ----
    if (process.processId === "MR/R/003B") {
      await applyActionIdentity(process, items, row?.rowDataId);
    }

    // ---- MR/R/003 (Rejection Report) edited → its Action Taken rows follow ----
    if (process.processId === "MR/R/003") {
      await syncActionIdentityFromRejection(row?._id || rowId, items);
      // … and its Rework rows (DATE / SHIFT / MACHINE / OPERATOR; times from its Production Report)
      await syncReworkIdentityFromRejection({ _id: row?._id || rowId, rowDataId: row?.rowDataId, items });
    }

    // ---- MR/R/003B (Rework) ----
    if (process.processId === "MR/R/003B") {
      const moveToItem = items.find((i) => i.key === "MOVE TO");
      if (moveToItem && moveToItem.value === "Rework") {
        const rejectionReport = await Process.findOne({
          processId: "MR/R/003",
        });
        const reworkReport = await Process.findOne({ processId: "MR/R/003A" });

        if (rejectionReport && reworkReport) {
          const rejectionRow = rejectionReport.data.id(row.rowDataId);
          if (rejectionRow) {
            const partNo = rejectionRow.items.find(
              (i) => i.key === "PART NO",
            )?.value;
            const partName = rejectionRow.items.find(
              (i) => i.key === "PART NAME",
            )?.value;
            const problemDesc = rejectionRow.items.find(
              (i) => i.key === "PROBLEM DESCRIPTION",
            )?.value;
            const rejectStage = rejectionRow.items.find(
              (i) => i.key === "REJECT STAGE",
            )?.value;

            const existingReworkRow = reworkReport.data.find(
              (r) => r.rowDataId && r.rowDataId.toString() === row.rowDataId.toString()
            );

            if (existingReworkRow) {
              const updateItem = (key, val) => {
                const item = existingReworkRow.items.find((i) => i.key === key);
                if (item) item.value = val;
              };
              updateItem("PART NO", partNo || "");
              updateItem("PART NAME", partName || "");
              updateItem("PROBLEM DESCRIPTION", problemDesc || "");
              updateItem("REJECT STAGE", rejectStage || "");
              updateItem("VERIFIED BY", items.find((i) => i.key === "VERIFIED BY")?.value || "");
              await applyReworkIdentity(reworkReport.headers, existingReworkRow.items, rejectionRow);

              reworkReport.updatedBy = userId;
              reworkReport.markModified("data");
            } else {
              const reworkRow = {
                items: [
                  { key: "PART NO", value: partNo || "", process: "value" },
                  { key: "PART NAME", value: partName || "", process: "value" },
                  {
                    key: "PROBLEM DESCRIPTION",
                    value: problemDesc || "",
                    process: "value",
                  },
                  { key: "REWORK QTY", value: "0", process: "value" },
                  {
                    key: "REJECT STAGE",
                    value: rejectStage || "",
                    process: "value",
                  },
                  {
                    key: "VERIFIED BY",
                    value:
                      items.find((i) => i.key === "VERIFIED BY")?.value || "",
                    process: "value",
                  },
                  {
                    key: "RR STATUS",
                    value: "",
                    process: "select",
                  },
                ],
                rowDataId: row.rowDataId,
              };
              await applyReworkIdentity(reworkReport.headers, reworkRow.items, rejectionRow);

              reworkReport.data.push(reworkRow);
              reworkReport.updatedBy = userId;

              await History.create({
                collectionName: "Process",
                documentId: reworkReport._id,
                rowId: reworkReport.data[reworkReport.data.length - 1]._id,
                operation: "create",
                oldData: null,
                newData: reworkRow,
                changedBy: userId,
              });
            }
            // Previously never saved: editing Action Taken to MOVE TO = Rework created / updated nothing
            await reworkReport.save();
          }
        }
      }
    }

    // ---- MS/R/005 → MS/R/006 ----
    else if (process.processId === "MS/R/005") {
      const moveToItem = items.find((i) => i.key === "QL STATUS");
      if (moveToItem && moveToItem.value === "ORDER") {
        const orderListProcess = await Process.findOne({
          processId: "MS/R/006",
        });
        // const storeRegisterProcess = await Process.findOne({
        //   processId: "ST/R/005",
        // });
        // const stockDataProcess = await Process.findOne({
        //   processId: "ST/R/006",
        // });
        if (orderListProcess) {
          const existingOrderListRow = orderListProcess.data.find(
            (r) => r.rowDataId && r.rowDataId.toString() === rowId.toString()
          );

          if (existingOrderListRow) {
            const updateItem = (key, val) => {
              const item = existingOrderListRow.items.find((i) => i.key === key);
              if (item) item.value = val;
            };

            updateItem("DATE", items.find((i) => i.key === "DATE")?.value);
            updateItem("QUOTE NO", items.find((i) => i.key === "QUOTATION NO")?.value);
            updateItem("PART NO", items.find((i) => i.key === "PART-NO")?.value);
            updateItem("PART NAME", items.find((i) => i.key === "PART-NAME")?.value);
            updateItem("ENQ BY", items.find((i) => i.key === "ENQ BY")?.value);
            updateItem("CUSTOMER NAME", items.find((i) => i.key === "CUSTOMER-NAME")?.value);
            updateItem("LOCATION", items.find((i) => i.key === "LOCATION")?.value);
            updateItem("DESCRIPTION", items.find((i) => i.key === "DESCRIPTION")?.value);
            updateItem("QTY", items.find((i) => i.key === "QTY")?.value);
            updateItem("PENDING QTY", items.find((i) => i.key === "QTY")?.value);
            updateItem("UNITS", items.find((i) => i.key === "UNITS")?.value);
            updateItem("ORDER DATE", items.find((i) => i.key === "ORDER DATE")?.value);
            updateItem("PO NO", items.find((i) => i.key === "PO NO")?.value);
            updateItem("LEAD TIME", items.find((i) => i.key === "LEAD TIME")?.value);

            // New/blank order rows default to OPEN (do not clear CLOSED)
            const orderStatusItem = existingOrderListRow.items.find(
              (i) => i.key === "ORDER STATUS",
            );
            if (!orderStatusItem) {
              existingOrderListRow.items.push({
                key: "ORDER STATUS",
                value: "OPEN",
                process: "select",
              });
            } else if (!String(orderStatusItem.value || "").trim()) {
              orderStatusItem.value = "OPEN";
            }

            orderListProcess.updatedBy = userId;
            orderListProcess.markModified("data");
          } else {
            let orderListRow = {
              items: [
                {
                  key: "DATE",
                  value: items.find((i) => i.key === "DATE")?.value,
                  process: "value",
                },
                {
                  key: "QUOTE NO",
                  value: items.find((i) => i.key === "QUOTATION NO")?.value,
                  process: "value",
                },
                {
                  key: "PART NO",
                  value: items.find((i) => i.key === "PART-NO")?.value,
                  process: "value",
                },
                {
                  key: "PART NAME",
                  value: items.find((i) => i.key === "PART-NAME")?.value,
                  process: "value",
                },
                {
                  key: "ENQ BY",
                  value: items.find((i) => i.key === "ENQ BY")?.value,
                  process: "value",
                },
                {
                  key: "CUSTOMER NAME",
                  value: items.find((i) => i.key === "CUSTOMER-NAME")?.value,
                  process: "value",
                },
                {
                  key: "LOCATION",
                  value: items.find((i) => i.key === "LOCATION")?.value,
                  process: "value",
                },
                {
                  key: "DESCRIPTION",
                  value: items.find((i) => i.key === "DESCRIPTION")?.value,
                  process: "value",
                },
                {
                  key: "QTY",
                  value: items.find((i) => i.key === "QTY")?.value,
                  process: "value",
                },
                {
                  key: "PENDING QTY",
                  value: items.find((i) => i.key === "QTY")?.value,
                  process: "value",
                },
                {
                  key: "UNITS",
                  value: items.find((i) => i.key === "UNITS")?.value,
                  process: "value",
                },
                {
                  key: "VALUE",
                  value: "",
                  process: "value",
                },
                {
                  key: "ORDER DATE",
                  value: items.find((i) => i.key === "ORDER DATE")?.value,
                  process: "value",
                },
                {
                  key: "PO NO",
                  value: items.find((i) => i.key === "PO NO")?.value,
                  process: "value",
                },
                {
                  key: "LEAD TIME",
                  value: items.find((i) => i.key === "LEAD TIME")?.value,
                  process: "value",
                },
                {
                  key: "DOCKET",
                  value: "MS/R/006A",
                  process: "processId",
                },
                {
                  key: "ORDER STATUS",
                  value: "OPEN",
                  process: "select",
                },
              ],
              rowDataId: rowId,
            };

            orderListRow.items = await linkProcessIdItems(orderListRow.items);
            orderListProcess.data.push(orderListRow);
            orderListProcess.updatedBy = userId;
          }
        }

        // const matchedRow = storeRegisterProcess.data.find((itemRow) => {
        //   const rowItemCode = itemRow.items.find(
        //     (i) => i.key === "ITEM CODE",
        //   )?.value;
        //   return rowItemCode === items.find((i) => i.key === "PART NO")?.value;
        // });

        // if (!matchedRow || !storeRegisterProcess)
        //   return {
        //     success: false,
        //     message: "Item not found in Store Register Process (ST/R/005)",
        //     statusCode: 404,
        //   };

        // const storeRegisterRow = {
        //   items: [
        //     {
        //       key: "DATE",
        //       value: items.find((i) => i.key === "DATE")?.value,
        //       process: "value",
        //     },
        //     {
        //       key: "IN / OUT",
        //       value: "OUT",
        //       process: "value",
        //     },
        //     {
        //       key: "ITEM CATEGORY",
        //       value: matchedRow.items.find((i) => i.key === "ITEM CATEGORY")
        //         ?.value,
        //       process: "value",
        //     },
        //     {
        //       key: "ITEM CODE",
        //       value: matchedRow.items.find((i) => i.key === "ITEM CODE")?.value,
        //       process: "value",
        //     },
        //     {
        //       key: "ITEM NAME",
        //       value: matchedRow.items.find((i) => i.key === "ITEM NAME")?.value,
        //       process: "value",
        //     },
        //     {
        //       key: "VENDOR / CUSTOMER",
        //       value: matchedRow.items.find((i) => i.key === "VENDOR / CUSTOMER")
        //         ?.value,
        //       process: "value",
        //     },
        //     {
        //       key: "QTY",
        //       value: items.find((i) => i.key === "QTY")?.value,
        //       process: "value",
        //     },
        //     {
        //       key: "DOC &REPORT NO",
        //       value: items.find((i) => i.key === "DC NO")?.value,
        //       process: "value",
        //     },
        //   ],
        //   rowDataId: rowId,
        // };

        // storeRegisterProcess.data.push(storeRegisterRow);
        // storeRegisterProcess.updatedBy = userId;

        // if (stockDataProcess) {
        //   // 🧩 Use PART NO as the item code reference
        //   const itemCode = items.find((i) => i.key === "PART NO")?.value;
        //   const qty = Number(items.find((i) => i.key === "QTY")?.value || 0);

        //   if (!itemCode)
        //     return {
        //       success: false,
        //       message: "Item code not found",
        //       statusCode: 404,
        //     };

        //   // 🔍 Find existing stock entry for this item
        //   const existingStockRow = stockDataProcess.data.find(
        //     (r) =>
        //       r.items.find((i) => i.key === "ITEM CODE")?.value === itemCode,
        //   );

        //   if (existingStockRow) {
        //     // 🟠 Update existing stock entry (OUT operation)
        //     const inItem = existingStockRow.items.find((i) => i.key === "IN");
        //     const outItem = existingStockRow.items.find((i) => i.key === "OUT");
        //     const stockItem = existingStockRow.items.find(
        //       (i) => i.key === "STOCK",
        //     );

        //     const currentIn = Number(inItem?.value || 0);
        //     const currentOut = Number(outItem?.value || 0);

        //     const newOut = currentOut + qty;
        //     const newStock = currentIn - newOut; // stock decreases when OUT happens

        //     // Update values safely
        //     if (outItem) outItem.value = newOut.toString();
        //     if (stockItem) stockItem.value = newStock.toString();

        //     stockDataProcess.updatedBy = userId;
        //   } else {
        //     // 🆕 Create new stock entry (first-time OUT)
        //     const itemCategory =
        //       items.find((i) => i.key === "ITEM CATEGORY")?.value || "";
        //     const itemName =
        //       items.find((i) => i.key === "ITEM NAME")?.value || "";

        //     const newStock = 0 - qty; // negative or zero stock indicates outgoing only

        //     const newStockRow = {
        //       items: [
        //         { key: "ITEM CATEGORY", value: itemCategory, process: "value" },
        //         { key: "ITEM CODE", value: itemCode, process: "value" },
        //         { key: "ITEM NAME", value: itemName, process: "value" },
        //         { key: "IN", value: "0", process: "value" },
        //         { key: "OUT", value: qty.toString(), process: "value" },
        //         { key: "STOCK", value: newStock.toString(), process: "value" },
        //       ],
        //       rowDataId: row.rowDataId,
        //     };

        //     stockDataProcess.data.push(newStockRow);
        //     stockDataProcess.updatedBy = userId;
        //   }
        // }

        // SAVE ALL ONLY AT THE END
        if (orderListProcess) await orderListProcess.save();
        // await storeRegisterProcess.save();
        // if (stockDataProcess) await stockDataProcess.save();
      }
    }

    // ---- MR/R/001 → PR/R/003 (Production Plan → Procurement Register) ----
    else if (process.processId === "MR/R/001") {
      const procurementRegisterProcess = await Process.findOne({
        processId: "PR/R/003",
      });
      const itemListProcess = await Process.findOne({ processId: "PR/R/002" });
      const BOM = await Process.findOne({ processId: "DD/R/002" });
      const Products = await Process.findOne({ processId: "DD/R/002A" });

      if (
        !procurementRegisterProcess ||
        !BOM ||
        !Products ||
        !itemListProcess
      ) {
        return { success: true };
      }

      const MoveItem = items.find((i) => i.key === "RM")?.value;
      if (MoveItem !== "Planning") return { success: true };

      // Check if already in procurement by rowDataId (linking to the production plan row _id)
      const exists = procurementRegisterProcess.data.some(
        (r) => r.rowDataId?.toString() === rowId.toString(),
      );
      if (exists) return { success: true };

      const planNo = items.find((i) => i.key === "PLAN NO")?.value;
      const date = items.find((i) => i.key === "DATE")?.value;
      const partNo =
        items.find((i) => i.key === "PART-NO") ||
        items.find((i) => i.key === "PART NO");
      const partName =
        items.find((i) => i.key === "PART-NAME") ||
        items.find((i) => i.key === "PART NAME");
      const type = items.find((i) => i.key === "TYPE")?.value;
      const material = items.find((i) => i.key === "MATERIAL")?.value;
      const planQty = parseFloat(
        items.find((i) => i.key === "PLAN QTY")?.value || 0,
      );

      const bomDict = Object.fromEntries(
        BOM.data.map((b) => [b._id.toString(), b]),
      );
      const matchingProducts = Products.data.filter((productRow) => {
        const p = Object.fromEntries(
          productRow.items.map((i) => [i.key, i.value]),
        );
        return (
          p["PART NO"] === partNo?.value &&
          p["PART NAME"] === partName?.value &&
          p["TYPE"] === type &&
          p["MATERIAL"] === material
        );
      });

      for (const productRow of matchingProducts) {
        const detailingIds =
          productRow.items.find((i) => i.key === "DETAILING PRODUCT")?.value ||
          [];
        for (const bomId of detailingIds) {
          const bomRow = bomDict[bomId.toString()];
          if (!bomRow) continue;

          const b = Object.fromEntries(
            bomRow.items.map((i) => [i.key, i.value]),
          );
          const totalQty = parseFloat(b["QTY"] || 0) * planQty;

          const inputItemCode = b["ITEM CODE"];
          const matchRow = itemListProcess.data.find((itemRow) => {
            const rowItemCode = itemRow.items
              .find((i) => i.key === "ITEM CODE")
              ?.value?.trim();
            return rowItemCode === inputItemCode;
          });

          let procurementRegisterRow = {
            items: [
              { key: "DATE", value: date, process: "date" },
              { key: "PL NO", value: planNo },
              { key: "PART NO", value: partNo?.value || "" },
              // Sub part comes from the BOM row (DD/R/002 SUB PARTS) of this product
              { key: "SUB PART NAME", value: b["SUB PARTS"] || "" },
              { key: "TYPE", value: type },
              {
                key: "ITEM CATEGORY",
                value:
                  matchRow?.items.find((i) => i.key === "ITEM CATEGORY")
                    ?.value || "",
              },
              { key: "ITEM CODE", value: b["ITEM CODE"] },
              { key: "ITEM NAME", value: b["ITEM-NAME"] },
              { key: "GRADE", value: b["GRADE"] },
              { key: "QTY", value: totalQty.toString() },
              { key: "PENDING QTY", value: totalQty.toString() },
              { key: "UNITS", value: b["UNITS"] },
              { key: "VENDOR NAME", value: "" },
              { key: "VALUE", value: "" },
              { key: "PO NO", value: "" },
              { key: "LEAD TIME", value: "" },
              { key: "INWARD", value: "PR/R/003A", process: "processId" },
              { key: "PR STATUS", value: "PENDING" },
            ],
            rowDataId: rowId,
          };

          procurementRegisterRow.items = await linkProcessIdItems(
            procurementRegisterRow.items,
          );
          procurementRegisterProcess.data.push(procurementRegisterRow);
        }
      }

      procurementRegisterProcess.updatedBy = userId;
      await procurementRegisterProcess.save();
    }

    // ---- PR/R/003A → PR/R/003 (+ Incoming Inspection on Move to Inspection) ----
    else if (process.processId === "PR/R/003A") {
      // 1️⃣ Get Procurement Register process
      const procurementProcess = await Process.findOne({
        processId: "PR/R/003",
      });
      if (!procurementProcess) return { success: true };

      // 2️⃣ Filter inward rows linked to the current rowDataId (Procurement row _id)
      const matchRows = process.data.filter(
        (r) => r.rowDataId?.toString() === row.rowDataId?.toString(),
      );
      if (matchRows.length === 0) return { success: true };

      // 3️⃣ Sum DELIVERY QTY and DEFECT QTY from matchRows
      // Use updated items for the current row being edited
      let totalDeliveryQty = 0;
      let totalDefectQty = 0;

      matchRows.forEach((inRow) => {
        const isCurrent = inRow._id.toString() === rowId?.toString();
        const srcItems = isCurrent ? items : inRow.items;
        const delQty = Number(
          srcItems.find((i) => i.key === "QTY")?.value || 0,
        );
        const defQty = Number(
          srcItems.find((i) => i.key === "DEFECT QTY")?.value || 0,
        );
        totalDeliveryQty += delQty;
        totalDefectQty += defQty;
      });

      const netReceived = totalDeliveryQty - totalDefectQty;

      // 4️⃣ Find the corresponding procurement row and update PENDING QTY
      const prRow = procurementProcess.data.find(
        (r) => r._id.toString() === row.rowDataId?.toString(),
      );

      if (prRow) {
        const prQty = Number(prRow.items.find((i) => i.key === "QTY")?.value || 0);
        const pendingQty = prQty - netReceived;

        const prPendingQtyItem = prRow.items.find((i) => i.key === "PENDING QTY");
        if (prPendingQtyItem) {
          prPendingQtyItem.value = String(pendingQty);
        } else {
          prRow.items.push({
            key: "PENDING QTY",
            value: String(pendingQty),
            process: "value",
          });
        }
        
        procurementProcess.markModified("data");
        await procurementProcess.save();
      }

      // 5️⃣ Move to Inspection → create Incoming Inspection if missing
      const isMoving = items.find(
        (i) => i.key === "QC QUALITY INSPECTION",
      )?.value;
      if (isMoving === "Move to Inspection" && prRow) {
        const inspectionProcess = await Process.findOne({
          processId: "QA/R/003",
        });
        if (inspectionProcess) {
          const inwardId = row._id.toString();
          const exists = inspectionProcess.data.some(
            (r) => r.rowDataId?.toString() === inwardId,
          );
          if (!exists) {
            const inspectionRow = {
              items: buildIncomingInspectionItems(prRow, items),
              rowDataId: inwardId,
            };
            inspectionRow.items = await linkProcessIdItems(
              inspectionRow.items,
            );
            inspectionProcess.data.push(inspectionRow);
            inspectionProcess.updatedBy = userId;
            await inspectionProcess.save();
          }
        }
      }
    }

    // ---- PR/R/003A → QA/R/003 ---- Inward -> Incoming Inspection ---
    else if (process.processId === "QA/R/003") {
      const inwardProcess = await Process.findOne({ processId: "PR/R/003A" });
      const procurementProcess = await Process.findOne({ processId: "PR/R/003" });
      const storeRegisterProcess = await Process.findOne({
        processId: "ST/R/005",
      });
      const stockDataProcess = await Process.findOne({ processId: "ST/R/006" });

      if (!inwardProcess) return { success: true };
      const isMoving = items.find((i) => i.key === "INSPECTION-STATUS")?.value;

      if (isMoving === "Done") {
        const qualityInspectionProcess = await Process.findOne({
          processId: "QA/R/003A",
        });
        if (!qualityInspectionProcess) return { success: true };

        const matchQulaityInspection = qualityInspectionProcess.data.find(
          (r) => r.rowDataId === row._id.toString(),
        );
        if (!matchQulaityInspection) return { success: true };

        let currentInwardRow = inwardProcess.data.find(
          (r) => r._id.toString() === row.rowDataId.toString(),
        );

        const procumentMatchRow = procurementProcess.data.find(
          (r) => r._id.toString() === currentInwardRow?.rowDataId.toString(),
        );

        const inwardRow = {
          items: [
            {
              key: "INVOICE NO",
              value:
                currentInwardRow?.items.find((i) => i.key === "INVOICE NO")
                  ?.value || "",
              process: "value",
            },
            {
              key: "PO NO",
              value:
                currentInwardRow?.items.find((i) => i.key === "PO NO")
                  ?.value || "",
              process: "value",
            },
            {
              key: "VENDOR NAME",
              value:
                currentInwardRow?.items.find((i) => i.key === "VENDOR NAME")
                  ?.value || "",
              process: "value",
            },
            {
              key: "ITEM NAME",
              value:
                currentInwardRow?.items.find((i) => i.key === "ITEM NAME")
                  ?.value || "",
              process: "value",
            },
            {
              key: "DELIVERY DATE",
              value:
                currentInwardRow?.items.find((i) => i.key === "DELIVERY DATE")
                  ?.value || "",
              process: "value",
            },
            {
              key: "QTY",
              value:
                currentInwardRow?.items.find((i) => i.key === "QTY")?.value ||
                "",
              process: "value",
            },
            {
              key: "QC QUALITY INSPECTION",
              value: "Inspection Done",
              process: "value",
            },
            {
              key: "DEFECT QTY",
              value: matchQulaityInspection.items.find(
                (i) => i.key === "DEFECT QUANTITY",
              )?.value,
              process: "value",
            },
            {
              key: "VALUE",
              value: currentInwardRow.items.find(
                (i) => i.key === "VALUE",
              )?.value,
              process: "value",
            },
            {
              key: "CREDIT PERIOD",
              value: currentInwardRow.items.find(
                (i) => i.key === "CREDIT PERIOD",
              )?.value,
              process: "value",
            },
            {
              key: "PAYMENT",
              value:
                currentInwardRow?.items.find((i) => i.key === "PAYMENT")
                  ?.value || "",
              process: "select",
            },
          ],
          rowDataId: currentInwardRow.rowDataId,
        };
        inwardProcess.data.id(currentInwardRow._id).items = inwardRow.items;
        inwardProcess.updatedBy = userId;

        if (procumentMatchRow) {
          const netReceived = inwardProcess.data.reduce((sum, inRow) => {
            const isInspectionDone = inRow.items.find((i) => i.key === "QC QUALITY INSPECTION")?.value === "Inspection Done";
            if (
              inRow.rowDataId &&
              inRow.rowDataId.toString() === procumentMatchRow._id.toString() &&
              isInspectionDone
            ) {
              const qty = Number(
                inRow.items.find((i) => i.key === "QTY")?.value || 0,
              );
              const defect = Number(
                inRow.items.find((i) => i.key === "DEFECT QTY")?.value || 0,
              );
              return sum + (qty - defect);
            }
            return sum;
          }, 0);

          const procQty = Number(
            procumentMatchRow.items.find((i) => i.key === "QTY")?.value || 0,
          );
          const pendingQty = procQty - netReceived;

          const prPendingQtyItem = procumentMatchRow.items.find(
            (i) => i.key === "PENDING QTY",
          );
          if (prPendingQtyItem) {
            prPendingQtyItem.value = String(pendingQty);
          } else {
            procumentMatchRow.items.push({
              key: "PENDING QTY",
              value: String(pendingQty),
              process: "value",
            });
          }
          procurementProcess.markModified("data");
          await procurementProcess.save();
        }

        // Update Store Register
        let diffQty = 0;
        const newStoreQty =
          Number(items.find((i) => i.key === "QTY")?.value || 0) -
          Number(
            matchQulaityInspection?.items?.find((i) => i.key === "DEFECT QUANTITY")?.value || 0
          );

        if (storeRegisterProcess) {
          const existingStoreRegisterRow = storeRegisterProcess.data.find(
            (r) => r.rowDataId && r.rowDataId.toString() === row.rowDataId.toString()
          );

          if (existingStoreRegisterRow) {
            const prevStoreQty = Number(
              existingStoreRegisterRow.items.find((i) => i.key === "QTY")?.value || 0
            );
            diffQty = newStoreQty - prevStoreQty;

            const updateItem = (key, val) => {
              const item = existingStoreRegisterRow.items.find((i) => i.key === key);
              if (item) item.value = val;
            };

            updateItem("DATE", new Date().toISOString().split("T")[0]);
            updateItem(
              "ITEM CATEGORY",
              items.find((i) => i.key === "ITEM CATEGORY")?.value || ""
            );
            updateItem("ITEM CODE", items.find((i) => i.key === "ITEM CODE")?.value || "");
            updateItem("ITEM NAME", items.find((i) => i.key === "ITEM NAME")?.value || "");
            updateItem(
              "VENDOR / CUSTOMER",
              items.find((i) => i.key === "VENDOR NAME")?.value || ""
            );
            updateItem("QTY", newStoreQty.toString());
            updateItem(
              "DOC &REPORT NO",
              currentInwardRow?.items?.find((i) => i.key === "INVOICE NO")?.value || ""
            );

            storeRegisterProcess.updatedBy = userId;
            storeRegisterProcess.markModified("data");
          } else {
            diffQty = newStoreQty; // First time additions contribute the full quantity

            const storeRegisterRow = {
              items: [
                {
                  key: "DATE",
                  value: new Date().toISOString().split("T")[0],
                  process: "date",
                },
                { key: "IN / OUT", value: "IN", process: "value" },
                {
                  key: "ITEM CATEGORY",
                  value: items.find((i) => i.key === "ITEM CATEGORY")?.value || "",
                  process: "value",
                },
                {
                  key: "ITEM CODE",
                  value: items.find((i) => i.key === "ITEM CODE")?.value || "",
                  process: "value",
                },
                {
                  key: "ITEM NAME",
                  value: items.find((i) => i.key === "ITEM NAME")?.value || "",
                  process: "value",
                },
                {
                  key: "VENDOR / CUSTOMER",
                  value: items.find((i) => i.key === "VENDOR NAME")?.value || "",
                  process: "value",
                },
                {
                  key: "QTY",
                  value: newStoreQty.toString(),
                  process: "value",
                },
                {
                  key: "DOC &REPORT NO",
                  value:
                    currentInwardRow?.items?.find((i) => i.key === "INVOICE NO")?.value || "",
                  process: "value",
                },
              ],
              rowDataId: row.rowDataId,
            };

            storeRegisterProcess.data.push(storeRegisterRow);
            storeRegisterProcess.updatedBy = userId;
          }
        }

        if (stockDataProcess) {
          const itemCode = items.find((i) => i.key === "ITEM CODE")?.value;

          if (!itemCode) return { success: true };

          // Find if stock entry for this item already exists
          const existingStockRow = stockDataProcess.data.find(
            (r) => r.items.find((i) => i.key === "ITEM CODE")?.value === itemCode
          );

          if (existingStockRow) {
            // Update existing stock entry incrementally using the diffQty
            const inItem = ensureStockItem(existingStockRow.items, "IN");
            const currentIn = Number(inItem.value || 0) || 0;
            inItem.value = String(currentIn + diffQty);
            recalculateStockDataItems(existingStockRow.items);

            stockDataProcess.updatedBy = userId;
            stockDataProcess.markModified("data");
          } else {
            // Create new stock entry for this item
            const itemCategory =
              items.find((i) => i.key === "ITEM CATEGORY")?.value || "";
            const itemName = items.find((i) => i.key === "ITEM NAME")?.value || "";

            const newStockRow = {
              items: buildStockDataItems({
                itemCategory,
                itemCode,
                itemName,
                inn: newStoreQty,
              }),
              rowDataId: row.rowDataId,
            };

            stockDataProcess.data.push(newStockRow);
            stockDataProcess.updatedBy = userId;
          }
        }

        await inwardProcess.save();
        if (storeRegisterProcess) await storeRegisterProcess.save();
        if (stockDataProcess) await stockDataProcess.save();
      }
    }

    // ---- DD/R/010
    else if (process.processId === "DD/R/012") {
      const NPDRegisterProcess = await Process.findOne({
        processId: "DD/R/010",
      });

      if (!NPDRegisterProcess)
        return {
          success: false,
          message: "NPD Register Process not found",
          statusCode: 404,
        };

      const correspondingItem = NPDRegisterProcess.data.find(
        (d) => d._id.toString() === row.rowDataId.toString(),
      );

      if (!correspondingItem)
        return {
          success: false,
          message: "Corresponding NPD row not found",
          statusCode: 404,
        };

      const protoItem = correspondingItem.items.find((i) => i.key === "PROTO");
      const validationItem = correspondingItem.items.find(
        (i) => i.key === "VALIDATION",
      );
      const masterPieceItem = correspondingItem.items.find(
        (i) => i.key === "MASTER PIECE",
      );

      if (!protoItem)
        return {
          success: false,
          message: "PROTO item not found",
          statusCode: 404,
        };

      // Only process-step columns count (ENQ NO / PART / FROM are identity, not steps)
      const steps = protoStatusItems(items);
      const hasPending = steps.some((i) => i.value === "Pending");
      const hasInProgress = steps.some((i) => i.value === "In Progress");
      const allCompleted =
        steps.length > 0 && steps.every((i) => i.value === "Completed");

      const validationColor = items.find((i) => i.key === "VALIDATION");
      const masterColor = items.find((i) => i.key === "MASTER PIECE");

      if (validationItem) {
        if (validationColor.value === "Pending") {
          validationItem.process = "red";
        } else if (validationColor.value === "In Progress") {
          validationItem.process = "orange";
        } else if (validationColor.value === "Completed") {
          validationItem.process = "green";
        } else {
          validationItem.process = "red"; // fallback safety
        }
      }

      if (masterPieceItem) {
        if (masterColor.value === "Pending") {
          masterPieceItem.process = "red";
        } else if (masterColor.value === "In Progress") {
          masterPieceItem.process = "orange";
        } else if (masterColor.value === "Completed") {
          masterPieceItem.process = "green";
        } else {
          masterPieceItem.process = "red"; // fallback safety
        }
      }

      if (hasPending) {
        protoItem.process = "red";
      } else if (hasInProgress) {
        protoItem.process = "orange";
      } else if (allCompleted) {
        protoItem.process = "green";
      } else {
        protoItem.process = "gray"; // fallback safety
      }

      NPDRegisterProcess.markModified("data");
      NPDRegisterProcess.updatedBy = userId;

      await NPDRegisterProcess.save();
    }

    // ---- DD/R/010 (Register Edit) pulling status from DD/R/012
    else if (process.processId === "DD/R/010") {
      const d12Process = await Process.findOne({ processId: "DD/R/012" });
      if (d12Process) {
        const d12Row = d12Process.data.find(
          (r) => r.rowDataId && r.rowDataId.toString() === rowId.toString(),
        );
        if (d12Row) {
          // Keep the proto row's ENQ NO / PART / FROM in step with the edited NPD row
          writeProtoIdentity(d12Row.items, d12Process.headers, protoIdentityFromNpd(items));
          d12Process.markModified("data");
          await d12Process.save();

          const d12Items = d12Row.items;
          const d12Steps = protoStatusItems(d12Items);
          const protoItem = items.find((i) => i.key === "PROTO");
          const validationItem = items.find((i) => i.key === "VALIDATION");
          const masterPieceItem = items.find((i) => i.key === "MASTER PIECE");

          const hasPending = d12Steps.some((i) => i.value === "Pending");
          const hasInProgress = d12Steps.some((i) => i.value === "In Progress");
          const allCompleted =
            d12Steps.length > 0 &&
            d12Steps.every((i) => i.value === "Completed");

          const validationColor = d12Items.find((i) => i.key === "VALIDATION");
          const masterColor = d12Items.find((i) => i.key === "MASTER PIECE");

          if (validationItem) {
            if (validationColor?.value === "Pending")
              validationItem.process = "red";
            else if (validationColor?.value === "In Progress")
              validationItem.process = "orange";
            else if (validationColor?.value === "Completed")
              validationItem.process = "green";
            else validationItem.process = "red";
          }

          if (masterPieceItem) {
            if (masterColor?.value === "Pending")
              masterPieceItem.process = "red";
            else if (masterColor?.value === "In Progress")
              masterPieceItem.process = "orange";
            else if (masterColor?.value === "Completed")
              masterPieceItem.process = "green";
            else masterPieceItem.process = "red";
          }

          if (protoItem) {
            if (hasPending) protoItem.process = "red";
            else if (hasInProgress) protoItem.process = "orange";
            else if (allCompleted) protoItem.process = "green";
            else protoItem.process = "gray";
          }
        }
      }
    }

    //
    else if (process.processId === "MR/R/002A") {
      const rowDataId = row.rowDataId;
      const breakHourProcess = await Process.findOne({
        processId: "MR/R/002B",
      });
      const productionReportProcess = await Process.findOne({
        processId: "MR/R/002",
      });
      if (!breakHourProcess || !productionReportProcess)
        return {
          success: false,
          message: "No production report or Break Process Found",
          statusCode: 404,
        };
      const productionReportRow = productionReportProcess.data.find(
        (row) => row._id.toString() === rowDataId.toString(),
      );
      if (!productionReportRow)
        return {
          success: false,
          message: "No production report row found",
          statusCode: 404,
        };

      const start = toMinutes(
        productionReportRow.items.find((i) => i.key === "START TIME")?.value,
      );
      const endRaw = toMinutes(
        productionReportRow.items.find((i) => i.key === "END TIME")?.value,
      );

      const settingColor = productionReportRow.items.find(
        (i) => i.key === "SETTING",
      );
      // if (settingColor) settingColor.process = "green";

      const status = items.find((i) => i.key === "STATUS OF SETTINGS")?.value;

      if (status === "No") {
        settingColor.process = "blue";
      } else if (status === "Completed") {
        settingColor.process = "green";
      } else if (status === "Under Process") {
        settingColor.process = "orange";
      } else {
        settingColor.process = "yellow";
      }

      const end = endRaw < start ? endRaw + 1440 : endRaw;
      const totalTimeElapsed = end - start;
      const statusSetting = items.find((i) => i.key === "STATUS OF SETTINGS")?.value;

      const settings = items.find((i) => i.key === "SETTING TIME")?.value;
      const setupLoss = items.find((i) => i.key === "SET UP LOSS")?.value;

      // ---- calculate break minutes ----
      const breakValues = calculateBreaks(start, end, sceduledLoss);
      const breakMinutes = Object.values(breakValues).reduce((acc, val) => acc + val, 0);

      const workingTime = totalTimeElapsed - breakMinutes - Number(settings || 0);

      const planItem = productionReportRow.items.find((i) => i.key === "PLAN");
      const actualItem = productionReportRow.items.find(
        (i) => i.key === "ACTUAL",
      )?.value;
      const cycleTime = Number(productionReportRow.items.find(
        (i) => i.key === "CYCLE TIME",
      )?.value || 1);
      const reject = Number(
        productionReportRow.items.find((i) => i.key === "REJECT")?.value || 0,
      );
      const breakHour = productionReportRow.items.find(
        (i) => i.key === "BREAK HOUR",
      );
      const oeeItem = productionReportRow.items.find((i) => i.key === "OEE");

      const actualPlan = Math.floor(workingTime / cycleTime);

      let valueOfProcess =
        (actualPlan - Number(actualItem)) * cycleTime;
      
      let oeeCalculation = 0;
      if (statusSetting?.toLowerCase() === 'under process') {
        oeeCalculation = (Number(settings) / (totalTimeElapsed - breakMinutes)) * 100;
      } else if (actualPlan > 0 && workingTime > 0 && Number(actualItem) > 0) {
        oeeCalculation =
          (((Number(actualItem) / actualPlan) *
            ((Number(actualItem) - reject) / Number(actualItem)) *
            (workingTime - valueOfProcess)) /
            workingTime) *
          100;
      }

      if (!planItem)
        return {
          success: false,
          message: "PLAN field not found",
          statusCode: 404,
        };
      if (breakHour) breakHour.process = valueOfProcess.toString();
      planItem.value = actualPlan.toString();
      if (oeeItem) oeeItem.value = Math.floor(oeeCalculation).toString();

      productionReportProcess.markModified("data");
      productionReportProcess.updatedBy = userId;

      await productionReportProcess.save();

      // ---- BREAK VALUES ----
      // (reuse existing breakValues)

      // ---- FINAL ROW ----
      const asVal = (k) => breakValues[k] || 0;

      const breakHourRow = breakHourProcess.data.find(
        (r) => r.rowDataId && r.rowDataId.toString() === rowDataId.toString(),
      );

      if (breakHourRow) {
        const updateItem = (key, val) => {
          const item = breakHourRow.items.find((i) => i.key === key);
          if (item) item.value = val;
        };

        updateItem("DRM", asVal("DRM").toString());
        updateItem("TEA BREAK", asVal("TEA").toString());
        updateItem("FOOD", asVal("FOOD").toString());
        updateItem("INSPECTION", asVal("INSPECTION").toString());
        updateItem("PRAYER", asVal("PRAYER").toString());
        updateItem("COMMUNICATION", asVal("COMMUNICATION").toString());
        updateItem("SETTINGS", settings?.toString() || "");
        updateItem("SETUP LOSS", setupLoss?.toString() || "");

        breakHourProcess.markModified("data");
      } else {
        const newBreakHourRow = {
          rowDataId,
          items: [
            { key: "DRM", value: asVal("DRM").toString(), process: "value" },
            {
              key: "TEA BREAK",
              value: asVal("TEA").toString(),
              process: "value",
            },
            { key: "FOOD", value: asVal("FOOD").toString(), process: "value" },
            {
              key: "INSPECTION",
              value: asVal("INSPECTION").toString(),
              process: "value",
            },
            {
              key: "PRAYER",
              value: asVal("PRAYER").toString(),
              process: "value",
            },
            {
              key: "COMMUNICATION",
              value: asVal("COMMUNICATION").toString(),
              process: "value",
            },
            {
              key: "SETTINGS",
              value: settings?.toString() || "",
              process: "value",
            },
            {
              key: "SETUP LOSS",
              value: setupLoss?.toString() || "",
              process: "value",
            },
            ...[
              "TOOL CHANGE",
              "VERIFICATION",
              "LOAD/ UNLOAD LOSS",
              "DEFECTS/ REWORK",
              "BREAKDOWN",
              "MAINTENANCE",
              "NO POWER",
              "NO MAN POWER",
              "NO SCHEDULE",
              "NO MATERIAL",
              "NO DRAWING",
              "NPD",
            ].map((k) => ({ key: k, value: "0", process: "value" })),
          ],
        };
        breakHourProcess.data.push(newBreakHourRow);
      }

      breakHourProcess.updatedBy = userId;
      await breakHourProcess.save();
    } 
    
    else if (process.processId === "MR/R/002") {
      const rowDataId = row.rowDataId;
      const rejectionReportProcess = await Process.findOne({
        processId: "MR/R/003",
      });

      if (rejectionReportProcess) {
        const rejectQty = items.find((i) => i.key === "REJECT")?.value;

        if (Number(rejectQty) > 0) {
          const partNo =
            items.find((i) => i.key === "PART NO")?.value ||
            items.find((i) => i.key === "PART-NO")?.value ||
            "";
          const partName =
            items.find((i) => i.key === "PART NAME")?.value ||
            items.find((i) => i.key === "PART-NAME")?.value ||
            "";

          const date = items.find((i) => i.key === "DATE")?.value || "";
          const shift = items.find((i) => i.key === "SHIFT")?.value || "";

          const existingRejectRow = rejectionReportProcess.data.find(
            (r) => r.rowDataId && r.rowDataId.toString() === rowDataId,
          );

          if (existingRejectRow) {
            const updateItem = (key, val) => {
              const item = existingRejectRow.items.find((i) => i.key === key);
              if (item) item.value = val;
            };
            updateItem("DATE", date);
            updateItem("SHIFT", shift);
            updateItem("PART NO", partNo);
            updateItem("PART NAME", partName);
            updateItem("REJECT QTY", rejectQty.toString());
            // MACHINE NAME / OPERATED BY from the report — only where still empty (they're editable)
            fillRejectionFromReport(existingRejectRow.items, rejectionReportProcess.headers, items, {
              onlyIfEmpty: true,
            });

            rejectionReportProcess.markModified("data");
            // Its Action Taken rows show SHIFT / PART / MACHINE / OPERATOR from it
            await syncActionIdentityFromRejection(existingRejectRow._id, existingRejectRow.items);
          } else {
            const newRejectRow = {
              items: [
                {
                  key: "DATE",
                  value: date,
                  process: "value",
                },
                { key: "SHIFT", value: shift, process: "value" },
                { key: "STAGE", value: "", process: "value" },
                { key: "PART NO", value: partNo, process: "value" },
                { key: "PART NAME", value: partName, process: "value" },
                {
                  key: "PROBLEM DESCRIPTION",
                  value: "",
                  process: "value",
                },
                {
                  key: "REJECT QTY",
                  value: rejectQty.toString(),
                  process: "value",
                },
                {
                  key: "REJECT STAGE",
                  value: "Production",
                  process: "value",
                },
                { key: "INSPECT BY", value: "", process: "value" },
                {
                  key: "ACTION TAKEN",
                  value: "MR/R/003B",
                  process: "processId",
                },
              ],
              rowDataId,
            };

            newRejectRow.items = await linkProcessIdItems(newRejectRow.items);

            // MACHINE NAME / OPERATED BY from the Production Report
            fillRejectionFromReport(newRejectRow.items, rejectionReportProcess.headers, items);
            rejectionReportProcess.data.push(newRejectRow);
          }
          rejectionReportProcess.updatedBy = userId;
          await rejectionReportProcess.save();
        }
      }

      // Break Hour rows of this report show its DATE / SHIFT / TIMES / MACHINE / PART / PROGRAM
      await syncBreakIdentityFromReport(row?._id || rowId, items);
      // Settings rows show its MACHINE / PART / OPT / PROGRAM; Rework rows its START / END TIME
      await syncSettingsIdentityFromReport(row?._id || rowId, items);
      await syncReworkIdentityFromReport(row?.rowDataId, items);
    } else if (process.processId === "ST/R/005") {
      const stockDataProcess = await Process.findOne({ processId: "ST/R/006" });
      if (!stockDataProcess) {
        return {
          success: false,
          message: "Stock Data Process (ST/R/006) not found",
          statusCode: 404,
        };
      }

      const prevItems = Array.isArray(previousItems) ? previousItems : [];
      const prevItemCategory = (prevItems.find((i) => i.key === "ITEM CATEGORY")?.value || "").toString().trim();
      const prevItemCode = (prevItems.find((i) => i.key === "ITEM CODE")?.value || "").toString().trim();
      const prevInOut = (prevItems.find((i) => i.key === "IN / OUT" || i.key === "IN/OUT")?.value || "").toString().trim().toUpperCase();
      const prevQty = parseFloat(prevItems.find((i) => i.key === "QTY")?.value || 0) || 0;

      const newItemCategory = (items.find((i) => i.key === "ITEM CATEGORY")?.value || "").toString().trim();
      const newItemCode = (items.find((i) => i.key === "ITEM CODE")?.value || "").toString().trim();
      const newItemName = (items.find((i) => i.key === "ITEM NAME")?.value || "").toString().trim();
      const newInOut = (items.find((i) => i.key === "IN / OUT" || i.key === "IN/OUT")?.value || "").toString().trim().toUpperCase();
      const newQty = parseFloat(items.find((i) => i.key === "QTY")?.value || 0) || 0;

      const findStockRow = (code, category) => {
        if (!code) return null;
        let match = stockDataProcess.data.find((r) => {
          const rCode = (r.items.find((i) => i.key.trim() === "ITEM CODE")?.value || "").toString().trim();
          const rCategory = (r.items.find((i) => i.key.trim() === "ITEM CATEGORY")?.value || "").toString().trim();
          if (category) {
            return rCode.toLowerCase() === code.toLowerCase() && rCategory.toLowerCase() === category.toLowerCase();
          }
          return rCode.toLowerCase() === code.toLowerCase();
        });
        if (!match) {
          match = stockDataProcess.data.find((r) => {
            const rCode = (r.items.find((i) => i.key.trim() === "ITEM CODE")?.value || "").toString().trim();
            return rCode.toLowerCase() === code.toLowerCase();
          });
        }
        return match;
      };

      const isSameItem =
        prevItemCode &&
        newItemCode &&
        prevItemCode.toLowerCase() === newItemCode.toLowerCase() &&
        (!prevItemCategory || !newItemCategory || prevItemCategory.toLowerCase() === newItemCategory.toLowerCase());

      if (isSameItem) {
        let stockRow = findStockRow(newItemCode, newItemCategory);
        if (stockRow) {
          const inItem = ensureStockItem(stockRow.items, "IN");
          const outItem = ensureStockItem(stockRow.items, "OUT");

          let currentIn = parseFloat(inItem.value || 0) || 0;
          let currentOut = parseFloat(outItem.value || 0) || 0;

          // Revert previous contribution
          if (prevInOut === "IN") {
            currentIn -= prevQty;
          } else if (prevInOut === "OUT") {
            currentOut -= prevQty;
          }

          // Apply new contribution
          if (newInOut === "IN") {
            currentIn += newQty;
          } else if (newInOut === "OUT") {
            currentOut += newQty;
          }

          inItem.value = currentIn.toString();
          outItem.value = currentOut.toString();
          recalculateStockDataItems(stockRow.items);
        } else if (newItemCode) {
          const initialIn = newInOut === "IN" ? newQty : 0;
          const initialOut = newInOut === "OUT" ? newQty : 0;

          stockDataProcess.data.push({
            items: buildStockDataItems({
              itemCategory: newItemCategory,
              itemCode: newItemCode,
              itemName: newItemName,
              inn: initialIn,
              out: initialOut,
            }),
            rowDataId: row.rowDataId || rowId,
          });
        }
      } else {
        // Revert previous contribution from previous item's stock row
        if (prevItemCode) {
          let prevStockRow = findStockRow(prevItemCode, prevItemCategory);
          if (prevStockRow) {
            const inItem = ensureStockItem(prevStockRow.items, "IN");
            const outItem = ensureStockItem(prevStockRow.items, "OUT");

            let currentIn = parseFloat(inItem.value || 0) || 0;
            let currentOut = parseFloat(outItem.value || 0) || 0;

            if (prevInOut === "IN") {
              currentIn -= prevQty;
              inItem.value = currentIn.toString();
            } else if (prevInOut === "OUT") {
              currentOut -= prevQty;
              outItem.value = currentOut.toString();
            }
            recalculateStockDataItems(prevStockRow.items);
          }
        }

        // Apply new contribution to new item's stock row
        if (newItemCode) {
          let newStockRow = findStockRow(newItemCode, newItemCategory);
          if (newStockRow) {
            const inItem = ensureStockItem(newStockRow.items, "IN");
            const outItem = ensureStockItem(newStockRow.items, "OUT");

            let currentIn = parseFloat(inItem.value || 0) || 0;
            let currentOut = parseFloat(outItem.value || 0) || 0;

            if (newInOut === "IN") {
              currentIn += newQty;
              inItem.value = currentIn.toString();
            } else if (newInOut === "OUT") {
              currentOut += newQty;
              outItem.value = currentOut.toString();
            }
            recalculateStockDataItems(newStockRow.items);
          } else {
            const initialIn = newInOut === "IN" ? newQty : 0;
            const initialOut = newInOut === "OUT" ? newQty : 0;

            stockDataProcess.data.push({
              items: buildStockDataItems({
                itemCategory: newItemCategory,
                itemCode: newItemCode,
                itemName: newItemName,
                inn: initialIn,
                out: initialOut,
              }),
              rowDataId: row.rowDataId || rowId,
            });
          }
        }
      }

      stockDataProcess.markModified("data");
      stockDataProcess.updatedBy = userId;
      await stockDataProcess.save();
    } else if (process.processId === "ST/R/006") {
      // Direct Stock Data edit — recompute STOCK / FOLLOW UP from qty fields
      recalculateStockDataItems(items);
    } else {
      return { success: true };
    }

    return { success: true };
  } catch (error) {
    return {
      success: false,
      message: error.message,
      statusCode: error.statusCode || 500,
    };
  }
};

exports.handleDeleteIntersection = async (
  process,
  rowId,
  userId,
  currentRow,
) => {
  try {
    // Utility function to delete linked rows safely
    const deleteLinkedRows = async (targetProcessId, filterFn) => {
      const target = await Process.findOne({ processId: targetProcessId });
      if (!target) return;

      const rowsToDelete = target.data.filter(filterFn);
      target.data = target.data.filter((r) => !rowsToDelete.includes(r));
      target.updatedBy = userId;
      await target.save();
    };

    // ---- DD/R/001 → DD/R/002, DD/R/002A, DD/R/003, DD/R/004, DD/R/005, QA/R/009 ---- Product List.
    if (process.processId === "DD/R/001") {
      const targets = [
        "DD/R/002",
        "DD/R/002A",
        "DD/R/003",
        "DD/R/004",
        "DD/R/005",
        "QA/R/009",
      ];
      for (const id of targets)
        await deleteLinkedRows(id, (row) => row.rowDataId === rowId);
    }

    // ---- DD/R/002 → DD/R/012, DD/R/014, DD/R/008 ---- NPD Register
    else if (process.processId === "DD/R/010") {
      const targets = ["DD/R/012", "DD/R/014", "DD/R/008"];
      for (const id of targets)
        await deleteLinkedRows(id, (row) => row.rowDataId === rowId);
    }

    // ---- MR/R/002 → MR/R/002A, MR/R/002B ---- Production Report
    else if (process.processId === "MR/R/002") {
      const targets = ["MR/R/002A", "MR/R/002B"];
      for (const id of targets)
        await deleteLinkedRows(id, (row) => row.rowDataId === rowId);
    }

    else if (process.processId === "MR/R/002A") {
      const rowDataId = currentRow.rowDataId;
      const productionReportProcess = await Process.findOne({
        processId: "MR/R/002",
      });
      const breakHourProcess = await Process.findOne({
        processId: "MR/R/002B",
      });

      if (productionReportProcess && rowDataId) {
        const prodRow = productionReportProcess.data.find(
          (r) => r._id.toString() === rowDataId.toString(),
        );
        if (prodRow) {
          const start = toMinutes(
            prodRow.items.find((i) => i.key === "START TIME")?.value,
          );
          const endRaw = toMinutes(
            prodRow.items.find((i) => i.key === "END TIME")?.value,
          );
          const cycleTime = Number(
            prodRow.items.find((i) => i.key === "CYCLE TIME")?.value || 1,
          );
          const actual = Number(
            prodRow.items.find((i) => i.key === "ACTUAL")?.value || 0,
          );
          const reject = Number(
            prodRow.items.find((i) => i.key === "REJECT")?.value || 0,
          );
          const planItem = prodRow.items.find((i) => i.key === "PLAN");
          const breakHourItem = prodRow.items.find((i) => i.key === "BREAK HOUR");
          const oeeItem = prodRow.items.find((i) => i.key === "OEE");
          const settingColor = prodRow.items.find((i) => i.key === "SETTING");

          const end = endRaw < start ? endRaw + 1440 : endRaw;
          const elapsed = end - start;

          const breakValues = calculateBreaks(start, end, sceduledLoss);
          const breakMinutes = Object.values(breakValues).reduce(
            (acc, val) => acc + val,
            0,
          );

          const workingTime = elapsed - breakMinutes; // Settings is now 0
          const plan = Math.floor(workingTime / cycleTime);
          const lostTime = (plan - actual) * cycleTime;

          let OEE = 0;
          if (plan > 0 && actual > 0 && workingTime > 0) {
            OEE =
              (((actual / plan) *
                ((actual - reject) / actual) *
                (workingTime - lostTime)) /
                workingTime) *
              100;
          }

          if (planItem) planItem.value = plan.toString();
          if (breakHourItem) breakHourItem.process = lostTime.toString();
          if (oeeItem) oeeItem.value = Math.floor(OEE).toString();
          if (settingColor) settingColor.process = "blue"; // Reset to 'no settings'

          productionReportProcess.markModified("data");
          productionReportProcess.updatedBy = userId;
          await productionReportProcess.save();
        }
      }

      if (breakHourProcess && rowDataId) {
        const breakRow = breakHourProcess.data.find(
          (r) => r.rowDataId && r.rowDataId.toString() === rowDataId.toString(),
        );
        if (breakRow) {
          const settingsItem = breakRow.items.find((i) => i.key === "SETTINGS");
          const setupLossItem = breakRow.items.find(
            (i) => i.key === "SETUP LOSS",
          );
          if (settingsItem) settingsItem.value = "0";
          if (setupLossItem) setupLossItem.value = "0";

          breakHourProcess.markModified("data");
          breakHourProcess.updatedBy = userId;
          await breakHourProcess.save();
        }
      }
    }

    // ---- MR/R/003B → MR/R/003 ---- Rejection Report
    else if (process.processId === "MR/R/003") {
      await deleteLinkedRows("MR/R/003B", (row) => row.rowDataId === rowId);
    }

    // ---- MR/R/003A → QA/R/007A ---- Rework Report
    else if (process.processId === "MR/R/003A") {
      await deleteLinkedRows("QA/R/007A", (row) => row.rowDataId === rowId);
    }

    // ---- QA/R/003 → QA/R/003A ---- Incoming Inspection
    else if (process.processId === "QA/R/003") {
      await deleteLinkedRows("QA/R/003A", (row) => row.rowDataId === rowId);
    }

    // ---- QA/R/007 → QA/R/007A ---- Customer Complaint Register
    else if (process.processId === "QA/R/007") {
      await deleteLinkedRows("QA/R/007A", (row) => row.rowDataId === rowId);
    }

    // ---- QA/F/005 → QA/F/005A ---- Calibration Register
    else if (process.processId === "QA/F/005") {
      await deleteLinkedRows("QA/F/005A", (row) => row.rowDataId === rowId);
    }

    // ---- MR/R/005 → MR/R/005A ---- Improvement Status
    else if (process.processId === "MR/R/005") {
      await deleteLinkedRows("MR/R/005A", (row) => row.rowDataId === rowId);
    }

    // ---- MN/R/003 → QA/F/005A ---- Maintenance Report
    else if (process.processId === "MN/R/003") {
      await deleteLinkedRows("QA/F/005A", (row) => row.rowDataId === rowId);
    }

    // ---- PR/R/003 → MR/R/001 ---- Procurement Register X
    else if (process.processId === "PR/R/003") {
      await deleteLinkedRows("PR/R/003A", (row) => row.rowDataId === rowId);
      await deleteLinkedRows("MR/R/001", (row) => row.rowDataId === rowId);
    }

    // ---- PR/R/003A → QA/R/003 ----
    else if (process.processId === "PR/R/003A") {
      await deleteLinkedRows("QA/R/003", (row) => row.rowDataId === rowId);
    }

    // ---- MS/R/006 → MS/R/006A ----
    else if (process.processId === "MS/R/006") {
      await deleteLinkedRows("MS/R/006A", (row) => row.rowDataId === rowId);
    }

    // ---- MS/R/006A → MS/R/006 ----
    else if (process.processId === "MS/R/006A") {
      const orderProcess = await Process.findOne({ processId: "MS/R/006" });
      const sourceRowId = currentRow.rowDataId;
      if (orderProcess && sourceRowId) {
        const orderRow = orderProcess.data.find(
          (r) => r._id.toString() === sourceRowId.toString(),
        );
        if (orderRow) {
          // Sum remaining dockets (subtracting the one being deleted)
          let totalDeliveryQty = process.data.reduce((sum, r) => {
            if (
              r._id.toString() !== rowId.toString() &&
              r.rowDataId &&
              r.rowDataId.toString() === sourceRowId.toString()
            ) {
              const qty = r.items.find((item) => item.key === "DELIVERY QTY")?.value;
              return sum + Number(qty || 0);
            }
            return sum;
          }, 0);

          const orderQty = Number(
            orderRow.items.find((item) => item.key === "QTY")?.value || 0,
          );
          const pendingQty = orderQty - totalDeliveryQty;

          const orderPendingQtyItem = orderRow.items.find(
            (item) => item.key === "PENDING QTY",
          );
          if (orderPendingQtyItem) {
            orderPendingQtyItem.value = String(pendingQty);
          }
          orderProcess.markModified("data");
          await orderProcess.save();
        }
      }
    }

    // ---- ST/R/005 → ST/R/006 ---- Store Register -> Stock Data
    else if (process.processId === "ST/R/005") {
      const stockDataProcess = await Process.findOne({ processId: "ST/R/006" });
      if (stockDataProcess && currentRow && Array.isArray(currentRow.items)) {
        const itemCategory = (currentRow.items.find((i) => i.key === "ITEM CATEGORY")?.value || "").toString().trim();
        const itemCode = (currentRow.items.find((i) => i.key === "ITEM CODE")?.value || "").toString().trim();
        const inOut = (currentRow.items.find((i) => i.key === "IN / OUT" || i.key === "IN/OUT")?.value || "").toString().trim().toUpperCase();
        const qty = parseFloat(currentRow.items.find((i) => i.key === "QTY")?.value || 0) || 0;

        if (itemCode) {
          let stockRow = stockDataProcess.data.find((r) => {
            const rCode = (r.items.find((i) => i.key.trim() === "ITEM CODE")?.value || "").toString().trim();
            const rCategory = (r.items.find((i) => i.key.trim() === "ITEM CATEGORY")?.value || "").toString().trim();
            if (itemCategory) {
              return rCode.toLowerCase() === itemCode.toLowerCase() && rCategory.toLowerCase() === itemCategory.toLowerCase();
            }
            return rCode.toLowerCase() === itemCode.toLowerCase();
          });

          if (!stockRow) {
            stockRow = stockDataProcess.data.find((r) => {
              const rCode = (r.items.find((i) => i.key.trim() === "ITEM CODE")?.value || "").toString().trim();
              return rCode.toLowerCase() === itemCode.toLowerCase();
            });
          }

          if (stockRow) {
            const inItem = ensureStockItem(stockRow.items, "IN");
            const outItem = ensureStockItem(stockRow.items, "OUT");

            let currentIn = parseFloat(inItem.value || 0) || 0;
            let currentOut = parseFloat(outItem.value || 0) || 0;

            if (inOut === "IN") {
              currentIn -= qty;
              inItem.value = currentIn.toString();
            } else if (inOut === "OUT") {
              currentOut -= qty;
              outItem.value = currentOut.toString();
            }

            recalculateStockDataItems(stockRow.items);

            stockDataProcess.markModified("data");
            stockDataProcess.updatedBy = userId;
            await stockDataProcess.save();
          }
        }
      }
    }
    return { success: true };
  } catch (error) {
    return {
      success: false,
      message: error.message,
      statusCode: error.statusCode || 500,
    };
  }
};
