const mongoose = require("mongoose");
const Product = require("../models/product");
const SubCategory = require("../models/subCategory");

const ErrorHandler = require("../utils/errorHandler");
const catchAsyncErrors = require("../middleware/catchAsyncErrors");
const storage = require("../services/storage");

const MAX_IMAGES = 5;
const STOCK_VALUES = ["in stock", "out of stock"];

const STATUS_VALUES = ["waiting for order", "order confirm", "under progress", "supplied to customer"];
const SPEC_FIELDS = [
  "description", "series", "image", "portSize", "bodySize", "material", "standard",
  "operatingPressure", "pressureDrop", "ratedFlow", "sealingMaterial", "suggestedFlow", "temperature",
];

// "Waiting for order" (form) → "waiting for order" (schema); blank → unset
const normalizeStatus = (status) => {
  const s = String(status || "").trim().toLowerCase();
  return STATUS_VALUES.includes(s) ? s : undefined;
};

// Stock / delivery / rating from the form. A blank clears the value (null).
// Returns { values } or { error } when something is out of range.
const readShopFields = (body) => {
  const values = {};
  const isBlank = (v) => v === null || String(v).trim() === "";

  if (body.stockStatus !== undefined) {
    const s = String(body.stockStatus ?? "").trim().toLowerCase();
    if (s && !STOCK_VALUES.includes(s)) {
      return { error: new ErrorHandler("Stock must be In stock or Out of stock", 400) };
    }
    values.stockStatus = s || null;
  }
  if (body.deliveryDays !== undefined) {
    const n = isBlank(body.deliveryDays) ? null : Number(body.deliveryDays);
    if (n !== null && (!Number.isInteger(n) || n < 0)) {
      return { error: new ErrorHandler("Delivery must be a whole number of days", 400) };
    }
    values.deliveryDays = n;
  }
  if (body.rating !== undefined) {
    const n = isBlank(body.rating) ? null : Number(body.rating);
    if (n !== null && !(n >= 0 && n <= 5)) {
      return { error: new ErrorHandler("Rating must be between 0 and 5", 400) };
    }
    values.rating = n;
  }
  return { values };
};

// Keep only graph series that have data; values become numbers
const normalizeGraph = (graph) =>
  (Array.isArray(graph) ? graph : [])
    .map((series) => ({
      name: String(series?.name || "").trim() || "Series",
      data: (Array.isArray(series?.data) ? series.data : [])
        .map((v) => Number(v))
        .filter((v) => Number.isFinite(v)),
    }))
    .filter((series) => series.data.length > 0);

// The sub-category must exist and belong to the chosen category
const checkCategoryLink = async (category, subCategory) => {
  if (!mongoose.Types.ObjectId.isValid(category) || !mongoose.Types.ObjectId.isValid(subCategory)) {
    return new ErrorHandler("Please choose a valid category and sub-category", 400);
  }
  const sub = await SubCategory.findById(subCategory).lean();
  if (!sub) return new ErrorHandler("Sub-category not found", 404);
  if (String(sub.category) !== String(category)) {
    return new ErrorHandler("The sub-category does not belong to the chosen category", 400);
  }
  return null;
};

// GET /product/all?category=<id>&subCategory=<id>
exports.getAllProducts = catchAsyncErrors(async (req, res, next) => {
  const filter = {};
  if (req.query.category && mongoose.Types.ObjectId.isValid(req.query.category)) {
    filter.category = req.query.category;
  }
  if (req.query.subCategory && mongoose.Types.ObjectId.isValid(req.query.subCategory)) {
    filter.subCategory = req.query.subCategory;
  }
  const products = await Product.find(filter)
    .sort({ name: 1 })
    .populate("category", "name")
    .populate("subCategory", "name")
    .populate("updatedBy", "name email");

  res.status(200).json({
    success: true,
    count: products.length,
    data: products,
  });
});

exports.getProductById = catchAsyncErrors(async (req, res, next) => {
  const product = await Product.findById(req.params.id)
    .populate("category", "name")
    .populate("subCategory", "name")
    .populate("updatedBy", "name email");

  if (!product) {
    return next(new ErrorHandler("Product not found", 404));
  }
  res.status(200).json({
    success: true,
    data: product,
  });
});

exports.createProduct = catchAsyncErrors(async (req, res, next) => {
  const { name, partNo, category, subCategory } = req.body;

  // Only Name, Part No and the category placement are required; specs can be filled in later
  if (!String(name || "").trim() || !String(partNo || "").trim()) {
    return next(new ErrorHandler("Please enter the product Name and Part No", 400));
  }
  if (!category || !subCategory) {
    return next(new ErrorHandler("Please choose where the product belongs (category and sub-category)", 400));
  }
  const linkError = await checkCategoryLink(category, subCategory);
  if (linkError) return next(linkError);

  const shop = readShopFields(req.body);
  if (shop.error) return next(shop.error);

  const data = {
    name: String(name).trim(),
    partNo: String(partNo).trim(),
    category,
    subCategory,
    status: normalizeStatus(req.body.status),
    graph: normalizeGraph(req.body.graph),
    updatedBy: req.user._id,
  };
  // Blank values are left unset on a new product
  Object.entries(shop.values).forEach(([k, v]) => {
    if (v !== null) data[k] = v;
  });
  SPEC_FIELDS.forEach((k) => {
    if (req.body[k] !== undefined && req.body[k] !== null && String(req.body[k]).trim() !== "") {
      data[k] = req.body[k];
    }
  });

  const product = await Product.create(data);

  // Populate details before sending response
  await product.populate([
    { path: "category", select: "name" },
    { path: "subCategory", select: "name" },
    { path: "updatedBy", select: "name email" },
  ]);

  res.status(201).json({
    success: true,
    data: product,
  });
});

exports.updateProduct = catchAsyncErrors(async (req, res, next) => {
  const updates = {
    ...req.body,
    updatedBy: req.user._id, // <-- store user
    updatedAt: Date.now(), // <-- refresh timestamp
  };
  if (updates.name !== undefined && !String(updates.name).trim()) {
    return next(new ErrorHandler("Product Name cannot be empty", 400));
  }
  if (updates.partNo !== undefined && !String(updates.partNo).trim()) {
    return next(new ErrorHandler("Product Part No cannot be empty", 400));
  }
  if (updates.status !== undefined) updates.status = normalizeStatus(updates.status);
  if (updates.graph !== undefined) updates.graph = normalizeGraph(updates.graph);
  const shop = readShopFields(req.body);
  if (shop.error) return next(shop.error);
  Object.assign(updates, shop.values);
  // `images` here can only remove / reorder saved photos; new ones go through addProductImages
  if (updates.images !== undefined) {
    const saved = await Product.findById(req.params.id).select("image images").lean();
    if (!saved) return next(new ErrorHandler("Product not found", 404));
    const known = new Set([...(saved.images || []), saved.image].filter(Boolean));
    updates.images = (Array.isArray(updates.images) ? updates.images : []).filter((url) => known.has(url));
    updates.image = ""; // the old single photo now lives in `images`
  }
  // Moving a product: both ids must be given and must match
  if (updates.category !== undefined || updates.subCategory !== undefined) {
    const current = await Product.findById(req.params.id).lean();
    if (!current) return next(new ErrorHandler("Product not found", 404));
    const linkError = await checkCategoryLink(
      updates.category ?? current.category,
      updates.subCategory ?? current.subCategory,
    );
    if (linkError) return next(linkError);
  }

  const product = await Product.findByIdAndUpdate(req.params.id, updates, {
    new: true,
  })
    .populate("category", "name")
    .populate("subCategory", "name")
    .populate("updatedBy", "name email");

  if (!product) {
    return next(new ErrorHandler("Product not found", 404));
  }

  res.status(200).json({
    success: true,
    data: product,
  });
});

// POST /product/images/:id — multipart, field "images" (adds to the saved photos)
exports.addProductImages = catchAsyncErrors(async (req, res, next) => {
  const files = req.files || [];
  if (!files.length) return next(new ErrorHandler("Please choose at least one image", 400));
  if (files.some((f) => !String(f.mimetype).startsWith("image/"))) {
    return next(new ErrorHandler("Product photos must be JPG or PNG images", 400));
  }

  const product = await Product.findById(req.params.id);
  if (!product) return next(new ErrorHandler("Product not found", 404));
  if ((product.images || []).length + files.length > MAX_IMAGES) {
    return next(new ErrorHandler(`A product can have up to ${MAX_IMAGES} images`, 400));
  }

  for (const file of files) {
    product.images.push(await storage.saveFile(file));
  }
  product.updatedBy = req.user._id;
  product.updatedAt = Date.now();
  await product.save();
  await product.populate([
    { path: "category", select: "name" },
    { path: "subCategory", select: "name" },
    { path: "updatedBy", select: "name email" },
  ]);

  res.status(200).json({ success: true, data: product });
});

exports.MAX_IMAGES = MAX_IMAGES;

exports.deleteProduct = catchAsyncErrors(async (req, res, next) => {
  const product = await Product.findByIdAndDelete(req.params.id);

  await Product.populate(product, { path: "updatedBy", select: "name email" });

  if (!product) {
    return next(new ErrorHandler("Product not found", 404));
  }

  res.status(200).json({
    success: true,
    data: product,
  });
});

exports.addGraphData = catchAsyncErrors(async (req, res, next) => {
  const { graph, graphAxis } = req.body;

  if (!graph || !Array.isArray(graph)) {
    return next(new ErrorHandler("Graph must be an array of objects", 400));
  }
  if (graphAxis) {
    const points = Math.max(0, ...graph.map((line) => line?.data?.length || 0));
    const flow = graphAxis.data;
    if (!Array.isArray(flow) || flow.length !== points || !flow.every(Number.isFinite)) {
      return next(new ErrorHandler("Every point on the graph needs a flow value", 400));
    }
  }

  const product = await Product.findByIdAndUpdate(
    req.params.id,
    {
      graph,
      updatedAt: Date.now(),
      updatedBy: req.user._id,
      // Never keep old flow values next to a new graph
      ...(graphAxis ? { graphAxis } : { $unset: { graphAxis: 1 } }),
    },
    { new: true, runValidators: true },
  ).populate("updatedBy", "name email");

  if (!product) {
    return next(new ErrorHandler("Product not found", 404));
  }

  res.status(200).json({
    success: true,
    message: "Graph data added successfully",
    data: product,
  });
});
