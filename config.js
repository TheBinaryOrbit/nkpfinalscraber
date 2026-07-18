import dotenv from "dotenv";

// Load environment variables from .env file
dotenv.config();

const config = {
    browser: {
        headless: true,
        args: [
            "--start-maximized",
            "--no-sandbox",
            "--disable-setuid-sandbox",
        ],
    },
    scraping: {
        waitUntil: "networkidle2",
        timeout: 30000, // 30 seconds
    },
    nkprosales: {
        baseUrl: 'https://nkprosales.com',

        auth: {
            bearerToken: process.env.NK_BEARER_TOKEN || '',
            cookieHeader: process.env.NK_COOKIE_HEADER || '',
            xsrfToken: process.env.NK_XSRF_TOKEN || '',
            apiKey: process.env.NK_API_KEY || 'd4e45on9-x4m5-15j1-3432-x557n92626q494222'
        },

    
        fixedFields: {
            barcode_id: parseInt(process.env.NK_BARCODE_ID || '1', 10),
            product_brand_id: parseInt(process.env.NK_BRAND_ID || '11', 10),
            unit_id: parseInt(process.env.NK_UNIT_ID || '2', 10),
            tax_id: [],
            status: parseInt(process.env.NK_STATUS || '5', 10),
            can_purchasable: parseInt(process.env.NK_CAN_PURCHASABLE || '10', 10),
            show_stock_out: parseInt(process.env.NK_SHOW_STOCK_OUT || '10', 10),
            refundable: parseInt(process.env.NK_REFUNDABLE || '10', 10),
            maximum_purchase_quantity: process.env.NK_MAX_PURCHASE_QTY || '50',
            low_stock_quantity_warning: process.env.NK_LOW_STOCK_WARNING || '5'
        },

        tempImageDir: process.env.NK_TEMP_IMAGE_DIR || './temp-images',

        // Delay between requests to be polite to the server (ms)
        requestDelay: 2000, // 2 seconds
    },
};

export default config;