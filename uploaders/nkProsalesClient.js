import fs from 'fs';
import axios from 'axios';
import FormData from 'form-data';
import config from '../config.js';

const { baseUrl, auth } = config.nkprosales;

export function assertAuthConfigured() {
    const missing = [];
    if (!auth.bearerToken) missing.push('NK_BEARER_TOKEN');
    if (!auth.cookieHeader) missing.push('NK_COOKIE_HEADER');
    if (!auth.xsrfToken) missing.push('NK_XSRF_TOKEN');

    if (missing.length > 0) {
        throw new Error(
            `Missing nkprosales.com auth in .env: ${missing.join(', ')}. ` +
            `Copy a fresh "add product" request from devtools and fill these in.`
        );
    }
}

export function commonHeaders(extra = {}) {
    return {
        authorization: `Bearer ${auth.bearerToken}`,
        cookie: auth.cookieHeader,
        'x-xsrf-token': auth.xsrfToken,
        'x-api-key': auth.apiKey,
        'x-localization': 'en',
        accept: 'application/json, text/plain, */*',
        origin: baseUrl,
        ...extra
    };
}

/**
 * Creates a product on nkprosales.com
 * @param {Object} payload - matches the sample POST /api/admin/product body
 * @returns {Promise<Object>} the "data" object from the response (includes id, sku, etc.)
 */
export async function createProduct(payload) {
    assertAuthConfigured();

    const url = `${baseUrl}/api/admin/product`;

    try {
        const response = await axios.post(url, payload, {
            headers: commonHeaders({
                'content-type': 'application/json',
                referer: `${baseUrl}/admin/products`
            }),
            timeout: 30000
        });

        if (!response.data || !response.data.data) {
            throw new Error('Unexpected response shape from create-product endpoint');
        }

        return response.data.data;
    } catch (error) {
        if (error.response) {
            throw new Error(
                `Create product failed (${error.response.status}): ${JSON.stringify(error.response.data)}`
            );
        }
        throw error;
    }
}

/**
 * Uploads a single image file to an already-created product
 * @param {number|string} productId
 * @param {string} filePath - path to a local, non-webp image file
 * @returns {Promise<Object>} the "data" object from the response
 */
export async function uploadProductImage(productId, filePath) {
    assertAuthConfigured();

    const url = `${baseUrl}/api/admin/product/upload-image/${productId}`;

    const form = new FormData();
    form.append('image', fs.createReadStream(filePath));

    try {
        const response = await axios.post(url, form, {
            headers: commonHeaders({
                ...form.getHeaders(),
                referer: `${baseUrl}/admin/products/show/${productId}`
            }),
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
            timeout: 60000
        });

        if (!response.data || !response.data.data) {
            throw new Error('Unexpected response shape from upload-image endpoint');
        }

        return response.data.data;
    } catch (error) {
        if (error.response) {
            throw new Error(
                `Upload image failed (${error.response.status}): ${JSON.stringify(error.response.data)}`
            );
        }
        throw error;
    }
}
