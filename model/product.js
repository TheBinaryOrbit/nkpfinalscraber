import mongoose from 'mongoose';


const productSchema = new mongoose.Schema({
    productName: { type: String, required: true },
    mainImageSrc : { type: String, required: true },
    hoverImageSrc : { type: String, required: true },
    productCategoryId: { type: String, required: true },
    productLink: { type: String, required: true },
    price: { type: String, required: true },
    specifications: { type: Array, default: [] },
    additionalInformation: { type: Array, default: [] },
    materials: { type: Array, default: [] },
    careInstructions: { type: Array, default: [] },
    detailImages: { type: Array, default: [] },
    nkProductId: { type: String },
    nkSku: { type: String },
    nkUploadStatus: { type: String, enum: ['pending', 'completed', 'failed'], default: 'pending' },
    nkUploadedAt: { type: Date },
    failedReason: { type: String },
    isAllImageUploaded: { type: Boolean, default: false },  
    nkUploadedImages : { type: Array, default: [] },
    nkFailedImages : { type: Array, default: [] } ,
    nkImageFailedCount : { type: Number, default: 0 }

}, { timestamps: true });

const Product = mongoose.model('Product', productSchema);

export default Product;