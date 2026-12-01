// node src/scraper.js collect [--category Home-Lockers/4]   find product links and save them in secure_links
// node src/scraper.js scrape  [--limit 5]                   scrape pending links into secure_products
// node src/scraper.js scrape  --category "Home Lockers"   only links of that category (exact name)
// node src/scraper.js all                                   collect, then scrape
// node src/scraper.js images  [--limit 5]                   replace S3 image links of saved products (no rescrape)
// node src/scraper.js coverage                              list sitemap products that are not saved
//
// Product data comes from the JSON API the shop itself uses. Its image links point at a private S3 bucket (HTTP 403),
// so the links that work (CloudFront, same file path) are read from the product page.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connectDB, disconnectDB } from '../database/connectDB.js';
import { Product, ProductLink } from '../model/product.schema.js';

const SITE = 'https://shop.godrejsecure.com';
const API = 'https://api.store.godrej.prod.commerzio.ai/api/store/products/';
const CATEGORIES = [
  'Home-Lockers/4', 'Door-Locks/20', 'Home-Cameras/8', 'Video-Door-Phones/11',
  'Hospitality/13', 'Gifting-Range/15', 'Architectural-solutions/21', 'Institutional-Security/16',
];
const BRAND = 'Godrej'; // the API's brand field says "Haier" for Godrej products, so it is not used
const DELAY_MS = 1500; // between requests
export const PRODUCT_DELAY_MS = 5000; // between products
const HTTP_RETRIES = 3;
const MAX_ATTEMPTS = 3;
export const MAX_CONSECUTIVE_FAILURES = 10; // probably blocked or offline: stop instead of failing every link
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130 Safari/537.36' };

// ---------- http: one request at a time, DELAY_MS apart ----------
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nextRequestAt = 0;
let requests = 0;
export const requestCount = () => requests;

async function get(url) {
  for (let attempt = 1; ; attempt++) {
    await sleep(Math.max(0, nextRequestAt - Date.now()));
    let error;
    requests++;
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(45000) });
      if (res.ok) return await res.text();
      error = new Error(`HTTP ${res.status} for ${url}`);
      error.permanent = res.status < 500 && res.status !== 429;
    } catch (e) {
      error = e;
    } finally {
      nextRequestAt = Date.now() + DELAY_MS;
    }
    if (error.permanent || attempt >= HTTP_RETRIES) throw error;
    await sleep(3000 * attempt);
  }
}
const getJson = async (url) => JSON.parse(await get(url));

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) => s
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
const text = (v) => decode(String(v ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() || null;
const clean = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k.trim(), typeof x === 'string' ? text(x) : x])) : {});
const urlKeyOf = (u) => new URL(u, SITE).pathname.replace(/\/+$/, '').toLowerCase();

// ---------- collect ----------
async function sitemapUrls() {
  const urls = new Map();
  for (const [, loc] of (await get(`${SITE}/sitemap.xml`)).matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const url = decode(loc.trim());
    const id = url.match(/\/products\/.*\/(\d+)\/?$/)?.[1];
    if (id) urls.set(id, url);
  }
  return urls;
}

// The category page names the category as the API knows it (Home-Cameras is "Smart Cameras").
async function categoryName(slug) {
  const html = await get(`${SITE}/${slug}`);
  const id = slug.split('/').pop();
  const raw = html.match(new RegExp(`\\\\"categoryName\\\\":\\\\"((?:[^"\\\\]|\\\\\\\\.)*)\\\\",\\\\"categoryId\\\\":${id}\\b`))?.[1];
  if (!raw) throw new Error('Category name not found on the page');
  return JSON.parse(`"${raw.replace(/\\\\/g, '\\')}"`);
}

async function collect({ category }) {
  const slugs = category ? [category] : CATEGORIES;
  const sitemap = await sitemapUrls();
  const mismatched = [];
  let added = 0;
  for (const slug of slugs) {
    try {
      const name = await categoryName(slug);
      let total = null;
      let seen = 0;
      for (let url = `${API}?page_size=100&status=true&category__name__in=${encodeURIComponent(name)}`; url;) {
        const page = await getJson(url);
        total ??= page.count;
        seen += page.results.length;
        for (const p of page.results) {
          const productId = String(p.id);
          const producturl = sitemap.get(productId)
            ?? `${SITE}/products/${encodeURIComponent(p.name.replace(/[\s/]+/g, '-'))}/${productId}`;
          const categories = [...new Set([name, p.category && p.category !== name ? `${name}/${p.category}` : name])];
          // Found by product id, so a renamed product is not queued twice.
          const res = await ProductLink.updateOne({ productId }, {
            $setOnInsert: { productId, producturl, urlKey: urlKeyOf(producturl), name: p.name.trim(), mainimage: p.thumbnail ?? null },
            $addToSet: { categories: { $each: categories } },
          }, { upsert: true });
          added += res.upsertedCount;
          await Product.updateOne({ productKey: productId }, { $addToSet: { categories: { $each: categories } } });
        }
        url = page.next?.replace(/^http:/, 'https:') ?? null;
        if (url && !url.startsWith(API)) throw new Error(`Unexpected next page: ${url}`);
      }
      const ok = seen > 0 && seen === total;
      if (!ok) mismatched.push(`${slug}: ${seen} of ${total}`);
      console.log(ok ? 'OK  ' : 'DIFF', slug, `"${name}"`, `${seen}/${total}`);
    } catch (e) {
      mismatched.push(`${slug}: ${e.message}`);
      console.error('FAIL', slug, '-', e.message);
    }
  }
  console.log(`Links: ${added} new, ${await ProductLink.countDocuments()} in total`);
  if (mismatched.length) console.log(`Check these categories:\n  ${mismatched.join('\n  ')}`);
}

// ---------- images ----------
const isS3 = (url) => /\.amazonaws\.com\//i.test(url ?? '');
const imagePath = (url) => {
  const { pathname } = new URL(url);
  try { return decodeURIComponent(pathname); } catch { return pathname; }
};

// Reads the product page and returns a function that turns an API image link into the link used on the page.
// An image the page does not show gives null and is listed in resolve.missing.
async function pageImages(pageUrl) {
  const onPage = new Map();
  for (const [raw] of (await get(pageUrl)).matchAll(/https:\/\/[a-z0-9]+\.cloudfront\.net\/[^"\\<>]+/g)) {
    const url = new URL(decode(raw)).href;
    onPage.set(imagePath(url), url);
  }
  const resolve = (url) => {
    if (!url || !isS3(url)) return url || null;
    const found = onPage.get(imagePath(url)) ?? null;
    if (!found) resolve.missing.add(url);
    return found;
  };
  resolve.missing = new Set();
  return resolve;
}

const warnMissing = (productId, { missing }) => {
  for (const url of missing) console.log(`    ${productId}: image not on the product page, left out: ${url}`);
};

// ---------- product ----------
export async function fetchProduct(productId) {
  const p = await getJson(`${API}${productId}/`);
  if (String(p.id) !== String(productId)) throw new Error(`Product ${productId} not found`);
  if (!(p.price > 0)) throw new Error(`Product ${productId} has no price`);
  return p;
}

export function priceOf(p) {
  const sale = p.price;
  const mrp = p.originalPrice > 0 ? p.originalPrice : sale;
  return { mrp, sale, currency: 'INR', discountPercent: mrp > sale ? Math.round((1 - sale / mrp) * 100) : 0, location: p.price__location ?? null };
}

// The product's own outer size, only when the order and unit are stated and the value is three plain numbers.
// Anything else ("1.25mx60cmx60cm", "Length 12.5 x Width 3.1", internal sizes) stays in details.
function dimensionsOf(specs) {
  for (const [label, value] of Object.entries(specs)) {
    const order = label.match(/^(?:external |product )?dimensions?\b.*?\(\s*([HWD])\s*x\s*([HWD])\s*x\s*([HWD])\s*\)$/i)?.slice(1).map((x) => x.toUpperCase());
    const parts = String(value ?? '').match(/^([\d.]+)\s*x\s*([\d.]+)\s*x\s*([\d.]+)\s*(?:cm)?$/i)?.slice(1).map(Number);
    if (!order || !parts || new Set(order).size !== 3 || !/cm/i.test(`${label} ${value}`)) continue;
    const at = (k) => parts[order.indexOf(k)];
    return { width: at('W'), height: at('H'), depth: at('D'), unit: 'cm' };
  }
  return null;
}

// The product's own weight in kg. "Maximum Door Weight", gross weight and unlabelled units are ignored.
function weightOf(specs) {
  for (const re of [/^weight\b/i, /^net weight$/i, /^product weight\b/i]) {
    const [label, value] = Object.entries(specs).find(([k]) => re.test(k)) ?? [];
    const m = label && `${value}`.match(/^([\d.]+)\s*(kgs?|g|gms?|grams?)?\.?$/i);
    const unit = m && (m[2] ?? label.match(/\((kg|g)\)/i)?.[1])?.toLowerCase();
    if (unit && Number(m[1]) > 0) return unit.startsWith('kg') ? Number(m[1]) : Number(m[1]) / 1000;
  }
  return null;
}

// "1 Year 6 Months Term Covered The company shall..." -> "1 Year 6 Months". The full terms stay in details.
const warrantyOf = (v) => text(String(v ?? '').split(/\s*\bterms?\s+covered\b/i)[0]);

function buildProduct(p, link, imageUrl) {
  const specs = clean(p.specifications);
  const technical = clean(p.technical_specifications);
  const spec = (re) => Object.entries(specs).find(([k, v]) => re.test(k) && v)?.[1] ?? null;
  const images = [...(p.images ?? [])].sort((a, b) => a.priority - b.priority)
    .map((i) => ({ url: imageUrl(i.image_url), type: i.is_primary ? 'primary' : 'gallery', alt: p.name.trim() }))
    .filter((i) => i.url);
  const mainImage = imageUrl(p.thumbnail) ?? images[0]?.url ?? null;
  if (!mainImage && (p.thumbnail || p.images?.length)) throw new Error(`Product ${p.id}: none of its images are on the product page`);
  const now = new Date();
  const price = priceOf(p);
  const id = String(p.id);
  return {
    productKey: id,
    name: p.name.trim(),
    brand: BRAND,
    categories: link.categories,
    mainImage,
    description: text(p.description),
    faqs: (p.faq ?? []).map((f) => ({ question: text(f.question), answer: text(f.answer) })),
    sourceUrl: link.producturl,
    scrapedAt: now,
    variants: [{
      sku: p.item_code?.trim() || `GS-${id}`,
      productId: id,
      itemCode: p.item_code?.trim() || null,
      modelName: text(p.sku),
      hsn: p.hsn ?? null,
      name: p.name.trim(),
      url: link.producturl,
      urlKey: link.urlKey,
      options: Object.fromEntries(Object.entries(specs).filter(([k, v]) => v && /^(colou?r(?! setting)|finish|capacity)/i.test(k))),
      price,
      inStock: typeof p.is_out_of_stock === 'boolean' ? !p.is_out_of_stock : null,
      variantGroups: p.variant_groups?.length || p.dcmodel_variants?.length
        ? { variant_groups: p.variant_groups, dcmodel_variants: p.dcmodel_variants } : undefined,
      shortDescription: text(p.short_description),
      description: text(p.description),
      features: (p.features ?? []).filter((f) => f.status !== false).sort((a, b) => a.priority - b.priority)
        .map(({ feature__details: f }) => ({ title: text(f?.title), text: text(f?.desc), image: imageUrl(f?.desktop_image) })),
      dimensions: dimensionsOf(specs),
      weightKg: weightOf(specs),
      warranty: warrantyOf(spec(/^warranty$/i) ?? p.warranty_title),
      details: { Specifications: specs, ...(Object.keys(technical).length && { 'Technical specifications': technical }) },
      images,
      videos: (p.videos ?? []).map((v) => v.videoUrl).filter(Boolean),
      labels: [p.is_new && 'New', p.is_bestseller && 'Bestseller', p.is_special_offer && 'Special offer'].filter(Boolean),
      seo: { title: text(p.seo_title), description: text(p.seo_description) },
      priceHistory: [{ mrp: price.mrp, sale: price.sale, date: now }],
    }],
  };
}

// ---------- scrape ----------
async function markDuplicate(link, product) {
  await Product.updateOne({ _id: product._id }, { $addToSet: { categories: { $each: link.categories } } });
  await ProductLink.updateOne({ _id: link._id }, { $set: { status: 'duplicate', productKey: product.productKey }, $unset: { error: '' } });
  return { result: 'DUP', productKey: product.productKey, text: `already in ${product.productKey}` };
}

// Scrapes and saves one link. Returns { result: 'OK' | 'DUP', productKey, text }.
async function processLink(link) {
  // 1. Already saved? No request needed.
  const saved = await Product.findOne({ $or: [{ productKey: link.productId }, { 'variants.urlKey': link.urlKey }] }, 'productKey').lean();
  if (saved) return markDuplicate(link, saved);

  const imageUrl = await pageImages(link.producturl);
  const product = buildProduct(await fetchProduct(link.productId), link, imageUrl);
  // 2. The same item listed twice under different ids: same item code and same name.
  const { itemCode } = product.variants[0];
  const twin = itemCode && await Product.findOne({ 'variants.itemCode': itemCode, name: product.name }, 'productKey').lean();
  if (twin) return markDuplicate(link, twin);

  await Product.create(product);
  warnMissing(product.productKey, imageUrl);
  await ProductLink.updateOne({ _id: link._id }, { $set: { status: 'done', productKey: product.productKey, mainimage: product.mainImage }, $unset: { error: '' } });
  return { result: 'OK', productKey: product.productKey, text: `${product.productKey} ${product.name}` };
}

// processLink, with a failure recorded on the link before it is thrown on.
export async function scrapeLink(link) {
  try {
    return await processLink(link);
  } catch (e) {
    await ProductLink.updateOne({ _id: link._id }, { $set: { status: 'failed', error: e.message }, $inc: { attempts: 1 } });
    throw e;
  }
}

// Links still to scrape. A finished link counts again if its product has been deleted.
export async function linksToScrape(filter = {}) {
  const saved = await Product.distinct('productKey');
  return ProductLink.find({
    ...filter,
    $or: [
      { status: 'pending' },
      { status: 'failed', attempts: { $lt: MAX_ATTEMPTS } },
      { status: { $in: ['done', 'duplicate'] }, productKey: { $nin: saved } },
    ],
  }).sort({ _id: 1 }).lean();
}

async function scrape({ limit, category }) {
  if (category && !await ProductLink.exists({ categories: category })) throw new Error(`No links with category "${category}". Run collect first, or check the exact name`);
  const links = (await linksToScrape(category ? { categories: category } : {})).slice(0, limit || undefined);
  console.log(`${links.length} link(s) to process`);
  const count = { OK: 0, DUP: 0, FAIL: 0 };
  let streak = 0;
  for (const [i, link] of links.entries()) {
    const before = requestCount();
    let out;
    try {
      out = await scrapeLink(link);
      streak = 0;
    } catch (e) {
      streak++;
      out = { result: 'FAIL', text: `${link.producturl} - ${e.message}` };
    }
    count[out.result]++;
    console.log(`[${i + 1}/${links.length}] ${out.result.padEnd(4)} ${out.text}`);
    if (streak >= MAX_CONSECUTIVE_FAILURES) throw new Error(`Stopped after ${streak} failures in a row: blocked, offline, or the site changed`);
    if (requestCount() > before && i < links.length - 1) await sleep(PRODUCT_DELAY_MS);
  }
  console.log(`Done: ${count.OK} saved, ${count.DUP} duplicates skipped, ${count.FAIL} failed`);
}

// ---------- images of products saved earlier ----------
// Only image links change; everything else on the product stays as it was scraped.
async function repairImages({ limit }) {
  const s3 = /\.amazonaws\.com\//i;
  const products = await Product.find({
    $or: [{ mainImage: s3 }, { 'variants.images.url': s3 }, { 'variants.features.image': s3 }],
  }, 'productKey name sourceUrl mainImage variants.url variants.images variants.features').sort({ _id: 1 }).limit(limit || 0).lean();
  console.log(`${products.length} product(s) with S3 image links`);
  const count = { fixed: 0, failed: 0 };
  let streak = 0;
  for (const [i, product] of products.entries()) {
    const tag = `[${i + 1}/${products.length}]`;
    try {
      const imageUrl = await pageImages(product.sourceUrl);
      const $set = {};
      for (const [n, v] of product.variants.entries()) {
        $set[`variants.${n}.images`] = (v.images ?? []).map((x) => ({ ...x, url: imageUrl(x.url) })).filter((x) => x.url);
        $set[`variants.${n}.features`] = (v.features ?? []).map((x) => ({ ...x, image: imageUrl(x.image) }));
      }
      $set.mainImage = imageUrl(product.mainImage) ?? $set['variants.0.images']?.[0]?.url;
      if (!$set.mainImage) throw new Error('none of its images are on the product page');
      await Product.updateOne({ _id: product._id }, { $set });
      await ProductLink.updateOne({ productId: product.productKey }, { $set: { mainimage: $set.mainImage } });
      console.log(tag, 'OK  ', product.productKey, product.name);
      warnMissing(product.productKey, imageUrl);
      count.fixed++;
      streak = 0;
    } catch (e) {
      console.error(tag, 'FAIL', product.productKey, '-', e.message);
      count.failed++;
      streak++;
    }
    if (streak >= MAX_CONSECUTIVE_FAILURES) throw new Error(`Stopped after ${streak} failures in a row: blocked, offline, or the site changed`);
    if (i < products.length - 1) await sleep(PRODUCT_DELAY_MS);
  }
  console.log(`Done: ${count.fixed} fixed, ${count.failed} failed`);
}

// ---------- coverage ----------
async function coverage() {
  const urls = await sitemapUrls();
  const links = await ProductLink.find({ status: { $in: ['done', 'duplicate'] } }, 'productId').lean();
  const saved = new Set(links.map((l) => l.productId));
  const missing = [...urls].filter(([id]) => !saved.has(id));
  console.log(`Sitemap: ${urls.size} products, ${urls.size - missing.length} saved, ${missing.length} not saved`);
  for (const [, url] of missing) console.log(url);
}

// ---------- command line (skipped when imported by auditor.js) ----------
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { positionals: [command], values } = parseArgs({
      allowPositionals: true,
      options: { limit: { type: 'string', default: '0' }, category: { type: 'string' } },
    });
    const limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 0) throw new Error('--limit must be a whole number');
    if (!['collect', 'scrape', 'all', 'images', 'coverage'].includes(command)) throw new Error('Use: collect | scrape | all | images | coverage');
    await connectDB();
    await Promise.all([Product.init(), ProductLink.init()]); // make sure the unique indexes exist
    if (command === 'collect' || command === 'all') await collect({ category: values.category });
    if (command === 'scrape' || command === 'all') await scrape({ limit, category: command === 'scrape' ? values.category : undefined });
    if (command === 'images') await repairImages({ limit });
    if (command === 'coverage') await coverage();
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    await disconnectDB();
  }
}
