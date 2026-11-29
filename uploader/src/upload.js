// Uploads the scraped products of one category, one at a time. It does not scrape: run "npm run scrape" first.
// download images -> upload product, variants and meta tags -> delete images -> wait -> next
//
//   npm run upload -- --source interio --list                list DB categories
//   npm run upload -- --store-categories                     list store subcategories and their ids
//   npm run upload -- --source interio --category "chairs" --category-id <id> [--limit 1] [--dry-run]
//
// --source is interio or secure. Scraped products are only read; what was uploaded is recorded in
// interio_uploads / secure_uploads.
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { ProductImages, removeLeftovers, removeOwnImages, toFiles } from './images.js';
import { mapProduct, toForm } from './mapProduct.js';
import { sendImages } from './shrink.js';
import { StoreApi } from './storeApi.js';

// Read without touching process.env: each scraper project loads its own .env.
const env = { ...dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), processEnv: {}, quiet: true }).parsed };
for (const k of ['API_URL', 'ADMIN_EMAIL', 'ADMIN_PASSWORD', 'STOCK_QUANTITY', 'OUT_OF_STOCK_QUANTITY', 'DELAY_MS']) {
  if (process.env[k] !== undefined) env[k] = process.env[k];
}
const SOURCES = { interio: 'godrejinterio', secure: 'godrejsecure' };
const MAX_CONSECUTIVE_FAILURES = 5;

const wholeNumber = (value, fallback, name) => {
  const n = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number, 0 or more`);
  return n;
};

// Ctrl+C: finish the current product, then stop. A second Ctrl+C stops at once.
const stop = new AbortController();
process.on('SIGINT', () => {
  if (stop.signal.aborted) removeOwnImages().finally(() => process.exit(130));
  console.log('\nStopping after the current product (press Ctrl+C again to stop now)');
  stop.abort();
});
const pause = (ms) => new Promise((resolve) => {
  if (stop.signal.aborted) { resolve(); return; }
  const timer = setTimeout(resolve, ms);
  stop.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

async function openSource(name) {
  const folder = SOURCES[name];
  if (!folder) throw new Error('--source must be interio or secure');
  const base = new URL(`../../${folder}/`, import.meta.url);
  const [db, models] = await Promise.all([
    import(new URL('database/connectDB.js', base)),
    import(new URL('model/product.schema.js', base)),
  ]);
  await db.connectDB();
  const uploads = models.Product.db.collection(`${name}_uploads`);
  await uploads.createIndex({ productKey: 1 }, { unique: true });
  return { name, uploads, close: db.disconnectDB, Product: models.Product, ProductLink: models.ProductLink };
}

async function listCategories({ ProductLink, Product, uploads }) {
  const [links, saved, uploaded] = await Promise.all([
    ProductLink.aggregate([{ $unwind: '$categories' }, { $group: { _id: '$categories', n: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    Product.aggregate([{ $unwind: '$categories' }, { $group: { _id: '$categories', n: { $sum: 1 } } }]),
    uploads.aggregate([{ $match: { status: 'uploaded' } }, { $unwind: '$categories' }, { $group: { _id: '$categories', n: { $sum: 1 } } }]).toArray(),
  ]);
  const count = (list, id) => list.find((x) => x._id === id)?.n ?? 0;
  console.log('links  scraped  uploaded  category');
  for (const { _id, n } of links) {
    console.log(`${String(n).padStart(5)}  ${String(count(saved, _id)).padStart(7)}  ${String(count(uploaded, _id)).padStart(8)}  ${_id}`);
  }
}

async function uploadProduct(product, { api, uploads, category, settings }) {
  const { productKey } = product;
  const images = new ProductImages(productKey);
  const save = (set) => uploads.updateOne({ productKey }, { $set: { updatedAt: new Date(), ...set } }, { upsert: true });
  try {
    const mapped = mapProduct(product, settings);
    const main = await images.get(mapped.imageUrls);
    if (!main.length) throw new Error('No usable image');
    const files = await toFiles(main);
    const { product: created, existed } = await sendImages(files, (sized) => (
      api.createProduct(mapped.fields.slug, () => toForm(mapped, category._id, sized))));
    const record = {
      name: product.name, storeProductId: created._id, storeSlug: created.slug, storeCategoryId: category._id, storeCategory: category.name,
      categories: product.categories,
    };
    await save({ ...record, status: 'partial', error: 'variant images not finished' });

    // Variant photos have their own endpoint. Variants that already have photos are left alone.
    const problems = [];
    for (const [i, urls] of mapped.variantImageUrls.entries()) {
      const wanted = mapped.variants[i];
      const target = created.variants.find((v) => (wanted.sku ? v.sku === wanted.sku : v.name === wanted.name));
      if (!target) { problems.push(`${wanted.name}: not found in the store`); continue; }
      if (target.images?.length) continue;
      try {
        const variantFiles = await toFiles(await images.get(urls));
        if (!variantFiles.length) { problems.push(`${wanted.name}: no usable image`); continue; }
        await sendImages(variantFiles, (sized) => api.setVariantImages(created._id, target._id, () => {
          const form = new FormData();
          sized.forEach((f) => form.append('images', f));
          return form;
        }));
      } catch (e) {
        if (e.loginFailed) throw e;
        problems.push(`${wanted.name}: ${e.message}`);
      }
    }
    await save(problems.length
      ? { status: 'partial', error: problems.join('; ') }
      : { status: 'uploaded', error: null, uploadedAt: new Date() });
    return { existed, problems, created, images: main.length, variants: mapped.variants.length };
  } catch (e) {
    const known = await uploads.findOne({ productKey });
    await save({ name: product.name, error: e.message, status: known?.storeProductId ? 'partial' : 'failed' });
    throw e;
  } finally {
    await images.remove();
  }
}

async function uploadCategory(source, api, { categoryName, categoryId, limit, dryRun, settings, delayMs }) {
  const { Product, uploads } = source;
  const category = await api.subcategory(categoryId);
  const keys = (await Product.find({ categories: categoryName }, 'productKey').sort({ _id: 1 }).lean()).map((p) => p.productKey);
  if (!keys.length) throw new Error(`No scraped products with category "${categoryName}". Scrape it first, and use --list to see the exact names`);
  const uploaded = new Set(await uploads.distinct('productKey', { status: 'uploaded' }));
  const waiting = keys.filter((k) => !uploaded.has(k));
  const todo = waiting.slice(0, limit || undefined);
  console.log(`Category "${categoryName}" -> store category "${category.name}"`);
  console.log(`${keys.length} scraped, ${keys.length - waiting.length} already uploaded, ${todo.length} to upload${dryRun ? ' (dry run, nothing is uploaded)' : ''}`);

  const count = { uploaded: 0, partial: 0, failed: 0 };
  let streak = 0;
  for (const [i, productKey] of todo.entries()) {
    if (stop.signal.aborted) break;
    const tag = `[${i + 1}/${todo.length}]`;
    const product = await Product.findOne({ productKey }).lean();
    if (!product) continue; // deleted meanwhile
    try {
      if (dryRun) {
        const { variants } = mapProduct(product, settings);
        console.log(tag, product.name.slice(0, 90), `(${variants.length} variant${variants.length > 1 ? 's' : ''})`);
        continue;
      }
      const done = await uploadProduct(product, { api, uploads, category, settings });
      streak = 0;
      const what = `${product.name.slice(0, 80)} (${done.variants} variant${done.variants > 1 ? 's' : ''}, ${done.images} images)`;
      console.log(tag, done.problems.length ? 'PARTIAL' : done.existed ? 'LINKED' : 'UPLOADED', what);
      done.problems.forEach((p) => console.log(`    ${p}`));
      count[done.problems.length ? 'partial' : 'uploaded']++;
    } catch (e) {
      streak++;
      count.failed++;
      console.error(tag, 'FAILED', product.name.slice(0, 80), '-', e.message);
      if (e.loginFailed) throw new Error('Stopped: the store login no longer works');
      if (!dryRun && streak >= MAX_CONSECUTIVE_FAILURES) throw new Error(`Stopped after ${streak} failures in a row`);
    }
    if (!dryRun && i < todo.length - 1) await pause(delayMs);
  }
  if (!dryRun) console.log(`Done: ${count.uploaded} uploaded, ${count.partial} partly uploaded, ${count.failed} failed`);
  if (count.failed || count.partial) process.exitCode = 1;
}

let source;
try {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' }, list: { type: 'boolean' }, 'store-categories': { type: 'boolean' },
      category: { type: 'string' }, 'category-id': { type: 'string' },
      limit: { type: 'string' }, 'dry-run': { type: 'boolean', default: false },
    },
  });
  const limit = wholeNumber(values.limit, 0, '--limit');
  const settings = {
    stock: wholeNumber(env.STOCK_QUANTITY, 50, 'STOCK_QUANTITY'),
    outOfStock: wholeNumber(env.OUT_OF_STOCK_QUANTITY, 50, 'OUT_OF_STOCK_QUANTITY'),
  };
  const delayMs = wholeNumber(env.DELAY_MS, 5000, 'DELAY_MS');
  const store = () => new StoreApi({ url: env.API_URL, email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD });

  if (values['store-categories']) {
    for (const c of await store().subcategories()) console.log(`${c._id}  ${c.slug.padEnd(34)} ${c.name}`);
  } else if (values.list) {
    source = await openSource(values.source);
    await listCategories(source);
  } else {
    if (!values.category || !values['category-id']) throw new Error('Give --source, --category and --category-id (or --list / --store-categories)');
    if (!SOURCES[values.source]) throw new Error('--source must be interio or secure');
    const api = store();
    await api.login();
    source = await openSource(values.source);
    if (!values['dry-run']) await removeLeftovers();
    await uploadCategory(source, api, {
      categoryName: values.category, categoryId: values['category-id'], limit, dryRun: values['dry-run'], settings, delayMs,
    });
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await removeOwnImages();
  await source?.close();
}
