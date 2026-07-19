import puppeteer from 'puppeteer';
import config from '../config.js';


export async function extractProductDetails(pageurl, productInfo = {}) {
    console.log(`Extracting detailed product information for ${pageurl}`);

    let browser;
    try {

        browser = await puppeteer.launch(config.browser);
        const page = await browser.newPage();
        await page.goto(pageurl, { waitUntil: config.scraping.waitUntil, timeout: config.scraping.timeout });

        const details = await page.evaluate(() => {
            const result = {
                images: [],
                specifications: [],
                additionalInformation: [],
                materials: [],
                careInstructions: []
            };

            // Extract max 4 product images with class "fotorama__img"
            const imageElements = document.querySelectorAll('.fotorama__img');
            for (let i = 0; i < Math.min(4, imageElements.length); i++) {
                const src = imageElements[i].getAttribute('src');
                if (src) {
                    result.images.push(src);
                }
            }


            // Helper function to extract data from tab content
            function extractTabData(tabId) {
                const tabElement = document.getElementById(tabId);
                if (!tabElement) return [];

                const data = [];
                const listItems = tabElement.querySelectorAll('ul > li');

                listItems.forEach(li => {
                    const labelElement = li.querySelector('label');
                    const strongElement = li.querySelector('strong');

                    if (labelElement) {
                        const label = labelElement.innerText?.trim() || '';
                        let value = '';

                        if (strongElement) {
                            // Check if strong has a p tag inside
                            const pElement = strongElement.querySelector('p');
                            value = pElement ? pElement.innerText?.trim() : strongElement.innerText?.trim();
                        }

                        if (label) {
                            data.push({
                                label: label.replace(/:/g, '').trim(),
                                value: value || ''
                            });
                        }
                    }
                });

                return data;
            }

            // Extract data from each tab
            result.specifications = extractTabData('tab-specifications');
            result.additionalInformation = extractTabData('tab-additionalinformation');
            result.materials = extractTabData('tab-materials');
            result.careInstructions = extractTabData('tab-godrejcareinstructions');

            return result;
        });

        console.log(`Extracted ${details.images.length} images`);
        console.log(`Extracted ${details.specifications.length} specifications`);
        console.log(`Extracted ${details.additionalInformation.length} additional information items`);
        console.log(`Extracted ${details.materials.length} materials`);
        console.log(`Extracted ${details.careInstructions.length} care instructions`);


        return details;

    } catch (error) {
        console.error('ERROR extracting product details:', error.message);
        console.error('Stack trace:', error.stack);

        // Return empty details so the scraper can continue
        return {
            images: [],
            specifications: [],
            additionalInformation: [],
            materials: [],
            careInstructions: []
        };
    } finally {
        // CRITICAL: always close the browser, otherwise every call leaks a
        // Chromium process (+ its renderer/GPU subprocesses) that never
        // dies, which is what pegs the VPS CPU/RAM at 100% over a run.
        if (browser) {
            await browser.close().catch(() => {});
        }
    }
}