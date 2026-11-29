// Turns a scraped product into the store's fields, within the limits of its product validator.
const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

// Cut at a word, without a dangling separator.
export function cut(value, max) {
  const s = clean(value);
  if (s.length <= max) return s;
  const head = s.slice(0, max + 1);
  const at = head.lastIndexOf(' ');
  return (at > max * 0.5 ? head.slice(0, at) : s.slice(0, max)).replace(/[\s|,;:&/\-–—(]+$/, '');
}

export const slugify = (value) => clean(value).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// Ends with the product key, so it is unique and always the same for one product.
export function slugOf(product) {
  const key = slugify(product.productKey).slice(0, 60);
  const name = slugify(product.name).slice(0, 119 - key.length).replace(/-+$/, '');
  return [name, key].filter(Boolean).join('-');
}

// Two decimals at most; MRP is never below the selling price.
function prices(price) {
  const round = (n) => Math.round(Number(n) * 100) / 100;
  const salePrice = round(price?.sale);
  if (!(salePrice > 0)) return null;
  const mrp = round(price?.mrp);
  return { originalPrice: mrp >= salePrice ? mrp : salePrice, salePrice };
}

// Godrej's own shop terms, which may not be true for this store.
const SHOP_TERMS = /shipping charge|service ?charge|installation\s*(&|and)\s*demo|demo\s*(&|and)\s*installation|delivery time/i;

// Spec rows of one variant: Map of label -> value. Long texts are returned apart, for the description.
function specsOf(variant) {
  const rows = new Map();
  const long = new Map();
  const { width, height, depth } = variant.dimensions ?? {};
  if (width && height && depth) rows.set('Dimensions (W x H x D)', `${width} x ${height} x ${depth} cm`);
  if (variant.weightKg) rows.set('Weight', `${variant.weightKg} kg`);
  if (variant.warranty) rows.set('Warranty', cut(variant.warranty, 500));
  for (const tab of Object.values(variant.details ?? {})) {
    for (const [rawLabel, rawValue] of Object.entries(tab ?? {})) {
      const label = cut(rawLabel.replace(/\s*:\s*$/, ''), 80);
      const value = clean(rawValue);
      if (!label || !value || SHOP_TERMS.test(label) || /^(-|na|n\/a|null)$/i.test(value)) continue;
      if (rows.has('Dimensions (W x H x D)') && /^dimensions? w x h x d\b/i.test(label)) continue;
      if (rows.has('Weight') && /^weight\b/i.test(label)) continue;
      if (rows.has('Warranty') && /^warranty$/i.test(label)) continue;
      if (value.length > 500) long.set(label, value);
      else if (![...rows.keys()].some((k) => k.toLowerCase() === label.toLowerCase())) rows.set(label, value);
    }
  }
  return { rows, long };
}

const toRows = (map, max) => [...map].slice(0, max).map(([label, value]) => ({ label, value }));

function variantName(variant, index) {
  const parts = Object.entries(variant.options ?? {}).filter(([, v]) => clean(v)).map(([k, v]) => {
    if (/mirror/i.test(k) && /^plain$/i.test(v)) return 'With Mirror';
    return /^[\d.]+$/.test(clean(v)) ? `${clean(k)} ${clean(v)}` : clean(v);
  });
  return cut(parts.join(' / ') || variant.name || `Option ${index + 1}`, 120);
}

function description(product, lead, long) {
  const blocks = [];
  if (clean(product.name).length > 160) blocks.push(clean(product.name));
  if (clean(lead.description)) blocks.push(clean(lead.description));
  for (const f of lead.features ?? []) {
    const block = [clean(f.title), clean(f.text)].filter(Boolean).join('\n');
    if (block) blocks.push(block);
  }
  for (const [label, value] of long) blocks.push(`${label}\n${value}`);
  return blocks.join('\n\n').slice(0, 20000).trim();
}

function tagsOf(product, rows) {
  const useful = /colou?r|finish|material|door type|mounting|lock type|type of lock|capacity/i;
  const values = [
    product.brand,
    ...(product.categories ?? []).flatMap((c) => c.split('/')).map((c) => c.replace(/-/g, ' ')),
    ...[...rows].filter(([k, v]) => useful.test(k) && v.length <= 30 && !/^(yes|no|none|[\d.]+)$/i.test(v)).map(([, v]) => v),
  ];
  return [...new Set(values.map((v) => clean(v).toLowerCase()).filter((v) => v && v.length <= 40))].slice(0, 25);
}

// Meta tags are written here: the source site's mention its own shop, free delivery and EMI offers.
function metaOf(name, lead, text) {
  const metaTitle = `Buy ${name} Online`.length <= 70 ? `Buy ${name} Online` : cut(name, 70);
  const about = [clean(lead.shortDescription), clean(lead.description)].filter(Boolean);
  const start = about[1]?.startsWith(about[0]?.slice(0, 60)) ? about.slice(1) : about;
  const shortName = name.length <= 70 ? name : cut(name, 70);
  return { metaTitle, metaDescription: cut(`${shortName}. ${start.join('. ') || clean(text)}`.replace(/\.\.+/g, '.'), 160) };
}

export function mapProduct(product, { stock, outOfStock }) {
  const all = product.variants ?? [];
  if (all.length > 50) throw new Error(`${all.length} variants, the store allows 50`);
  const sellable = all.map((v) => ({ v, price: prices(v.price) })).filter((x) => x.price);
  if (!sellable.length) throw new Error('No variant has a price');
  const lead = (sellable.find((x) => x.v.url && x.v.url === product.sourceUrl) ?? sellable[0]).v;
  const specs = new Map(sellable.map(({ v }) => [v, specsOf(v)]));
  const leadSpecs = specs.get(lead);

  // Rows every variant shares go on the product; rows that differ go on the variants.
  const shared = new Map([...leadSpecs.rows].filter(([k, value]) => sellable.every(({ v }) => specs.get(v).rows.get(k) === value)));
  const names = new Map();
  const skus = new Set();
  const variants = sellable.map(({ v, price }, i) => {
    const attributes = new Map();
    for (const [k, value] of Object.entries(v.options ?? {})) if (clean(value) && clean(k)) attributes.set(cut(k, 80), cut(value, 500));
    const inAttributes = (label) => [...attributes.keys()].some((k) => k.toLowerCase() === label.toLowerCase());
    for (const [k, value] of specs.get(v).rows) if (!shared.has(k) && !inAttributes(k)) attributes.set(k, value);
    let name = variantName(v, i);
    names.set(name, (names.get(name) ?? 0) + 1);
    if (names.get(name) > 1) name = `${cut(name, 110)} (${names.get(name)})`;
    const sku = clean(v.sku).toUpperCase().slice(0, 60);
    const unique = sku && !skus.has(sku);
    if (unique) skus.add(sku);
    return {
      name,
      ...(unique && { sku }),
      ...price,
      attributes: toRows(attributes, 20),
      inventory: { quantity: v.inStock === false ? outOfStock : stock, allowBackorder: false },
      isDefault: v === lead,
      isActive: true,
    };
  });
  // A detail shown as a variant attribute is not repeated on the product.
  const attributeLabels = new Set(variants.flatMap((v) => v.attributes.map((a) => a.label.toLowerCase())));
  for (const k of [...shared.keys()]) if (attributeLabels.has(k.toLowerCase())) shared.delete(k);

  const name = cut(product.name, 160);
  const text = description(product, lead, leadSpecs.long);
  const urls = (v) => (v.images ?? []).map((i) => i.url);
  const primary = (v) => (v.images ?? []).find((i) => i.type === 'primary')?.url;
  const fields = {
    name,
    slug: slugOf(product),
    sku: clean(lead.sku).toUpperCase().slice(0, 60),
    shortDescription: cut(lead.shortDescription || lead.description, 300),
    description: text,
    ...prices(lead.price),
    status: 'DRAFT',
    isFeatured: false,
    isEnquiryOnly: false,
    ...metaOf(name, lead, text),
  };
  return {
    fields,
    tags: tagsOf(product, leadSpecs.rows),
    productDetails: toRows(shared, 50),
    variants,
    imageUrls: [product.mainImage, primary(lead), ...urls(lead)],
    // A single variant needs no images of its own: the product's are shown.
    variantImageUrls: sellable.length > 1 ? sellable.map(({ v }) => [primary(v), ...urls(v)]) : [],
  };
}

export function toForm({ fields, tags, productDetails, variants }, categoryId, files) {
  const form = new FormData();
  for (const [k, v] of Object.entries({ ...fields, categoryId })) if (v !== '' && v != null) form.append(k, String(v));
  form.append('tags', JSON.stringify(tags));
  form.append('productDetails', JSON.stringify(productDetails));
  form.append('variants', JSON.stringify(variants));
  for (const f of files) form.append('images', f);
  return form;
}
