import config from '../config.js';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import sharp from 'sharp';

const TEMP_DIR = path.resolve(config.nkprosales.tempImageDir);

export function ensureTempDir() {
    if (!fs.existsSync(TEMP_DIR)) {
        fs.mkdirSync(TEMP_DIR, { recursive: true });
    }
}

/**
 * Downloads an image and, if it's a WebP (nkprosales.com doesn't accept those),
 * converts it to JPEG. Returns the local file path of a file that is safe to upload.
 *
 * @param {string} url - image URL to download
 * @param {string} baseName - filename (without extension) to save as, e.g. "productid-0"
 * @returns {Promise<{ filePath: string, mimeType: string }>}
 */
export async function downloadAndNormalizeImage(url, baseName) {
    ensureTempDir();

    const response = await axios.get(url, {
        responseType: 'arraybuffer',
        timeout: 30000,
        headers: {
            // Some CDNs (like Magento image resizers) reject requests with no UA
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        }
    });

    const buffer = Buffer.from(response.data);
    const contentType = (response.headers['content-type'] || '').toLowerCase();
    const looksLikeWebp = contentType.includes('webp') || /\.webp(\?|$)/i.test(url);

    if (looksLikeWebp) {
        // Convert to JPEG in-memory then write out
        const jpegBuffer = await sharp(buffer).jpeg({ quality: 90 }).toBuffer();
        const filePath = path.join(TEMP_DIR, `${baseName}.jpg`);
        fs.writeFileSync(filePath, jpegBuffer);
        return { filePath, mimeType: 'image/jpeg' };
    }

    // Not webp - figure out a reasonable extension from content-type, default to jpg
    let ext = '.jpg';
    let mimeType = 'image/jpeg';
    if (contentType.includes('png')) {
        ext = '.png';
        mimeType = 'image/png';
    } else if (contentType.includes('jpeg') || contentType.includes('jpg')) {
        ext = '.jpg';
        mimeType = 'image/jpeg';
    } else {
        // Fall back to sniffing via sharp's metadata in case content-type was missing/generic
        try {
            const meta = await sharp(buffer).metadata();
            if (meta.format === 'webp') {
                // content-type lied to us - convert anyway
                const jpegBuffer = await sharp(buffer).jpeg({ quality: 90 }).toBuffer();
                const filePath = path.join(TEMP_DIR, `${baseName}.jpg`);
                fs.writeFileSync(filePath, jpegBuffer);
                return { filePath, mimeType: 'image/jpeg' };
            }
            if (meta.format) {
                ext = `.${meta.format}`;
                mimeType = `image/${meta.format}`;
            }
        } catch (e) {
            // Not an image sharp recognizes - just save as-is with .jpg fallback name
        }
    }

    const filePath = path.join(TEMP_DIR, `${baseName}${ext}`);
    fs.writeFileSync(filePath, buffer);
    return { filePath, mimeType };
}

/**
 * Downloads + normalizes every image in `urls`, skipping ones that fail
 * (logged, not thrown) so one bad image doesn't kill the whole upload.
 *
 * @param {string[]} urls
 * @param {string} productIdentifier - used to build unique local filenames
 * @returns {Promise<Array<{ url: string, filePath: string, mimeType: string }>>}
 */
export async function downloadAllImages(urls = [], productIdentifier) {
    const results = [];

    for (let i = 0; i < urls.length; i++) {
        const url = urls[i];
        try {
            const { filePath, mimeType } = await downloadAndNormalizeImage(
                url,
                `${productIdentifier}-${i}`
            );
            results.push({ url, filePath, mimeType });
        } catch (error) {
            console.error(`  ✗ Failed to download/convert image ${i + 1} (${url}): ${error.message}`);
        }
    }

    return results;
}

/**
 * Deletes locally staged image files after they've been uploaded
 */
export function cleanupImages(fileEntries = []) {
    fileEntries.forEach(({ filePath }) => {
        try {
            if (filePath && fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
        } catch (e) {
            // non-fatal
        }
    });
}
