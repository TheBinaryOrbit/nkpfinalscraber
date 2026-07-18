import productData from './data/links-example.json' with { type: 'json' };
import puppeteer from 'puppeteer';
import config from './config.js';
import { uploadProduct } from './uploaders/productUploader.js';
import { connectDB, disconnectDB } from './dtatabase/dbconfig.js';
import { extractProductDetails } from './scraber/productdetails.js';
import Product from './model/product.js';

await connectDB();

const main = async () => {
    try {

        const productData = await Product.find({ nkUploadStatus: { $ne: 'completed' } });
        console.log(`Found ${productData.length} products to process.`);

        for (const product of productData) {

            console.log('Processing product:', product.productName, product.productLink);

            if (!product.productLink || !product.productName || !product.price || !product.mainImageSrc || !product.hoverImageSrc) {
                console.warn(`Warning: Product "${product.productName}" is missing required fields. Skipping upload.`);
                product.nkUploadStatus = 'failed';
                product.failedReason = 'Missing required fields';
                await Product.updateOne({ _id: product._id }, product);
                continue; // Skip to the next product
            }

            const extractedDetails = await extractProductDetails(product.productLink);

            product.specifications = extractedDetails.specifications;
            product.additionalInformation = extractedDetails.additionalInformation;
            product.materials = extractedDetails.materials;
            product.careInstructions = extractedDetails.careInstructions;
            product.detailImages = [product.mainImageSrc, product.hoverImageSrc, ...extractedDetails.images];
            

            const fields = [
                product.specifications,
                product.additionalInformation,
                product.materials,
                product.careInstructions,
                product.detailImages,
            ];

            const hasEmptyField = fields.some(
                (field) => !Array.isArray(field) || field.length === 0
            );

            if (hasEmptyField) {
                console.warn(`Warning: Product "${product.productName}" has missing or empty fields.`);
                product.nkUploadStatus = 'failed';
                product.failedReason = 'Missing or empty fields';
                await Product.updateOne({ _id: product._id }, product);
                continue; // Skip to the next product
            }

            console.log('Product Name:', product.productName);
            console.log('Product Link:', product.productLink);
            console.log('Specifications:', product.specifications.length);
            console.log('Additional Information:', product.additionalInformation.length);
            console.log('Materials:', product.materials.length);
            console.log('Care Instructions:', product.careInstructions.length);
            console.log('Detail Images:', product.detailImages.length);

            const resProduct = await uploadProduct(product, {
                onProgress: (message) => {
                    console.log(message);
                }
            });

            console.log(`Successfully uploaded product "${product.productName}" with nkProductId: ${resProduct.nkProductId}`);

            // delay for 10 second before processing the next product
            await new Promise((resolve) => setTimeout(resolve, 10000));
        }

    } catch (error) {
        console.error('Error:', error);
    }
}

main();