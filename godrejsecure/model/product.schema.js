import mongoose from 'mongoose';

const { Schema } = mongoose;
const { Mixed } = Schema.Types;
const plain = { _id: false };

// Work queue: one entry per product link found on the site.
const productLinkSchema = new Schema({
  name: String,
  mainimage: String,
  producturl: { type: String, required: true },
  urlKey: { type: String, required: true, unique: true }, // lower-case path, so the same link is never queued twice
  productId: { type: String, required: true },
  categories: [String],
  status: { type: String, enum: ['pending', 'done', 'duplicate', 'failed'], default: 'pending', index: true },
  error: String,
  attempts: { type: Number, default: 0 },
  productKey: String,
}, { timestamps: true, collection: 'secure_links' });

const imageSchema = new Schema({ url: String, type: { type: String }, alt: String }, plain);

const variantSchema = new Schema({
  sku: { type: String, required: true },
  productId: String,
  itemCode: String,
  modelName: String,
  hsn: String,
  name: String,
  url: String,
  urlKey: String,
  options: Mixed, // { Colour: 'Ivory', 'Capacity (Litre)': '8' }
  price: new Schema({ mrp: Number, sale: Number, discountPercent: Number, currency: String, location: String }, plain),
  inStock: Boolean,
  variantGroups: Mixed, // raw, only if the site starts grouping variants
  shortDescription: String,
  description: String,
  features: [new Schema({ title: String, text: String, image: String }, plain)],
  dimensions: new Schema({ width: Number, height: Number, depth: Number, unit: String }, plain),
  weightKg: Number,
  warranty: String,
  details: Mixed, // specifications exactly as shown on the site
  images: [imageSchema],
  videos: [String],
  labels: [String],
  seo: new Schema({ title: String, description: String }, plain),
  priceHistory: [new Schema({ mrp: Number, sale: Number, date: Date }, plain)], // price when first scraped; the auditor does not change it
}, { _id: false, minimize: false });

// One document per product, same shape as godrejinterio. Godrej Secure sells each colour or size as its own
// product, so variants holds one entry.
const productSchema = new Schema({
  productKey: { type: String, required: true, unique: true }, // product id on shop.godrejsecure.com
  name: String,
  brand: String,
  categories: [String],
  mainwebcategoryid: { type: Mixed, default: null }, // yours: the scraper never writes it
  mainImage: String,
  description: String,
  faqs: [new Schema({ question: String, answer: String }, plain)],
  sourceUrl: String,
  variants: [variantSchema],
  scrapedAt: Date,
}, { timestamps: true, collection: 'secure_products', minimize: false });

productSchema.index({ 'variants.sku': 1 });
productSchema.index({ 'variants.urlKey': 1 });
productSchema.index({ 'variants.productId': 1 });

// One entry per price change found by the auditor. Products themselves are never changed.
const priceChangeSchema = new Schema({
  productKey: String,
  sku: String,
  name: String,
  url: String,
  scraped: new Schema({ mrp: Number, sale: Number }, plain), // price saved on the product
  old: new Schema({ mrp: Number, sale: Number }, plain), // price at the previous check
  new: new Schema({ mrp: Number, sale: Number }, plain),
  salePercent: Number, // change of the selling price: -10 means 10% cheaper
  detectedAt: { type: Date, index: true },
}, { collection: 'secure_price_changes' });

priceChangeSchema.index({ sku: 1, detectedAt: -1 });

// When each product was last audited, kept apart from the product.
const auditStateSchema = new Schema({
  productKey: { type: String, required: true, unique: true },
  lastAuditedAt: Date,
  problem: String,
}, { collection: 'secure_audit_state' });

export const AuditState = mongoose.model('AuditState', auditStateSchema);
export const PriceChange = mongoose.model('PriceChange', priceChangeSchema);
export const ProductLink = mongoose.model('ProductLink', productLinkSchema);
export const Product = mongoose.model('Product', productSchema);
