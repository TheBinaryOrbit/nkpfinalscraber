import config from '../config.js';
import { createProduct, uploadProductImage } from './nkProsalesClient.js';
import { downloadAllImages, cleanupImages } from './imageProcessor.js';
import { buildTags } from './tagBuilder.js';
import { buildDescription } from './descriptionBuilder.js';
import Product from '../model/product.js';

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Strips currency symbols/commas from a scraped price string and returns a
 * plain digit string, e.g. "₹29,490" -> "29490". Returns '' if unparsable.
 */
export function parsePriceToString(priceStr) {
    if (!priceStr) return '';
    const digits = String(priceStr).replace(/[^0-9]/g, '');
    return digits || '';
}

/**
 * Finds a warranty value inside specifications/additionalInformation, if present
 */
export function findWarranty(product) {
    const pools = [...(product.specifications || []), ...(product.additionalInformation || [])];
    const match = pools.find(e => e && e.label && /warranty/i.test(e.label));
    return match ? match.value : '';
}

/**
 * Generates a pseudo-random 7-digit SKU. Not checked for uniqueness against
 * the server - collisions are extremely unlikely but not impossible.
 */
export function generateSku() {
    return Math.floor(1000000 + Math.random() * 9000000);
}

export function buildProductPayload(product) {
    const { fixedFields } = config.nkprosales;

    const priceSource = product.price;
    const priceValue = parsePriceToString(priceSource);

    const { tagsJson, convertTags } = buildTags({
        specifications: product.specifications,
        additionalInformation: product.additionalInformation,
        materials: product.materials
    });

    const description = buildDescription({
        specifications: product.specifications,
        additionalInformation: product.additionalInformation,
        materials: product.materials,
        careInstructions: product.careInstructions,
        sourceLink: product.productLink,
    });

    return {
        name: product.productName,
        sku: generateSku(),
        product_category_id: product.productCategoryId,
        buying_price: priceValue,
        selling_price: priceValue,

        barcode_id: fixedFields.barcode_id,
        product_brand_id: fixedFields.product_brand_id,
        unit_id: fixedFields.unit_id,
        tax_id: fixedFields.tax_id,
        status: fixedFields.status,
        can_purchasable: fixedFields.can_purchasable,
        show_stock_out: fixedFields.show_stock_out,
        refundable: fixedFields.refundable,
        maximum_purchase_quantity: fixedFields.maximum_purchase_quantity,
        low_stock_quantity_warning: fixedFields.low_stock_quantity_warning,

        weight: '',
        warranty: findWarranty(product),
        tags: tagsJson,
        convertTags,
        description
    };
}

/**
 * Full pipeline for one product: create on nkprosales.com, download + convert
 * + upload every image. Mutates and returns the passed-in `product` (a
 * mongoose document or plain object) with nk* fields set - caller is
 * responsible for saving it.
 *
 * @param {Object} product - product doc with productName, oldPrice/finalPrice,
 *   detailImages (or images), specifications, additionalInformation, materials, careInstructions
 * @param {Object} [options]
 * @param {Function} [options.onProgress] - optional (message) => void for logging
 */
export async function uploadProduct(product, options = {}) {
    const { onProgress = () => {} } = options;
    const { requestDelay } = config.nkprosales;


    console.log(`Starting upload for product: ${product.productName} (${product.productLink})`);

    const imageUrls = product.detailImages && product.detailImages.length
        ? product.detailImages
        : (product.images || []);

    try {
        // Step 1: create the product
        const payload = buildProductPayload(product);
        onProgress(`Creating product "${product.productName}" on nkprosales.com...`);
        const created = await createProduct(payload);

        console.log(`Product created with ID: ${created.id}, SKU: ${created.sku}`);
        product.nkProductId = created.id;
        product.nkSku = String(created.sku);
        product.nkUploadStatus = 'completed';

        await Product.updateOne({ _id: product._id }, product); // Save the product with nkProductId and nkSku

        
    
        if (imageUrls.length === 0) {
            product.nkUploadStatus = 'completed';
            product.nkUploadedAt = new Date();
            onProgress('  (no images to upload)');
            return product;
        }

        // Step 2: download + normalize (webp -> jpg) every image
        onProgress(`  Downloading ${imageUrls.length} image(s)...`);
        const downloaded = await downloadAllImages(imageUrls, `product-${created.id}`);

        // Step 3: upload each image to the product
        const failedImagesRecords = [];
        const uploadedImageRecords = [];
        for (const { url, filePath } of downloaded) {
            try {
                await uploadProductImage(created.id, filePath);
                uploadedImageRecords.push({ sourceUrl: url, uploaded: true });
                onProgress(`  ✓ Uploaded image: ${url}`);
            } catch (error) {
                failedImagesRecords.push({ sourceUrl: url, uploaded: false });
                onProgress(`  ✗ Failed to upload image (${url}): ${error.message}`);
            }
            await delay(requestDelay);
        }

        cleanupImages(downloaded);

        product.nkUploadedImages = uploadedImageRecords;
        product.nkFailedImages = failedImagesRecords;

        if (failedImagesRecords.length == 0) {
            product.isAllImageUploaded = true;
        }else{
            product.nkImageFailedCount = failedImagesRecords.length;
        }

        await Product.updateOne({ _id: product._id }, product); // Save the product with image upload results

        onProgress(`  Image upload completed. Success: ${uploadedImageRecords.length}, Failed: ${failedImagesRecords.length}`);

        product.nkUploadedAt = new Date();

        return product;
    } catch (error) {
        product.nkUploadStatus = 'failed';
        product.failedReason = error.message;
        onProgress(`  ✗ Failed: ${error.message}`);
        await Product.updateOne({ _id: product._id }, product); // Save the product with failed status
        return product;
    }
}
