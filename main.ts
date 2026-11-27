// Squeeze — a zopfli-style lossless PNG re-encoder.
//
// Pure Node.js standard library. Takes 1280x720 screenshots from
// MAKEFUN_INPUT_DIR/<id>/image.png and writes the smallest lossless
// re-encoding to MAKEFUN_OUTPUT_DIR/<id>/image.png.
//
// How each picture is handled:
//   1. Decode to RGBA (bit depth 8, non-interlaced, colour types 0/2/3/4/6).
//   2. Look at what the picture actually contains: is it opaque, is it
//      grey, how many distinct colours does it have, and is there a single
//      fully transparent colour that could serve as a tRNS key?
//   3. From that, list every form the picture could be stored in: a palette
//      form (ordered by frequency, and again by brightness) when the colour
//      count fits, plus the plain channel form (grey / grey+alpha / RGB /
//      RGBA, with tRNS when a transparent key exists).
//   4. For every form, try several per-row filter strategies (each fixed
//      filter, minimum absolute sum, fewest adjacent byte pairs, and a
//      brute-force pick that compresses each row's five options and keeps
//      the shortest). Screen all of them with zlib level 6 and keep the
//      cheapest, counting PLTE/tRNS overhead.
//   5. Re-encode the winner twice — once with zlib level 9, once with a
//      home-grown optimal-parse deflate — and keep whichever is smaller.
//   6. Decode the result and compare every pixel before writing anything.
//
// Everything is deterministic: the amount of work per picture is fixed,
// there is no clock and no randomness anywhere in the pipeline.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const PNG_MAGIC = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const BYTES_PER_PIXEL = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---------- checksums ----------

// CRC-32 with the PNG polynomial, table built once at startup.
function buildCrcTable() {
  const table = new Int32Array(256);
  for (let value = 0; value < 256; value++) {
    let c = value;
    for (let bit = 0; bit < 8; bit++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[value] = c;
  }
  return table;
}
const CRC_TABLE = buildCrcTable();

function crcOf(buf, from = 0, to = buf.length) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// Adler-32 for the zlib wrapper, processed in 5552-byte blocks so the
// running sums never overflow before the modulo.
function adlerOf(buf) {
  let a = 1, b = 0, i = 0;
  while (i < buf.length) {
    const stop = Math.min(buf.length, i + 5552);
    while (i < stop) { a += buf[i]; b += a; i++; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- PNG assembly ----------

function textBytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// Serialise a list of {type, data} chunks into a complete PNG file.
function assemblePng(chunks) {
  let total = PNG_MAGIC.length;
  for (const chunk of chunks) total += 12 + chunk.data.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set(PNG_MAGIC, 0);
  let at = PNG_MAGIC.length;
  for (const chunk of chunks) {
    view.setUint32(at, chunk.data.length);
    out.set(textBytes(chunk.type), at + 4);
    out.set(chunk.data, at + 8);
    view.setUint32(at + 8 + chunk.data.length, crcOf(out, at + 4, at + 8 + chunk.data.length));
    at += 12 + chunk.data.length;
  }
  return out;
}

function ihdrBytes(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d; // compression, filter and interlace bytes stay 0
}

// IHDR, optional PLTE / tRNS, a single IDAT, IEND.
function renderPng(width, height, form, idat) {
  const chunks = [{ type: 'IHDR', data: ihdrBytes(width, height, form.colourType) }];
  if (form.plte !== null) chunks.push({ type: 'PLTE', data: form.plte });
  if (form.trns !== null) chunks.push({ type: 'tRNS', data: form.trns });
  chunks.push({ type: 'IDAT', data: idat });
  chunks.push({ type: 'IEND', data: new Uint8Array(0) });
  return assemblePng(chunks);
}

// ---------- PNG decoding ----------

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode a PNG (8-bit, non-interlaced, colour types 0/2/3/4/6) to RGBA.
// Returns {ok: true, width, height, rgba} or {ok: false, why}.
function decodePng(bytes) {
  if (!(bytes instanceof Uint8Array)) return { ok: false, why: 'not bytes' };
  if (bytes.length < 8 || PNG_MAGIC.some((b, i) => bytes[i] !== b)) return { ok: false, why: 'bad signature' };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null, palette = null, trns = null;
  const idatParts = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) return { ok: false, why: 'bytes after IEND' };
    if (at + 12 > bytes.length) return { ok: false, why: 'chunk cut short' };
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return { ok: false, why: 'chunk length overrun' };
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crcOf(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return { ok: false, why: type + ' CRC' };
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) return { ok: false, why: 'bad IHDR' };
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.depth !== 8 || !Object.hasOwn(BYTES_PER_PIXEL, header.colourType) || header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) return { ok: false, why: 'unsupported IHDR' };
    } else if (type === 'PLTE') {
      if (palette !== null || header.colourType !== 3 || len === 0 || len % 3 !== 0 || len > 768) return { ok: false, why: 'bad PLTE' };
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return { ok: false, why: 'tRNS twice' };
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) return { ok: false, why: 'bad tRNS for palette' };
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return { ok: false, why: 'bad tRNS length' };
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return { ok: false, why: 'tRNS sample over 255' };
      } else return { ok: false, why: 'tRNS with type ' + ct };
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) return { ok: false, why: 'bad IEND' };
      ended = true;
    } else return { ok: false, why: 'chunk ' + type + ' not read' };
  }
  if (!ended || idatParts.length === 0 || header === null) return { ok: false, why: 'missing IEND/IDAT/IHDR' };
  const { width, height, colourType } = header;
  const bpp = BYTES_PER_PIXEL[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts), { maxOutputLength: expected + 1 });
  } catch (e) { return { ok: false, why: 'inflate: ' + String(e && e.message).split('\n')[0] }; }
  if (raw.length !== expected) return { ok: false, why: 'inflate length ' + raw.length + ' != ' + expected };
  // Undo the per-row filters.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return { ok: false, why: 'row ' + y + ' filter ' + ft };
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0); }
    else if (ft === 2) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0); }
    else if (ft === 3) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1); }
    else { for (let i = 0; i < stride; i++) { const a = i >= bpp ? samples[o + i - bpp] : 0, b = y > 0 ? samples[p + i] : 0, c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0; samples[o + i] = raw[src + i] + paethPredictor(a, b, c); } }
  }
  // Expand whatever colour type the file used into RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255; }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) { lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2]; lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255; }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return { ok: false, why: 'palette index ' + e };
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------- PNG row filters ----------

// Apply one of the five PNG filters to a row; `out` receives the filtered
// bytes (each value is a byte difference, so the arithmetic wraps mod 256
// through the Uint8Array assignment).
function applyFilter(kind, cur, prev, bpp, out) {
  const n = cur.length;
  if (kind === 0) out.set(cur);
  else if (kind === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); }
  else if (kind === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); }
  else if (kind === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); }
  else { for (let i = 0; i < n; i++) { const a = i >= bpp ? cur[i - bpp] : 0, b = prev === null ? 0 : prev[i], c = prev !== null && i >= bpp ? prev[i - bpp] : 0; out[i] = cur[i] - paethPredictor(a, b, c); } }
}

// Sum of absolute values, treating each byte as signed: the classic
// minimum-sum-of-absolute-differences filter heuristic.
function absSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// How many distinct adjacent byte pairs a filtered row contains; fewer
// distinct pairs usually means the row compresses better.
function pairCount(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

const SCREEN_OPTS = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768; // bytes of history offered as a dictionary
const BRUTE_LEVEL = 4; // zlib level used when scoring a single row

// ---------- image analysis ----------

// View RGBA bytes as 32-bit words so a whole pixel is one Map key.
function pixelWords(rgba) {
  const aligned = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.length >>> 2);
}

// What the picture holds: is every pixel opaque, is every pixel grey, and
// the full colour histogram when there are at most 256 distinct colours.
function describePixels(rgba) {
  const n = rgba.length >>> 2;
  const words = pixelWords(rgba);
  let opaque = true, grey = true;
  const counts = new Map();
  let overflow = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!overflow) {
      const w = words[i];
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) overflow = true;
        else counts.set(w, 1);
      } else counts.set(w, k + 1);
    }
  }
  const colours = overflow ? null : [...counts.keys()].map((w) => ({
    rgba: [w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff, (w >>> 24) & 0xff],
    word: w,
    count: counts.get(w),
  }));
  return { opaque, grey, colours };
}

// The one fully transparent colour (grey value or RGB) the picture may key
// on with tRNS — only when every non-opaque pixel is fully transparent,
// they all share one colour, and no opaque pixel uses that colour.
function findTransparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// Drop the RGBA pixels down to the sample layout of a colour type:
// 0 -> grey, 4 -> grey+alpha, 2 -> RGB, 6 -> RGBA unchanged.
function extractSamples(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette order for a trial: transparent entries first (lowest alpha
// first), then by brightness ('luminance') or by pixel count ('count'),
// ties broken by the colour word so the order is fully deterministic.
function orderPalette(colours, mode) {
  const luma = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0, ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (mode === 'luminance') return luma(x) - luma(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

// Build one palette form: PLTE bytes, tRNS bytes (up to the last entry that
// is not fully opaque), and the per-pixel palette index array.
function makePaletteForm(rgba, colours, mode) {
  const entries = orderPalette(colours, mode);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const words = pixelWords(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]);
  return { plte, trns, indices };
}

// Every form an image can be written in. Each form carries its colour type,
// bytes per pixel, sample bytes, PLTE / tRNS chunks, and the list of filter
// strategies worth trying for it.
function listForms(rgba) {
  const { opaque, grey, colours } = describePixels(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [mode, strategies] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]]) {
      const p = makePaletteForm(rgba, colours, mode);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: strategies });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : findTransparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: extractSamples(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// Bytes the PLTE / tRNS chunks add on top of the IDAT stream.
const formOverhead = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Filter `samples` row by row under one strategy: a fixed filter number, or
// 'minsum' / 'pairs' / 'brute' to pick the best filter per row (lowest
// filter number wins a tie). Returns the filtered stream, filter byte
// included at the start of every row.
function filterAll(samples, width, height, bpp, strategy) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof strategy === 'number') {
      raw[at] = strategy;
      applyFilter(strategy, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      applyFilter(t, cur, prev, bpp, trial[t]);
      let cost;
      if (strategy === 'minsum') cost = absSum(trial[t]);
      else if (strategy === 'pairs') cost = pairCount(trial[t], seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// Try every form x filter strategy, screening each with zlib level 6, and
// return the cheapest (the first one wins a tie) with its filtered data.
function chooseBest(rgba, width, height) {
  let best = null;
  for (const form of listForms(rgba)) {
    const overhead = formOverhead(form);
    for (const strategy of form.filters) {
      const data = filterAll(form.samples, width, height, form.bpp, strategy);
      const zlib = deflateSync(data, SCREEN_OPTS);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) best = { form, strategy, data, bytes };
    }
  }
  return best;
}

// ---------- DEFLATE: length / distance code tables (RFC 1951) ----------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function symbolForLength(len) {
  let s = 28;
  while (s > 0 && LEN_BASE[s] > len) s--;
  return { sym: 257 + s, extra: len - LEN_BASE[s], bits: LEN_EXTRA[s] };
}
function symbolForDistance(dist) {
  let s = 29;
  while (s > 0 && DIST_BASE[s] > dist) s--;
  return { sym: s, extra: dist - DIST_BASE[s], bits: DIST_EXTRA[s] };
}

// Precomputed (symbol, extra bits, extra value) per match length / distance,
// so the hot paths below never walk the tables.
const LEN_SYM = new Uint16Array(259), LEN_EBITS = new Uint8Array(259), LEN_EVAL = new Uint16Array(259);
for (let len = 3; len <= 258; len++) { const r = symbolForLength(len); LEN_SYM[len] = r.sym; LEN_EBITS[len] = r.bits; LEN_EVAL[len] = r.extra; }
const DIST_SYM = new Uint16Array(32769), DIST_EBITS = new Uint8Array(32769), DIST_EVAL = new Uint16Array(32769);
for (let d = 1; d <= 32768; d++) { const r = symbolForDistance(d); DIST_SYM[d] = r.sym; DIST_EBITS[d] = r.bits; DIST_EVAL[d] = r.extra; }

// ---------- length-limited Huffman code lengths (slot greedy) ----------
//
// Start every used symbol at maxLen; repeatedly shorten whichever code
// saves the most bits per extra Kraft slot, until the code is complete
// (Kraft sum 1). Checked against brute-force optima on small alphabets:
// always valid, within ~1% of optimal cost.
function limitLengths(freqs, maxLen) {
  const used = [];
  for (let s = 0; s < freqs.length; s++) if (freqs[s] > 0) used.push(s);
  const lens = new Uint8Array(freqs.length);
  const n = used.length;
  if (n === 0) return lens;
  if (n === 1) { lens[used[0]] = 1; return lens; }
  for (const s of used) lens[s] = maxLen;
  let slack = (1 << maxLen) - n;
  // Max-heap ordered by bits saved per slot, ties by lower symbol number.
  const heap = used.slice();
  const outranks = (a, b) => {
    const left = freqs[a] * (1 << (maxLen - lens[b]));
    const right = freqs[b] * (1 << (maxLen - lens[a]));
    if (left !== right) return left > right;
    return a < b;
  };
  const sink = (i) => {
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      if (l < heap.length && outranks(heap[l], heap[m])) m = l;
      if (r < heap.length && outranks(heap[r], heap[m])) m = r;
      if (m === i) break;
      const t = heap[i]; heap[i] = heap[m]; heap[m] = t; i = m;
    }
  };
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) sink(i);
  const takeTop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length > 0) { heap[0] = last; sink(0); }
    return top;
  };
  const insert = (x) => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (!outranks(heap[i], heap[p])) break; const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p; }
  };
  const settled = new Uint8Array(freqs.length);
  while (heap.length > 0) {
    const s = takeTop();
    if (settled[s]) continue;
    const l = lens[s];
    if (l <= 1) { settled[s] = 1; continue; }
    const cost = 1 << (maxLen - l);
    if (cost > slack) { settled[s] = 1; continue; }
    lens[s] = l - 1;
    slack -= cost;
    insert(s);
  }
  return lens;
}

// Canonical Huffman codes from code lengths. DEFLATE writes Huffman codes
// starting with the most significant bit, but the bit writer below packs
// LSB-first, so each code is returned with its bits reversed.
function buildCodes(lengths) {
  const n = lengths.length;
  const blCount = new Uint16Array(16);
  for (let s = 0; s < n; s++) if (lengths[s] > 0) blCount[lengths[s]]++;
  const nextCode = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint16Array(n);
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    codes[s] = nextCode[l]++;
  }
  const rev = new Uint16Array(n);
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    let c = codes[s], r = 0;
    for (let i = 0; i < l; i++) { r = (r << 1) | (c & 1); c >>>= 1; }
    rev[s] = r;
  }
  return { codes: rev, lengths };
}

// ---------- bit writer (LSB-first) ----------

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0; // bit position
  }
  grow(bits) {
    const need = (this.pos + bits + 7) >> 3;
    if (need <= this.buf.length) return;
    const nb = new Uint8Array(Math.max(need, this.buf.length * 2));
    nb.set(this.buf);
    this.buf = nb;
  }
  put(value, count) {
    this.grow(count);
    let v = value, c = count;
    while (c > 0) {
      const byteIdx = this.pos >> 3, bitIdx = this.pos & 7;
      const take = Math.min(c, 8 - bitIdx);
      this.buf[byteIdx] |= ((v & ((1 << take) - 1)) << bitIdx);
      v >>>= take; c -= take; this.pos += take;
    }
  }
  putCode(code, len) { this.put(code, len); }
  alignByte() { this.pos = (this.pos + 7) & ~7; }
  bytes() { return this.buf.subarray(0, (this.pos + 7) >> 3); }
  byteLength() { return (this.pos + 7) >> 3; }
}

// Run-length encode the literal/length + distance code lengths into the
// code-length alphabet (symbols 0..18), as (symbol, extra, bits) triples.
function rleLengths(lengths) {
  const out = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    if (v === 0) {
      let run = 1;
      while (i + run < n && lengths[i + run] === 0) run++;
      let left = run;
      while (left >= 11) { const take = Math.min(left, 138); out.push([18, take - 11, 7]); left -= take; }
      if (left >= 3) out.push([17, left - 3, 3]);
      else while (left-- > 0) out.push([0, 0, 0]);
      i += run;
    } else {
      out.push([v, 0, 0]);
      let run = 1;
      while (i + run < n && lengths[i + run] === v && run < 6) run++;
      if (run >= 3) {
        // First occurrence already pushed; the rest go through symbol 16.
        let left = run - 1;
        while (left >= 3) { const take = Math.min(left, 6); out.push([16, take - 3, 2]); left -= take; }
        while (left-- > 0) out.push([v, 0, 0]);
      } else { for (let k = 1; k < run; k++) out.push([v, 0, 0]); }
      i += run;
    }
  }
  return out;
}

// ---------- LZ77 matcher (hash chains, longest match per position) ----------

const MAX_CHAIN = 1024; // candidates examined per position at most
const GOOD_LEN = 80; // stop the chain walk once a match is this long
const MAX_MATCH = 258;
const MIN_MATCH = 3;
const WINDOW = 32768;
const NEAR_DIST = 512; // a shorter nearby match can beat a long far one
const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

// For every position, the longest match overall and the longest match
// within NEAR_DIST: {bestLen, bestDist, nearLen, nearDist}.
function searchMatches(data) {
  const n = data.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint32Array(n);
  const nearLen = new Uint16Array(n);
  const nearDist = new Uint32Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const limit = n - MIN_MATCH;
  for (let i = 0; i < limit; i++) {
    const maxLen = Math.min(MAX_MATCH, n - i);
    const h = ((((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 2654435761) >>> (32 - HASH_BITS)) & HASH_MASK;
    let best = 0, bestD = 0, near = 0, nearD = 0;
    if (best < GOOD_LEN) {
      let cand = head[h];
      let chain = 0;
      while (cand >= 0 && chain < MAX_CHAIN) {
        const dist = i - cand;
        if (dist > WINDOW) break;
        chain++;
        // Only extend a candidate that could beat the best match, or (when
        // it is nearby) the best nearby match.
        const canBeat = (best < maxLen && data[cand + best] === data[i + best]) ||
          (dist <= NEAR_DIST && near < maxLen && data[cand + near] === data[i + near]);
        if (canBeat) {
          let len = 0;
          while (len < maxLen && data[cand + len] === data[i + len]) len++;
          if (len > best) { best = len; bestD = dist; if (len >= GOOD_LEN) break; }
          if (dist <= NEAR_DIST && len > near) { near = len; nearD = dist; }
        }
        cand = prev[cand];
      }
    }
    if (best >= MIN_MATCH) { bestLen[i] = best; bestDist[i] = bestD; }
    if (near >= MIN_MATCH) { nearLen[i] = near; nearDist[i] = nearD; }
    prev[i] = head[h];
    head[h] = i;
  }
  return { bestLen, bestDist, nearLen, nearDist };
}

// Greedy parse (always take the best match when one exists) just to get
// token frequencies for the first Huffman cost estimate.
function greedyFreqs(data, bestLen, bestDist) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  const n = data.length;
  let i = 0;
  while (i < n) {
    const len = bestLen[i];
    if (len >= MIN_MATCH) {
      litFreq[symbolForLength(len).sym]++;
      distFreq[symbolForDistance(bestDist[i]).sym]++;
      i += len;
    } else {
      litFreq[data[i]]++;
      i++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

// Optimal-parse dynamic programming over the two match candidates at each
// position (longest, and longest nearby). litCost / distCost hold bit costs
// per symbol. Returns the token stream.
function optimalParse(data, matches, litCost, distCost) {
  const { bestLen, bestDist, nearLen, nearDist } = matches;
  const n = data.length;
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const choice = new Int32Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    // Emit one literal.
    const nl = ci + litCost[data[i]];
    if (nl < cost[i + 1]) { cost[i + 1] = nl; choice[i + 1] = 0; }
    // Emit the longest match.
    let len = bestLen[i];
    if (len >= MIN_MATCH) {
      const nm = ci + litCost[LEN_SYM[len]] + LEN_EBITS[len] + distCost[DIST_SYM[bestDist[i]]] + DIST_EBITS[bestDist[i]];
      const j = i + len;
      if (nm < cost[j]) { cost[j] = nm; choice[j] = len; choiceDist[j] = bestDist[i]; }
    }
    // Emit the nearby match, when it is not the same token as the longest.
    len = nearLen[i];
    if (len >= MIN_MATCH && (len !== bestLen[i] || nearDist[i] !== bestDist[i])) {
      const nm = ci + litCost[LEN_SYM[len]] + LEN_EBITS[len] + distCost[DIST_SYM[nearDist[i]]] + DIST_EBITS[nearDist[i]];
      const j = i + len;
      if (nm < cost[j]) { cost[j] = nm; choice[j] = len; choiceDist[j] = nearDist[i]; }
    }
  }
  // Walk the choices backwards to rebuild the token stream in order.
  const revIsMatch = [], revLit = [], revLen = [], revDist = [];
  let j = n;
  while (j > 0) {
    const len = choice[j];
    if (len === 0) { revIsMatch.push(0); revLit.push(data[j - 1]); revLen.push(0); revDist.push(0); j--; }
    else { revIsMatch.push(1); revLit.push(0); revLen.push(len); revDist.push(choiceDist[j]); j -= len; }
  }
  const count = revIsMatch.length;
  const tokIsMatch = new Uint8Array(count), tokLit = new Uint8Array(count);
  const tokLen = new Uint16Array(count), tokDist = new Uint32Array(count);
  for (let k = 0; k < count; k++) {
    const r = count - 1 - k;
    tokIsMatch[k] = revIsMatch[r]; tokLit[k] = revLit[r]; tokLen[k] = revLen[r]; tokDist[k] = revDist[r];
  }
  return { tokIsMatch, tokLit, tokLen, tokDist, count };
}

// Literal/length + distance frequencies of the tokens in [t0, t1).
function blockFreqs(tokIsMatch, tokLit, tokLen, tokDist, t0, t1) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let t = t0; t < t1; t++) {
    if (tokIsMatch[t]) { litFreq[symbolForLength(tokLen[t]).sym]++; distFreq[symbolForDistance(tokDist[t]).sym]++; }
    else litFreq[tokLit[t]]++;
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const BLOCK_BYTES = 131072; // input bytes per dynamic-Huffman block

// Serialise the token stream as DEFLATE (dynamic Huffman blocks, with a
// stored-block fallback per block when that would be smaller). `pos` maps
// each token to the input offset where it starts.
function encodeTokens(data, tokIsMatch, tokLit, tokLen, tokDist, pos, count) {
  const w = new BitWriter(data.length + 1024);
  // Block boundaries: token indices where the input offset crosses a
  // multiple of BLOCK_BYTES.
  const bounds = [0];
  for (let t = 0; t < count; t++) if (pos[t] >= bounds.length * BLOCK_BYTES) bounds.push(t);
  bounds.push(count);
  for (let b = 0; b < bounds.length - 1; b++) {
    const t0 = bounds[b], t1 = bounds[b + 1];
    const isLast = b === bounds.length - 2;
    const startBit = w.pos;
    // Dynamic Huffman block.
    const { litFreq, distFreq } = blockFreqs(tokIsMatch, tokLit, tokLen, tokDist, t0, t1);
    const litLengths = limitLengths(litFreq, 15);
    const distLengths = limitLengths(distFreq, 15);
    // Trim trailing zero lengths (at least 257 literal and 1 distance code).
    let hlit = 286;
    while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
    const allLengths = new Uint8Array(hlit + hdist);
    allLengths.set(litLengths.subarray(0, hlit));
    allLengths.set(distLengths.subarray(0, hdist), hlit);
    const rle = rleLengths(allLengths);
    const clFreq = new Uint32Array(19);
    for (const [sym] of rle) clFreq[sym]++;
    const clLengthsFull = limitLengths(clFreq, 7);
    const clLengths = new Uint8Array(19);
    for (let k = 0; k < 19; k++) clLengths[k] = clLengthsFull[CL_ORDER[k]];
    let hclen = 19;
    while (hclen > 4 && clLengths[hclen - 1] === 0) hclen--;
    const clCodes = buildCodes(clLengthsFull);
    const litCodes = buildCodes(litLengths);
    const distCodes = buildCodes(distLengths);
    w.put(isLast ? 1 : 0, 1);
    w.put(2, 2); // dynamic Huffman
    w.put(hlit - 257, 5);
    w.put(hdist - 1, 5);
    w.put(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.put(clLengths[k], 3);
    for (const [sym, extra, bits] of rle) {
      w.putCode(clCodes.codes[sym], clLengthsFull[sym]);
      if (bits > 0) w.put(extra, bits);
    }
    for (let t = t0; t < t1; t++) {
      if (tokIsMatch[t]) {
        const ls = symbolForLength(tokLen[t]);
        w.putCode(litCodes.codes[ls.sym], litLengths[ls.sym]);
        if (ls.bits > 0) w.put(ls.extra, ls.bits);
        const ds = symbolForDistance(tokDist[t]);
        w.putCode(distCodes.codes[ds.sym], distLengths[ds.sym]);
        if (ds.bits > 0) w.put(ds.extra, ds.bits);
      } else {
        w.putCode(litCodes.codes[tokLit[t]], litLengths[tokLit[t]]);
      }
    }
    w.putCode(litCodes.codes[256], litLengths[256]);
    const dynBytes = w.byteLength() - (startBit >> 3);
    // Stored fallback: raw bytes of this block plus 5 bytes per 64K chunk.
    const rawStart = t0 === 0 ? 0 : pos[t0];
    const rawEnd = t1 === count ? data.length : pos[t1];
    const rawLen = rawEnd - rawStart;
    const storedBytes = rawLen + 5 * Math.max(1, Math.ceil(rawLen / 65535));
    if (dynBytes > storedBytes && rawLen > 0) {
      // Rewind to the block start and write stored blocks instead.
      w.pos = startBit;
      let at = rawStart;
      while (at < rawEnd) {
        const take = Math.min(65535, rawEnd - at);
        const last = at + take >= rawEnd;
        w.put(isLast && last ? 1 : 0, 1);
        w.put(0, 2);
        w.alignByte();
        const p = w.pos >> 3;
        w.grow(4 + take);
        w.buf[p] = take & 0xff; w.buf[p + 1] = (take >>> 8) & 0xff;
        w.buf[p + 2] = (~take) & 0xff; w.buf[p + 3] = ((~take) >>> 8) & 0xff;
        w.buf.set(data.subarray(at, at + take), p + 4);
        w.pos = (p + 4 + take) << 3;
        at += take;
      }
    }
  }
  return w.bytes();
}

// Wrap a raw DEFLATE stream in a zlib stream (header 0x78 0xDA + adler32).
function zlibWrap(deflate, adler) {
  const out = new Uint8Array(deflate.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(deflate, 2);
  new DataView(out.buffer).setUint32(out.length - 4, adler);
  return out;
}

// Custom deflate of the filtered stream: find matches, optimal-parse (two
// passes, the second with Huffman costs re-estimated from the first
// parse's tokens), then block-encode.
function customDeflate(data) {
  const matches = searchMatches(data);
  const { bestLen, bestDist } = matches;
  const { litFreq, distFreq } = greedyFreqs(data, bestLen, bestDist);
  const costsOf = (lf, df) => {
    const ll = limitLengths(lf, 15), dl = limitLengths(df, 15);
    const litCost = new Float64Array(288), distCost = new Float64Array(30);
    for (let s = 0; s < 288; s++) litCost[s] = ll[s] || 9;
    for (let s = 0; s < 30; s++) distCost[s] = dl[s] || 6;
    return { litCost, distCost };
  };
  let { litCost, distCost } = costsOf(litFreq, distFreq);
  let parse = optimalParse(data, matches, litCost, distCost);
  // Second pass with costs re-estimated from the first parse's tokens.
  const f2 = blockFreqs(parse.tokIsMatch, parse.tokLit, parse.tokLen, parse.tokDist, 0, parse.count);
  ({ litCost, distCost } = costsOf(f2.litFreq, f2.distFreq));
  parse = optimalParse(data, matches, litCost, distCost);
  const { tokIsMatch, tokLit, tokLen, tokDist, count } = parse;
  // Token -> input start offsets.
  const pos = new Uint32Array(count + 1);
  let at = 0;
  for (let t = 0; t < count; t++) { pos[t] = at; at += tokIsMatch[t] ? tokLen[t] : 1; }
  pos[count] = at;
  return encodeTokens(data, tokIsMatch, tokLit, tokLen, tokDist, pos, count);
}

// ---------- per-image compression ----------

// Compress one decoded image; returns the PNG bytes (or null on failure).
function compressImage(rgba, width, height) {
  const win = chooseBest(rgba, width, height);
  const { form, data } = win;
  let bestIdat = null;
  // Candidate 1: zlib level 9 on the screened stream.
  const z9 = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  bestIdat = new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
  // Candidate 2: the custom optimal-parse deflate.
  try {
    const custom = customDeflate(data);
    const wrapped = zlibWrap(custom, adlerOf(data));
    if (wrapped.length < bestIdat.length) bestIdat = wrapped;
  } catch (e) { /* keep zlib */ }
  const png = renderPng(width, height, form, bestIdat);
  // Self-check: decode the result and compare every pixel.
  const back = decodePng(png);
  if (!back.ok) return null;
  const a = back.rgba;
  for (let i = 0; i < a.length; i++) if (a[i] !== rgba[i]) return null;
  return png;
}

for (const id of readdirSync(IN_DIR).sort()) {
  const file = join(IN_DIR, id, 'image.png');
  const image = decodePng(new Uint8Array(readFileSync(file)));
  if (!image.ok) throw new Error(id + '/image.png: ' + image.why);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  const png = compressImage(image.rgba, image.width, image.height);
  if (png === null) throw new Error(id + ': self-check failed');
  writeFileSync(join(OUT_DIR, id, 'image.png'), png);
}
