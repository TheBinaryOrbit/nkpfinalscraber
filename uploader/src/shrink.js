// Servers in front of the store refuse big requests (413). Then the images are made smaller and sent again.
import sharp from 'sharp';

// Total size of the images of one request, tried in this order after a 413.
const BUDGETS = [900, 450, 225, 110].map((kb) => kb * 1024);
// Longest side and quality, best first.
const STEPS = [[2000, 85], [1600, 82], [1400, 78], [1200, 75], [1000, 72], [800, 68], [600, 62], [500, 55]];

let budget = Infinity; // remembered for the rest of the run, so the next products fit at once

const total = (files) => files.reduce((sum, f) => sum + f.size, 0);

async function shrinkOne(file, maxBytes) {
  if (file.size <= maxBytes) return file;
  const input = Buffer.from(await file.arrayBuffer());
  let smallest = file;
  for (const [side, quality] of STEPS) {
    const bytes = await sharp(input).rotate()
      .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
      .webp({ quality }).toBuffer();
    if (bytes.length < smallest.size) smallest = new File([bytes], file.name.replace(/\.\w+$/, '.webp'), { type: 'image/webp' });
    if (smallest.size <= maxBytes) break;
  }
  return smallest;
}

// Small images stay as they are, and what they do not use goes to the big ones. Order is kept.
async function shrinkTo(files, max) {
  if (total(files) <= max) return files;
  const out = new Map();
  let left = max;
  const smallestFirst = [...files].sort((a, b) => a.size - b.size);
  for (const [i, file] of smallestFirst.entries()) {
    const small = await shrinkOne(file, left / (files.length - i));
    out.set(file, small);
    left -= small.size;
  }
  return files.map((f) => out.get(f));
}

// A server may also cut the connection in the middle of a request that is too big.
const tooLarge = (e, size) => e.status === 413 || (e.cutOff && size > BUDGETS[0]);

// Calls send(files); after a 413 again with smaller images, until the store takes them.
export async function sendImages(files, send) {
  let sending = await shrinkTo(files, budget);
  for (;;) {
    const size = total(sending);
    try {
      return await send(sending);
    } catch (e) {
      if (!tooLarge(e, size)) throw e;
      let next = null;
      for (const max of BUDGETS.filter((b) => b < size)) {
        const smaller = await shrinkTo(files, max);
        if (total(smaller) < size) { next = { max, smaller }; break; }
      }
      if (!next) {
        e.message += ' (even with the smallest images)';
        throw e;
      }
      console.log(`    request too large, images made smaller: ${Math.round(size / 1024)} KB -> ${Math.round(total(next.smaller) / 1024)} KB`);
      if (e.status === 413) budget = Math.min(budget, next.max);
      sending = next.smaller;
    }
  }
}
