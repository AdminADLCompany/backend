const mongoose = require('mongoose');

const productSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true
    },
    description: {
        type: String
    },
    status: {
        type: String,
        enum: ['waiting for order', 'order confirm', 'under progress', 'supplied to customer']
    },
    category: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Category',
        required: true
    },
    subCategory: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'SubCategory',
        required: true
    },
    partNo: {
        type: String,
        required: true
    },
    series: {
        type: String
    },
    image: {
        type: String
    },
    // Photos shown in the product page slider (stored file paths, max 5)
    images: {
        type: [String],
        default: []
    },
    stockStatus: {
        type: String,
        enum: ['in stock', 'out of stock']
    },
    deliveryDays: {
        type: Number,
        min: 0
    },
    rating: {
        type: Number,
        min: 0,
        max: 5
    },
    portSize: {
        type: String
    },
    bodySize: {
        type: String
    },
    material: {
        type: String
    },
    standard: {
        type: String
    },
    operatingPressure: {
        type: String
    },
    pressureDrop: {
        type: String
    },
    ratedFlow: {
        type: String
    },
    sealingMaterial: {
        type: String
    },
    suggestedFlow: {
        type: String
    },
    temperature: {
        type: String
    },
    graph: {
        type: [
            {
                name: { type: String, required: true },
                data: [{ type: Number, required: true }]
            }
        ],
        default: []
    },
    // Bottom axis of the graph: one flow value per point. Missing on older graphs (points are numbered)
    graphAxis: {
        name: { type: String },
        data: { type: [Number], default: undefined }
    },
    updatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User"
    },
    updatedAt: {
        type: Date,
        default: Date.now
    }
});

const Product = mongoose.model('Product', productSchema);

module.exports = Product;