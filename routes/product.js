const express = require('express');
const router = express.Router();

const isAuthenticatedUser = require("../middleware/auth");
const isAdmin = require("../middleware/isAdmin");
const upload = require("../middleware/upload");

const {
    getAllProducts,
    getProductById,
    createProduct,
    updateProduct,
    deleteProduct,
    addGraphData,
    addProductImages,
    MAX_IMAGES
} = require('../controllers/productController');

router.route('/all').get(getAllProducts)
router.route('/create').post(isAuthenticatedUser, isAdmin, createProduct);
router.route('/:id').get(getProductById)
    .put(isAuthenticatedUser, isAdmin, updateProduct)
    .delete(isAuthenticatedUser, isAdmin, deleteProduct);
router.route('/images/:id').post(isAuthenticatedUser, isAdmin, upload.array('images', MAX_IMAGES), addProductImages);
router.route('/graph/:id').post(isAuthenticatedUser, isAdmin, addGraphData);

module.exports = router;