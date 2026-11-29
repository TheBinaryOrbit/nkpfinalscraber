// Downloads product images to uploader/temp and deletes them again.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEMP_DIR = process.env.UPLOADER_TEMP || fileURLToPath(new URL('../temp', import.meta.url));
const RUN_DIR = path.join(TEMP_DIR, String(process.pid)); // own folder, so two uploaders can run side by side
export const MAX_IMAGES = 5;
const MAX_BYTES = 5 * 1024 * 1024;
const HOSTS = ['interio.com', 'godrej-prod-media.s3.ap-south-1.amazonaws.com'];
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130 Safari/537.36' };

// The type comes from the bytes: servers and file names are sometimes wrong.
function typeOf(b) {
  const ascii = (from, to) => b.toString('latin1', from, to);
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return ['image/jpeg', '.jpg'];
  if (ascii(1, 4) === 'PNG') return ['image/png', '.png'];
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return ['image/webp', '.webp'];
  if (ascii(0, 4) === 'GIF8') return ['image/gif', '.gif'];
  if (ascii(4, 8) === 'ftyp' && /avi[fs]/.test(ascii(8, 12))) return ['image/avif', '.avif'];
  return null;
}

async function fetchBytes(url) {
  for (let attempt = 1; ; attempt++) {
    let error;
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(60000) });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      error = new Error(`HTTP ${res.status}`);
      error.permanent = res.status < 500 && res.status !== 429;
    } catch (e) {
      error = e;
    }
    if (error.permanent || attempt >= 3) throw error;
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
}

const hashOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

// interio.com answers a missing image with a placeholder picture instead of an error,
// so ask for one that cannot exist and remember what comes back.
let placeholder;
const interioPlaceholder = () => {
  placeholder ??= fetchBytes('https://interio.com/media/catalog/product/no/such/uploader-check.jpg').then(hashOf)
    .catch((e) => {
      if (e.permanent) return null; // a real error now: missing images are reported properly
      placeholder = undefined;
      throw new Error('could not check for placeholder images');
    });
  return placeholder;
};

async function download(url, dir, name) {
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' || !HOSTS.includes(hostname)) throw new Error('unexpected image address');
  const bytes = await fetchBytes(url);
  const hash = hashOf(bytes);
  if (hostname === 'interio.com' && hash === await interioPlaceholder()) throw new Error('missing, the site sent a placeholder');
  if (bytes.length > MAX_BYTES) throw new Error('over 5 MB');
  const type = typeOf(bytes);
  if (!type) throw new Error('not a supported image');
  const file = path.join(dir, `${name}${type[1]}`);
  await writeFile(file, bytes);
  return { file, mime: type[0], hash };
}

// One folder per product. Each address is downloaded once, even if several variants share it.
export class ProductImages {
  #dir; #done = new Map();

  constructor(productKey) {
    this.#dir = path.join(RUN_DIR, productKey.replace(/[^\w-]+/g, '_'));
  }

  // The first MAX_IMAGES usable images of the list.
  async get(urls) {
    await mkdir(this.#dir, { recursive: true });
    const out = [];
    for (const url of new Set(urls.filter(Boolean))) {
      if (out.length >= MAX_IMAGES) break;
      if (!this.#done.has(url)) {
        const image = await download(url, this.#dir, String(this.#done.size + 1)).catch((e) => {
          console.log(`    image skipped (${e.message}): ${url}`);
          return null;
        });
        this.#done.set(url, image);
      }
      const image = this.#done.get(url);
      if (image && !out.some((o) => o.hash === image.hash)) out.push(image); // same picture under two addresses
    }
    return out;
  }

  remove() {
    return rm(this.#dir, { recursive: true, force: true });
  }
}

export const removeOwnImages = () => rm(RUN_DIR, { recursive: true, force: true });

// Folders of earlier runs that were killed; a run that is still going keeps its images.
export async function removeLeftovers() {
  for (const name of await readdir(TEMP_DIR).catch(() => [])) {
    if (!/^\d+$/.test(name)) continue;
    try {
      process.kill(Number(name), 0); // only checks whether that process exists
    } catch (e) {
      if (e.code === 'ESRCH') await rm(path.join(TEMP_DIR, name), { recursive: true, force: true });
    }
  }
}

export async function toFiles(images) {
  return Promise.all(images.map(async ({ file, mime }) => new File([await readFile(file)], path.basename(file), { type: mime })));
}
