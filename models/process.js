const mongoose = require('mongoose');
const historyPlugin = require('../middleware/historyPlugin');

const keyValueSchema = new mongoose.Schema({
    key: { type: String, required: true },
    value: { type: mongoose.Schema.Types.Mixed, default: "" },
    process: { type: String, default: "" } // optional reference to another processId
}, { _id: false });

// Schema for each row in "data"
const rowSchema = new mongoose.Schema({
  items: { type: [keyValueSchema], required: true },    
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  },
  rowDataId: {
    type: 'String',
    default: ""
  }
}, { timestamps: true }); // each row gets its own _id and timestamps if you want

const processSchema = new mongoose.Schema({
    process: {
        type: String,
        required: true
    },
    processId: {
        type: String,
        required: true
    },
    headers: {
        type: [String],
        required: true
    },
    department: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Department',
        required: true
    },
    data: {
        type: [rowSchema]
    },
    updatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
    }
}, {
    timestamps: true
});


processSchema.plugin(historyPlugin, { collectionName: "Process" });

// Order List (MS/R/006): keep its Store Register REQUEST rows and Stock Data REQUEST in sync.
// Runs after every save of the order list (add, edit, delete, quotation → order, bulk insert).
processSchema.post('save', async function (doc) {
    if (doc.processId !== 'MS/R/006') return;
    try {
        const { syncOrderStoreRequests } = require('../utils/orderStoreRequest');
        await syncOrderStoreRequests(doc, doc.updatedBy);
    } catch (err) {
        console.error('Order List → Store Register sync failed:', err.message);
    }
});

module.exports = mongoose.model('Process', processSchema);