/**
 * Columns whose values are uploaded files (images / PDFs).
 * One list for both the multer field config (routes/process.js) and the code that stores the
 * uploaded file on the row (controllers/processController.js) — they used to be two separate lists,
 * so files sent for FILE UPLOAD, SERVICE REPORT, T-REPORT … were received but never saved.
 * Keep in step with client/src/utils/ItemsData.json → ImageUploadArray.
 */
const UPLOAD_FIELDS = [
  "UPLOAD",
  "BEFORE",
  "AFTER",
  "CERTIFICATE",
  "ACTION REPORT",
  "NPD FORM",
  "EVALUATE",
  "IMAGE",
  "FILE UPLOAD",
  "CALIBRATION CERTIFICATE NO / DATE",
  "SERVICE REPORT",
  "T-REPORT",
  "MASTER PIECE UPLOAD",
  "REPORT ATTACHMENT",
  "REPORT",
];

/** multer .fields() config: one file per column */
const uploadFieldConfig = () => UPLOAD_FIELDS.map((name) => ({ name, maxCount: 1 }));

module.exports = { UPLOAD_FIELDS, uploadFieldConfig };
