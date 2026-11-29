// node src/scraper.js collect [--category home-lockers]   find product links and save them in interio_links
// node src/scraper.js scrape  [--limit 5]                 scrape pending links into interio_products
// node src/scraper.js scrape  --category "chairs"    only links of that category (exact name)
// node src/scraper.js all                                 collect, then scrape
// node src/scraper.js coverage                            list sitemap products that are not saved
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connectDB, disconnectDB } from '../database/connectDB.js';
import { Product, ProductLink } from '../model/product.schema.js';

const SITE = 'https://interio.com';
const ROOT = '/all-products';
const NOT_CATEGORIES = new Set(['online-exclusive-only']); // a label: crawled, but not saved as a category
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
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
      if (res.ok) return { body: await res.text(), url: res.url };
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

// ---------- parsing helpers ----------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) => s
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
const text = (html = '') => decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const all = (s, re) => [...s.matchAll(re)];
const first = (s, re) => s.match(re)?.[1];
const number = (s, re) => { const m = first(s, re); return m === undefined ? null : Number(m); };
const urlKeyOf = (u) => new URL(u, SITE).pathname.replace(/\/+$/, '').toLowerCase();
const cleanImage = (u) => u?.split('?')[0] ?? null;

// ---------- collect ----------
function parseCards(html) {
  return html.split('id="product-item-info_').slice(1).map((card) => {
    const producturl = first(card, /href="(https:\/\/interio\.com\/product\/[^"?#]+)/);
    const nameBlock = card.slice(Math.max(0, card.indexOf('product-item-name')));
    const ids = card.match(/data-parent-id="(\d+)" data-child-id="(\d+)"/);
    return producturl && {
      producturl,
      urlKey: urlKeyOf(producturl),
      name: text(first(nameBlock, /<a\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/a>/)) || null,
      mainimage: cleanImage(first(card, /<img[^>]*src="([^"]+)"[^>]*class="main-image[ "]/)),
      parentId: ids?.[1] ?? null,
      childId: ids?.[2] ?? first(card, /^(\d+)/) ?? null,
    };
  }).filter(Boolean);
}

async function collect({ category }) {
  let categories = [category];
  if (!category) {
    const { body } = await get(SITE + ROOT);
    const found = all(body, /href="https:\/\/interio\.com\/all-products\/([a-z0-9/_-]+?)\/?(?=["?#])/gi).map((m) => m[1]);
    categories = [...new Set(found)].sort();
    if (!categories.length) throw new Error('No categories found: the site layout may have changed');
  }
  console.log(`${categories.length} categories`);
  const mismatched = [];
  let added = 0;
  for (const cat of categories) {
    try {
      let total = null;
      let seen = 0;
      for (let page = 1; page <= 200; page++) {
        const { body } = await get(`${SITE}${ROOT}/${cat}${page > 1 ? `?p=${page}` : ''}`);
        total ??= number(body, /total_count\\u0022\\u003A(\d+)/);
        const cards = parseCards(body);
        if (!cards.length) break;
        seen += cards.length;
        for (const { urlKey, ...card } of cards) {
          const res = await ProductLink.updateOne({ urlKey }, {
            $setOnInsert: card,
            ...(NOT_CATEGORIES.has(cat) ? {} : { $addToSet: { categories: cat } }),
          }, { upsert: true });
          added += res.upsertedCount;
        }
        // Keep the category on products that were already scraped.
        if (!NOT_CATEGORIES.has(cat)) {
          await Product.updateMany({ 'variants.urlKey': { $in: cards.map((c) => c.urlKey) } }, { $addToSet: { categories: cat } });
        }
        if (total !== null && seen >= total) break;
      }
      const ok = total !== null && seen === total;
      if (!ok) mismatched.push(`${cat}: ${seen} of ${total ?? 'unknown'}`);
      console.log(ok ? 'OK  ' : 'DIFF', cat, `${seen}/${total ?? '?'}`);
    } catch (e) {
      mismatched.push(`${cat}: ${e.message}`);
      console.error('FAIL', cat, '-', e.message);
    }
  }
  console.log(`Links: ${added} new, ${await ProductLink.countDocuments()} in total`);
  if (mismatched.length) console.log(`Check these categories:\n  ${mismatched.join('\n  ')}`);
}

// ---------- product page ----------
function parseScripts(html) {
  const out = { ld: [], config: null, gallery: [] };
  for (const [, attrs, body] of all(html, /<script([^>]*)>([\s\S]*?)<\/script>/g)) {
    if (attrs.includes('application/ld+json')) {
      try { out.ld.push(JSON.parse(body)); } catch { /* malformed block */ }
    } else if (attrs.includes('text/x-magento-init') && /"jsonConfig"|"mage\/gallery\/gallery"/.test(body)) {
      for (const widgets of Object.values(JSON.parse(body))) {
        for (const [name, w] of Object.entries(widgets)) {
          if (w?.jsonConfig?.sku) out.config = w.jsonConfig;
          if (name === 'mage/gallery/gallery' && Array.isArray(w.data)) out.gallery = w.data;
        }
      }
    }
  }
  return out;
}

function parseTabs(html) {
  const out = {};
  for (const part of html.split(/<div id="tab-/).slice(1)) {
    const id = first(part, /^([^"]+)/);
    const label = text(first(html, new RegExp(`href="#tab-${id}">([\\s\\S]*?)</a>`))) || id;
    out[label] = {};
    // <label>Name</label> ... <strong>value</strong>; a label may hold a nested toggle, a value may hold rich HTML.
    for (const [, k, v] of all(part, /<li>\s*<label>([\s\S]*?)<\/label>\s*(?:<\/label>\s*)?<strong>([\s\S]*?)<\/strong>\s*<\/li>/g)) {
      const key = text(k).replace(/\s*:$/, '');
      const value = text(v);
      if (key && value) out[label][key] = value;
    }
  }
  return out;
}

const makePrice = (mrp, sale, currency) => ({
  mrp, sale, currency, discountPercent: mrp > sale ? Math.round((1 - sale / mrp) * 100) : 0,
});

function parseDescription(html) {
  const pics = all(html, /<img[^>]+src="([^"]+)"/g).map((m) => m[1]);
  return {
    description: text(first(html, /custom-title-text">([\s\S]*?)<\/span>/)) || null,
    features: all(html, /<div class="slider-description">\s*<h2[^>]*>([\s\S]*?)<\/h2>\s*<p[^>]*>([\s\S]*?)<\/p>/g)
      .map((m, i) => ({ title: text(m[1]), text: text(m[2]), image: pics[i] ?? null })),
  };
}

function parseMedia(list) {
  const media = [...list].sort((a, b) => a.position - b.position);
  return {
    images: media.filter((m) => m.type === 'image')
      .map((m) => ({ url: cleanImage(m.full), type: m.customClass || null, alt: m.caption || null })),
    videos: media.filter((m) => m.type === 'video' && m.videoUrl).map((m) => m.videoUrl),
  };
}

const shortText = (html) => text(first(html, /id="short-info-text">([\s\S]*?)<\/span>/)) || null;

export async function fetchPage(link) {
  const { body: html, url } = await get(link);
  const { ld, config, gallery } = parseScripts(html);
  const ldProduct = ld.find((x) => x['@type'] === 'Product');
  if (!ldProduct) throw new Error(`Not a product page (removed or redirected): ${url}`);
  const currency = ldProduct.offers?.priceCurrency ?? 'INR';
  const base = {
    brand: ldProduct.brand?.name ?? null,
    faqs: (ld.find((x) => x['@type'] === 'FAQPage')?.mainEntity ?? [])
      .map((q) => ({ question: text(q.name), answer: text(q.acceptedAnswer?.text) })),
    sourceUrl: url,
  };

  if (config) {
    const ids = Object.keys(config.sku);
    const attributes = Object.values(config.attributes);
    const current = ids.find((k) => config.urls?.[k] && urlKeyOf(config.urls[k]) === urlKeyOf(url))
      ?? ids.find((k) => config.sku[k] === ldProduct.sku) ?? ids[0];
    const variants = ids.map((id) => {
      const opt = config.optionPrices?.[id];
      const review = config.child_info?.[id]?.review_html ?? '';
      const chosen = attributes.map((a) => config.index?.[id]?.[a.id]);
      return {
        sku: config.sku[id],
        productId: id,
        name: config.names?.[id]?.[0]?.name ?? config.productName,
        url: config.urls?.[id] ?? null,
        urlKey: config.urls?.[id] ? urlKeyOf(config.urls[id]) : null,
        options: Object.fromEntries(attributes.map((a, i) => [a.label, a.options.find((o) => o.id === chosen[i])?.label ?? null])),
        price: makePrice(opt?.oldPrice?.amount ?? null, opt?.finalPrice?.amount ?? null, currency),
        inStock: config.salable
          ? attributes.every((a, i) => (config.salable[a.id]?.[chosen[i]] ?? []).includes(id)) : null,
        shortDescription: shortText(review),
        ...parseDescription(config.descriptions?.[id]?.[0]?.description ?? ''),
        ...parseMedia(config.images?.[id] ?? []),
        labels: config.labels?.[id]?.sort ?? [],
        seo: { title: config.metaTitles?.[id] ?? null, description: config.metaDescriptions?.[id] ?? null },
      };
    });
    const review = config.child_info?.[current]?.review_html ?? '';
    return {
      ...base, productKey: config.productSku, parentProductId: String(config.productId), name: config.productName,
      parentUrlKey: config.productUrl ? urlKeyOf(config.productUrl) : null,
      rating: ratingOf(review), currentId: current, variants,
    };
  }

  const id = first(html, /name="product" value="(\d+)"/) ?? first(html, /data-product-id="(\d+)"/);
  if (!id || !ldProduct.sku) throw new Error(`Product id or SKU not found: ${url}`);
  const amount = (kind) => number(html, new RegExp(`id="${kind}-price-${id}"\\s+data-price-amount="([\\d.]+)"`));
  const sale = ldProduct.offers?.price ?? amount('product');
  const main = html.indexOf('class="product-info-main"');
  const info = main < 0 ? '' : html.slice(main, main + 8000);
  const at = html.indexOf('class="product attribute description"');
  const end = html.indexOf('<script', at);
  const meta = (n) => decode(first(html, new RegExp(`<meta name="${n}" content="([^"]*)"`)) ?? '') || null;
  const availability = ldProduct.offers?.availability;
  return {
    ...base, productKey: ldProduct.sku, parentProductId: null, name: text(ldProduct.name), parentUrlKey: null,
    rating: ratingOf(info), currentId: id,
    variants: [{
      sku: ldProduct.sku, productId: id, name: text(ldProduct.name), url, urlKey: urlKeyOf(url), options: {},
      price: makePrice(amount('old') ?? sale, sale, currency),
      inStock: availability ? /InStock$/i.test(availability) : null,
      shortDescription: shortText(info),
      ...parseDescription(at < 0 ? '' : html.slice(at, end < 0 ? undefined : end)),
      ...parseMedia(gallery),
      labels: [],
      seo: { title: meta('title'), description: meta('description') },
    }],
  };
}

const ratingOf = (html) => ({
  average: number(html, /rating-average-count">[^\d]*([\d.]+)/),
  count: number(html, /itemprop="reviewCount">\s*(\d+)/),
});

// Specifications come from a separate request per variant.
async function addSpecs(variant) {
  const { body } = await get(`${SITE}/productpage/index/index?productId=${variant.productId}`);
  const details = parseTabs(JSON.parse(body).detailstabhtml ?? '');
  const specs = Object.entries(details['Specifications'] ?? {});
  const spec = (re) => specs.find(([k]) => re.test(k))?.[1] ?? null;
  const dims = spec(/^Dimensions W x H x D/i)?.match(/[\d.]+/g)?.map(Number);
  const weight = spec(/^Weight/i);
  Object.assign(variant, {
    details,
    dimensions: dims?.length === 3 ? { width: dims[0], height: dims[1], depth: dims[2], unit: 'cm' } : null,
    weightKg: weight ? parseFloat(weight) || null : null,
    warranty: spec(/^Warranty/i),
  });
}

// ---------- scrape ----------
async function markDuplicate(link, product) {
  await Product.updateOne({ _id: product._id }, { $addToSet: { categories: { $each: link.categories } } });
  await ProductLink.updateOne({ _id: link._id }, { $set: { status: 'duplicate', productKey: product.productKey }, $unset: { error: '' } });
  return { result: 'DUP', productKey: product.productKey, text: `already in ${product.productKey}` };
}

// Scrapes and saves one link. Returns { result: 'OK' | 'DUP', productKey, text }.
async function processLink(link) {
  // 1. Already saved as a product or as a variant of one? No request needed.
  const known = [{ 'variants.urlKey': link.urlKey }, { parentUrlKey: link.urlKey }];
  if (link.parentId) known.push({ parentProductId: link.parentId });
  if (link.childId) known.push({ 'variants.productId': link.childId });
  const saved = await Product.findOne({ $or: known }, 'productKey').lean();
  if (saved) return markDuplicate(link, saved);

  // 2. Same check after reading the page, by product key and by SKU.
  const { currentId, ...page } = await fetchPage(link.producturl);
  const sameKey = await Product.findOne({ productKey: page.productKey }, 'productKey').lean();
  if (sameKey) return markDuplicate(link, sameKey);
  const owners = await Product.find({ 'variants.sku': { $in: page.variants.map((v) => v.sku) } }, 'productKey variants.sku').lean();
  const taken = new Set(owners.flatMap((o) => o.variants.map((v) => v.sku)));
  const variants = page.variants.filter((v) => !taken.has(v.sku)); // keep only variants not saved elsewhere
  if (!variants.length) return markDuplicate(link, owners[0]);

  // 3. New product.
  for (const v of variants) await addSpecs(v);
  const now = new Date();
  for (const v of variants) v.priceHistory = [{ mrp: v.price.mrp, sale: v.price.sale, date: now }];
  const lead = variants.find((v) => v.productId === currentId) ?? variants[0];
  await Product.create({
    ...page, variants, categories: link.categories, description: lead.description,
    mainImage: (lead.images.find((i) => i.type === 'primary') ?? lead.images[0])?.url ?? link.mainimage, scrapedAt: now,
  });
  await ProductLink.updateOne({ _id: link._id }, { $set: { status: 'done', productKey: page.productKey }, $unset: { error: '' } });
  return {
    result: 'OK', productKey: page.productKey,
    text: `${page.productKey} ${page.name} (${variants.length} variant${variants.length > 1 ? 's' : ''})`,
  };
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

// ---------- coverage ----------
async function coverage() {
  const index = (await get(`${SITE}/sitemap.xml`)).body;
  const urls = new Map();
  for (const [, map] of all(index, /<loc>([^<]+)<\/loc>/g)) {
    for (const [, u] of all((await get(map)).body, /<loc>(https:\/\/interio\.com\/product\/[^<]+)<\/loc>/g)) urls.set(urlKeyOf(decode(u)), u);
  }
  const products = await Product.find({}, 'parentUrlKey variants.urlKey').lean();
  const saved = new Set(products.flatMap((p) => [p.parentUrlKey, ...p.variants.map((v) => v.urlKey)]));
  const missing = [...urls].filter(([key]) => !saved.has(key)).map(([, u]) => u);
  console.log(`Sitemap: ${urls.size} product links, ${urls.size - missing.length} saved, ${missing.length} not saved`);
  for (const u of missing) console.log(u);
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
    if (!['collect', 'scrape', 'all', 'coverage'].includes(command)) throw new Error('Use: collect | scrape | all | coverage');
    await connectDB();
    await Promise.all([Product.init(), ProductLink.init()]); // make sure the unique indexes exist
    if (command === 'collect' || command === 'all') await collect({ category: values.category });
    if (command === 'scrape' || command === 'all') await scrape({ limit, category: command === 'scrape' ? values.category : undefined });
    if (command === 'coverage') await coverage();
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    await disconnectDB();
  }
}
