/**
 * Map serial sequence types to display prefixes.
 * Add new cases when introducing more serial-backed headers.
 */
const prefixForType = (type) => {
  switch (String(type || "").trim().toUpperCase()) {
    case "ENQUIRE_NUMBER":
      return "EQN";
    case "PO_NO":
      return "PO";
    case "PLAN_NO":
      return "PLN";
    default: {
      const err = new Error(`Unknown serial type: ${type}`);
      err.statusCode = 400;
      throw err;
    }
  }
};

const DEFAULT_PAD_LENGTH = 6;

const formatSerial = (prefix, number, padLength = DEFAULT_PAD_LENGTH) => {
  const pad = Math.max(1, Number(padLength) || DEFAULT_PAD_LENGTH);
  const n = Number(number) || 0;
  return `${prefix}${String(n).padStart(pad, "0")}`;
};

const SERIAL_DESCRIPTIONS = {
  ENQUIRE_NUMBER: "Quotation Enquiry Number",
  PO_NO: "Procurement Register PO Number",
  PLAN_NO: "Production Plan Number",
};

/**
 * Atomically issue the next serial for `type` (creates the counter on first use).
 * Returns { type, number, serial, prefix, padLength }.
 */
const allocateSerial = async (type) => {
  // Required lazily so scripts that only need prefixForType don't load the model
  const SerialNumber = require("../models/serialNumber");
  const t = String(type || "").trim().toUpperCase();
  const prefix = prefixForType(t);
  const doc = await SerialNumber.findOneAndUpdate(
    { type: t },
    {
      $inc: { lastNumber: 1 },
      $setOnInsert: {
        prefix,
        padLength: DEFAULT_PAD_LENGTH,
        description: SERIAL_DESCRIPTIONS[t] || "",
      },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  );
  return {
    type: t,
    number: doc.lastNumber,
    serial: formatSerial(doc.prefix || prefix, doc.lastNumber, doc.padLength),
    prefix: doc.prefix,
    padLength: doc.padLength,
  };
};

module.exports = {
  prefixForType,
  formatSerial,
  allocateSerial,
  SERIAL_DESCRIPTIONS,
  DEFAULT_PAD_LENGTH,
};
