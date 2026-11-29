// Monthly price auditor.
//
// node src/auditor.js audit                  check every saved product and update its last audit date
// node src/auditor.js audit --dry-run        show changes without saving anything
// node src/auditor.js audit --limit 5        only 5 products, longest unaudited first
// node src/auditor.js report [--days 31]     list saved price changes
//
// Products are only read, never changed. Each price change is saved as a record in
// interio_price_changes and in a file under data/audits/.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connectDB, disconnectDB } from '../database/connectDB.js';
import { AuditState, PriceChange, Product } from '../model/product.schema.js';
import { fetchPage, MAX_CONSECUTIVE_FAILURES, PRODUCT_DELAY_MS, sleep } from './scraper.js';

const AUDIT_DIR = process.env.AUDIT_DIR || fileURLToPath(new URL('../data/audits', import.meta.url));
const daysAgo = (n) => new Date(Date.now() - n * 86400000);
const rupees = (n) => (n == null ? '-' : `₹${n.toLocaleString('en-IN')}`);
const percent = (n) => (n == null ? '' : ` (${n > 0 ? '+' : ''}${n}%)`);

// Current prices by SKU. One page lists all variants; other links are tried only if some are missing.
async function currentPrices(product) {
  const prices = new Map();
  const links = new Set([product.sourceUrl, ...product.variants.map((v) => v.url)].filter(Boolean));
  let pageError;
  let failures = 0;
  for (const link of links) {
    if (product.variants.every((v) => prices.has(v.sku)) || failures >= 3) break;
    try {
      for (const v of (await fetchPage(link)).variants) if (v.price.sale > 0 && !prices.has(v.sku)) prices.set(v.sku, v.price);
    } catch (e) {
      pageError = e;
      failures++;
    }
  }
  if (!prices.size) throw pageError ?? new Error('No prices found');
  return prices;
}

// The last price we know for each SKU: the newest recorded change, or else the scraped price.
// Without this, one change would be reported again every month.
async function knownPrices(product) {
  const known = new Map(product.variants.map((v) => [v.sku, v.price ?? {}]));
  const records = await PriceChange.find({ sku: { $in: [...known.keys()] }, productKey: product.productKey })
    .sort({ detectedAt: 1, _id: 1 }).lean();
  for (const r of records) known.set(r.sku, r.new);
  return known;
}

async function auditProduct(product, dryRun) {
  const prices = await currentPrices(product);
  const known = await knownPrices(product);
  const missing = product.variants.filter((v) => !prices.has(v.sku)).map((v) => v.sku);
  if (missing.length === product.variants.length) throw new Error(`None of its variants are on the page any more: ${missing.join(', ')}`);
  const changes = [];
  for (const v of product.variants) {
    const now = prices.get(v.sku);
    const before = known.get(v.sku);
    if (!now || (now.sale === before.sale && now.mrp === before.mrp)) continue;
    const change = {
      productKey: product.productKey, sku: v.sku, name: v.name, url: v.url,
      scraped: { mrp: v.price?.mrp, sale: v.price?.sale },
      old: { mrp: before.mrp, sale: before.sale }, new: { mrp: now.mrp, sale: now.sale },
      salePercent: before.sale ? Math.round((now.sale / before.sale - 1) * 1000) / 10 : null, detectedAt: new Date(),
    };
    if (!dryRun) await PriceChange.create(change);
    changes.push(change);
  }
  return { changes, problem: missing.length ? `Not on the site any more: ${missing.join(', ')}` : null };
}

const saveState = (productKey, problem, checked) => AuditState.updateOne({ productKey }, {
  $set: { ...(checked && { lastAuditedAt: new Date() }), ...(problem && { problem }) },
  ...(!problem && { $unset: { problem: '' } }),
}, { upsert: true });

async function saveFile(startedAt, count, changes, problems) {
  await mkdir(AUDIT_DIR, { recursive: true });
  const file = path.join(AUDIT_DIR, `audit-${startedAt.toISOString().replace(/[:.]/g, '-')}.json`);
  await writeFile(file, `${JSON.stringify({ startedAt, finishedAt: new Date(), summary: count, changes, problems }, null, 2)}\n`);
  console.log(`Audit file: ${file}`);
}

const describe = (c) => `${c.sku} ${c.name}: ${rupees(c.old.sale)} -> ${rupees(c.new.sale)}${percent(c.salePercent)}`
  + (c.old.mrp === c.new.mrp ? '' : `, MRP ${rupees(c.old.mrp)} -> ${rupees(c.new.mrp)}`);

async function audit({ limit, dryRun }) {
  const startedAt = new Date();
  const fields = 'productKey name sourceUrl variants.sku variants.name variants.url variants.price';
  const audited = new Map((await AuditState.find().lean()).map((a) => [a.productKey, a.lastAuditedAt?.getTime() ?? 0]));
  const last = (p) => audited.get(p.productKey) ?? 0;
  const saved = await Product.find({}, fields).sort({ _id: 1 }).lean();
  const products = saved.sort((a, b) => last(a) - last(b)).slice(0, limit || undefined);
  console.log(`${products.length} product(s) to audit${dryRun ? ' (dry run, nothing is saved)' : ''}`);
  const count = { checked: 0, changed: 0, up: 0, down: 0, failed: 0 };
  const allChanges = [];
  const problems = [];
  let streak = 0;
  try {
    for (const [i, product] of products.entries()) {
      const { productKey, name, sourceUrl } = product;
      const tag = `[${i + 1}/${products.length}]`;
      let result;
      let error;
      try { result = await auditProduct(product, dryRun); } catch (e) { error = e; }
      const problem = error?.message ?? result.problem;
      if (problem) problems.push({ productKey, name, url: sourceUrl, problem });
      if (error) {
        streak++;
        count.failed++;
        console.error(tag, 'FAIL   ', productKey, '-', error.message);
      } else {
        streak = 0;
        count.checked++;
        console.log(tag, result.changes.length ? 'CHANGED' : 'SAME   ', productKey, name);
        for (const c of result.changes) {
          console.log(`    ${describe(c)}`);
          allChanges.push(c);
          count.changed++;
          if (c.salePercent > 0) count.up++;
          if (c.salePercent < 0) count.down++;
        }
        if (problem) console.log(`    ${problem}`);
      }
      if (!dryRun) await saveState(productKey, problem, !error); // the last audit date moves only when the price was really checked
      if (streak >= MAX_CONSECUTIVE_FAILURES) throw new Error(`Stopped after ${streak} failures in a row: blocked, offline, or the site changed`);
      if (i < products.length - 1) await sleep(PRODUCT_DELAY_MS);
    }
  } finally {
    if (!dryRun && products.length) await saveFile(startedAt, count, allChanges, problems);
  }
  console.log(`Done: ${count.checked} checked, ${count.changed} variant price(s) changed (${count.up} up, ${count.down} down), ${count.failed} failed`);
}

async function report({ days }) {
  const changes = await PriceChange.find({ detectedAt: { $gte: daysAgo(days) } }).sort({ detectedAt: -1 }).lean();
  console.log(`${changes.length} price change(s) in the last ${days} days`);
  for (const c of changes) console.log(c.detectedAt.toISOString().slice(0, 10), describe(c));
  const problems = await AuditState.find({ problem: { $exists: true } }).lean();
  if (problems.length) console.log(`\n${problems.length} product(s) need a look:`);
  for (const p of problems) console.log(`${p.productKey} - ${p.problem}`);
}

try {
  const { positionals: [command], values } = parseArgs({
    allowPositionals: true,
    options: {
      limit: { type: 'string', default: '0' }, days: { type: 'string', default: '31' },
      force: { type: 'boolean' }, 'dry-run': { type: 'boolean', default: false },
    },
  });
  const limit = Number(values.limit);
  const days = Number(values.days);
  if (!Number.isInteger(limit) || limit < 0) throw new Error('--limit must be a whole number');
  if (!Number.isInteger(days) || days < 1) throw new Error('--days must be a whole number of at least 1');
  if (!['audit', 'report'].includes(command)) throw new Error('Use: audit | report');
  await connectDB();
  if (command === 'audit') await audit({ limit, dryRun: values['dry-run'] });
  else await report({ days });
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await disconnectDB();
}
