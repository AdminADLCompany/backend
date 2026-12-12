/*
 * Order List (MS/R/006) → Store Register (ST/R/005) REQUEST entries → Stock Data (ST/R/006) REQUEST.
 *
 * Every Order List row with a PART NO has one Store Register row:
 *   DATE = order DATE, IN / OUT = REQUEST, ITEM CODE = PART NO,
 *   ITEM CATEGORY / ITEM NAME = Item List (PR/R/002) lookup by PART NO,
 *   VENDOR / CUSTOMER = CUSTOMER NAME, QTY = QTY, DOC &REPORT NO = PO NO.
 * The Store Register row is tagged with rowDataId = "MS/R/006:<order _id>".
 *
 * syncOrderStoreRequests() reconciles the whole list against the Store Register, so the same call
 * handles add, edit, delete and the one-off backfill. Stock Data REQUEST changes by the difference
 * between what each linked row contributed before and what it contributes now.
 * It runs after every save of the Order List document (see models/process.js).
 */
const mongoose = require("mongoose");

const ORDER_LINK_PREFIX = "MS/R/006:";
const STOCK_COLUMNS = ["IN", "OUT", "REQUEST"];
const STORE_KEYS = [
  "DATE",
  "IN / OUT",
  "ITEM CATEGORY",
  "ITEM CODE",
  "ITEM NAME",
  "VENDOR / CUSTOMER",
  "QTY",
  "DOC &REPORT NO",
];

const str = (v) => String(v ?? "").trim();
const num = (v) => parseFloat(v) || 0;
const valOf = (items, ...keys) => {
  for (const key of keys) {
    const item = (items || []).find((i) => str(i.key) === key);
    if (item) return item.value;
  }
  return undefined;
};

const orderLinkId = (orderId) => `${ORDER_LINK_PREFIX}${orderId}`;
const isOrderLinked = (row) => str(row?.rowDataId).startsWith(ORDER_LINK_PREFIX);

/** Stock Data row for an item: ITEM CODE + ITEM CATEGORY, else ITEM CODE alone (case-insensitive). */
function findStockRow(stockProcess, code, category) {
  const c = str(code).toLowerCase();
  if (!c) return null;
  const cat = str(category).toLowerCase();
  const codeOf = (r) => str(valOf(r.items, "ITEM CODE")).toLowerCase();
  const catOf = (r) => str(valOf(r.items, "ITEM CATEGORY")).toLowerCase();
  return (
    (cat && stockProcess.data.find((r) => codeOf(r) === c && catOf(r) === cat)) ||
    stockProcess.data.find((r) => codeOf(r) === c) ||
    null
  );
}

/**
 * Add `delta` to one IN / OUT / REQUEST column of an item's Stock Data row and recalculate.
 * Creates the stock row when it is missing and delta is positive. Returns true when changed.
 */
function adjustStockColumn(stockProcess, { column, code, category, name, delta, rowDataId = "" }) {
  const { ensureStockItem, recalculateStockDataItems, buildStockDataItems } = require("./intersections");
  if (!STOCK_COLUMNS.includes(column) || !str(code) || !delta) return false;
  const row = findStockRow(stockProcess, code, category);
  if (row) {
    const cell = ensureStockItem(row.items, column);
    cell.value = String(num(cell.value) + delta);
    recalculateStockDataItems(row.items);
    return true;
  }
  if (delta < 0) return false;
  stockProcess.data.push({
    items: buildStockDataItems({
      itemCategory: str(category),
      itemCode: str(code),
      itemName: str(name),
      inn: column === "IN" ? delta : 0,
      out: column === "OUT" ? delta : 0,
      request: column === "REQUEST" ? delta : 0,
    }),
    rowDataId,
  });
  return true;
}

/** What a Store Register row adds to Stock Data: column (IN/OUT/REQUEST), item and qty. */
function contributionOf(items) {
  return {
    column: str(valOf(items, "IN / OUT", "IN/OUT")).toUpperCase(),
    code: str(valOf(items, "ITEM CODE")),
    category: str(valOf(items, "ITEM CATEGORY")),
    name: str(valOf(items, "ITEM NAME")),
    qty: num(valOf(items, "QTY")),
  };
}

function itemListLookup(itemListRows) {
  const exact = new Map();
  const upper = new Map();
  for (const row of itemListRows || []) {
    const code = str(valOf(row.items, "ITEM CODE", "ITEM-CODE"));
    if (!code) continue;
    if (!exact.has(code)) exact.set(code, row);
    if (!upper.has(code.toUpperCase())) upper.set(code.toUpperCase(), row);
  }
  return (code) => exact.get(code) || upper.get(code.toUpperCase()) || null;
}

/** The Store Register cells an order row should have, or null when it has no PART NO. */
function desiredStoreValues(orderRow, lookupItem) {
  const partNo = str(valOf(orderRow.items, "PART NO", "PART-NO"));
  if (!partNo) return null;
  const listed = lookupItem(partNo);
  return {
    DATE: valOf(orderRow.items, "DATE") ?? "",
    "IN / OUT": "REQUEST",
    "ITEM CATEGORY": str(listed && valOf(listed.items, "ITEM CATEGORY")),
    "ITEM CODE": partNo,
    "ITEM NAME": str(
      (listed && valOf(listed.items, "ITEM NAME")) || valOf(orderRow.items, "PART NAME", "PART-NAME"),
    ),
    "VENDOR / CUSTOMER": str(valOf(orderRow.items, "CUSTOMER NAME", "CUSTOMER-NAME")),
    QTY: str(valOf(orderRow.items, "QTY")),
    "DOC &REPORT NO": str(valOf(orderRow.items, "PO NO")),
  };
}

/**
 * Reconcile Store Register REQUEST rows (and Stock Data REQUEST) with the Order List.
 * @param {object} [orderProcess] the MS/R/006 document (loaded when omitted)
 * @returns {{created:number, updated:number, removed:number}}
 */
async function syncOrderStoreRequests(orderProcess, userId) {
  const Process = mongoose.model("Process");
  const orders = orderProcess || (await Process.findOne({ processId: "MS/R/006" }));
  const result = { created: 0, updated: 0, removed: 0 };
  if (!orders) return result;

  const [store, stock] = await Promise.all([
    Process.findOne({ processId: "ST/R/005" }),
    Process.findOne({ processId: "ST/R/006" }),
  ]);
  if (!store || !stock) return result;

  const itemList = await Process.findOne({ processId: "PR/R/002" }).select("data").lean();
  const lookupItem = itemListLookup(itemList?.data);

  const desiredByLink = new Map();
  for (const order of orders.data || []) {
    const desired = desiredStoreValues(order, lookupItem);
    if (desired) desiredByLink.set(orderLinkId(order._id), desired);
  }

  let stockChanged = false;
  const revert = (items) => {
    const c = contributionOf(items);
    stockChanged = adjustStockColumn(stock, { ...c, delta: -c.qty }) || stockChanged;
  };
  const apply = (items) => {
    const c = contributionOf(items);
    stockChanged = adjustStockColumn(stock, { ...c, delta: c.qty }) || stockChanged;
  };

  // Update or remove existing linked rows (a second row for the same order counts as stale)
  const seen = new Set();
  const keep = [];
  for (const row of store.data) {
    if (!isOrderLinked(row)) {
      keep.push(row);
      continue;
    }
    const link = str(row.rowDataId);
    const desired = desiredByLink.get(link);
    if (!desired || seen.has(link)) {
      revert(row.items);
      result.removed += 1;
      continue;
    }
    seen.add(link);
    keep.push(row);
    const differs = STORE_KEYS.some((k) => str(valOf(row.items, k)) !== str(desired[k]));
    if (!differs) continue;
    revert(row.items);
    for (const key of STORE_KEYS) {
      const cell = row.items.find((i) => str(i.key) === key);
      if (cell) cell.value = desired[key];
      else row.items.push({ key, value: desired[key], process: "value" });
    }
    apply(row.items);
    row.updatedBy = userId || row.updatedBy;
    result.updated += 1;
  }
  if (result.removed) store.data = keep;

  // Create rows for orders that have none yet
  for (const [link, desired] of desiredByLink) {
    if (seen.has(link)) continue;
    const items = STORE_KEYS.map((key) => ({ key, value: desired[key], process: "value" }));
    store.data.push({ items, rowDataId: link, updatedBy: userId || undefined });
    apply(items);
    result.created += 1;
  }

  if (result.created || result.updated || result.removed) {
    store.markModified("data");
    if (userId) store.updatedBy = userId;
    await store.save();
  }
  if (stockChanged) {
    stock.markModified("data");
    if (userId) stock.updatedBy = userId;
    await stock.save();
  }
  return result;
}

module.exports = {
  ORDER_LINK_PREFIX,
  STOCK_COLUMNS,
  orderLinkId,
  isOrderLinked,
  findStockRow,
  adjustStockColumn,
  contributionOf,
  syncOrderStoreRequests,
};
