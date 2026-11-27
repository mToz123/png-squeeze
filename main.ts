// png-squeeze: a small lossless PNG compressor, written from scratch.
//
// Strategy: read the screenshot, shrink it by choosing the cheapest colour
// form (palette / grey / grey+alpha / RGB / RGBA, with a tRNS key where one
// transparent value covers every see-through pixel), filter every row with
// the best of the five PNG filters by the minimum-sum heuristic (plus the
// fixed filters as candidates), and keep the smallest zlib stream over a
// few level-9 strategies. Everything is Node builtins only, no clock reads,
// no randomness: the same input always yields the same bytes.
//
// Usage: node main.ts (Node 22 strips the types natively).
//   MAKEFUN_INPUT_DIR  default /input
//   MAKEFUN_OUTPUT_DIR default /output

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG container: signature, chunks, CRC-32. Only IHDR / PLTE / tRNS /
// IDAT / IEND are ever written, bit depth 8, no interlace.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

/** Samples per pixel, by colour type (bit depth 8). */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkBytes(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    out.set(chunkBytes(type, data), at);
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// Decoder: read a PNG (any accepted colour type) back to RGBA pixels.
// ---------------------------------------------------------------------------

type Decoded = { ok: true; width: number; height: number; rgba: Uint8Array } | { ok: false; why: string };

function paethPredict(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) return { ok: false, why: 'bad signature' };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) return { ok: false, why: 'bytes after IEND' };
    if (at + 12 > bytes.length) return { ok: false, why: 'short chunk' };
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return { ok: false, why: 'chunk overruns file' };
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return { ok: false, why: `${type} CRC` };
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || !(header.colourType in CHANNELS)) return { ok: false, why: 'unsupported header' };
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      return { ok: false, why: `unexpected chunk ${type}` };
    }
  }
  if (!header || !ended || idat.length === 0) return { ok: false, why: 'incomplete PNG' };
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw: Buffer;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch {
    return { ok: false, why: 'bad zlib stream' };
  }
  if (raw.length !== expected) return { ok: false, why: 'inflated size mismatch' };

  // Unfilter row by row into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return { ok: false, why: `bad filter ${ft}` };
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    }
  }

  // Expand samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      const v = (samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2];
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = v === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) return { ok: false, why: 'palette missing' };
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return { ok: false, why: 'palette index out of range' };
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------------------
// Filters: the five PNG row filters, and the minimum-sum per-row choice.
// ---------------------------------------------------------------------------

/** Filter row `cur` (stride samples, bpp bytes per pixel) against `prev` (or null) into `out`. */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) {
      out.set(cur);
    } else {
      for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed (-128..127), absolute value. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

type FilterChoice = 0 | 1 | 2 | 3 | 4 | 'minsum' | 'brute';

/**
 * Brute-force per-row filter choice: each of the five filters is weighed by
 * actually deflating the row (filter byte included) with the previous 32 KiB
 * of already-chosen filtered data as the dictionary, and the smallest wins.
 * This mirrors how a real deflate stream sees the row, unlike the
 * minimum-sum guess, and it is what the reference compressor screens with.
 */
function filterImageBrute(samples: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  const rowBuf = new Uint8Array(stride + 1);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const dict = raw.subarray(Math.max(0, at - 32768), at);
    let best = Infinity;
    let type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      rowBuf[0] = t;
      rowBuf.set(trial[t], 1);
      const c = deflateSync(rowBuf, { level: 6, dictionary: dict }).length;
      if (c < best) {
        best = c;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

/** The filtered raw stream of `samples` (height rows of width*bpp samples). */
function filterImage(samples: Uint8Array, width: number, height: number, bpp: number, choose: FilterChoice): Uint8Array {
  if (choose === 'brute') return filterImageBrute(samples, width, height, bpp);
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (choose === 'minsum') {
      let best = Infinity;
      let type = 0;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = signedSum(trial[t]);
        if (s < best) {
          best = s;
          type = t;
        }
      }
      raw[at] = type;
      raw.set(trial[type], at + 1);
    } else {
      raw[at] = choose;
      filterRow(choose, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Analysis: what the image holds, so the cheapest lossless form is picked.
// A colour key packs RGBA into one 32-bit number, endian-free.
// ---------------------------------------------------------------------------

type Colour = { key: number; r: number; g: number; b: number; a: number; count: number; first: number };

type Analysis = {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
  key: number; // transparent key value, or -1: one fully-transparent RGB/grey every see-through pixel shares
};

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  const firstSeen = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) {
          many = true;
        } else {
          counts.set(key, 1);
          firstSeen.set(key, i);
        }
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [...counts.entries()].map(([key, count]) => ({
      key,
      r: (key >>> 24) & 255,
      g: (key >>> 16) & 255,
      b: (key >>> 8) & 255,
      a: key & 255,
      count,
      first: firstSeen.get(key) ?? 0,
    }));
  }

  // One transparent value for a tRNS key: every non-opaque pixel is alpha 0
  // with the same RGB (or grey), and no opaque pixel shares that value.
  let key = -1;
  let ok = true;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) {
      ok = false;
      break;
    }
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) {
      ok = false;
      break;
    }
  }
  if (ok && key !== -1) {
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] !== 255) continue;
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (v === key) {
        ok = false;
        break;
      }
    }
  }
  return { opaque, grey, colours, key: ok ? key : -1 };
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

const luminance = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;

type PaletteOrder = 'count' | 'luminance' | 'first';

/** Palette entries in trial order: transparent ones first (by alpha), then by `order`. */
function paletteOrder(colours: Colour[], order: PaletteOrder): Colour[] {
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.key - y.key;
    if (order === 'first') return x.first - y.first || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
}

type Form = {
  ct: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
};

/** The palette form: PLTE + tRNS chunks and the per-pixel indices. */
function paletteForm(rgba: Uint8Array, colours: Colour[], order: PaletteOrder): Form {
  const entries = paletteOrder(colours, order);
  const indexOf = new Map<number, number>();
  const plte = new Uint8Array(entries.length * 3);
  const alphas = new Uint8Array(entries.length);
  for (let e = 0; e < entries.length; e++) {
    const c = entries[e];
    indexOf.set(c.key, e);
    plte[e * 3] = c.r;
    plte[e * 3 + 1] = c.g;
    plte[e * 3 + 2] = c.b;
    alphas[e] = c.a;
  }
  // tRNS runs to the last non-opaque entry; transparent-first keeps it short.
  let last = -1;
  for (let e = 0; e < entries.length; e++) if (alphas[e] !== 255) last = e;
  const trns = last < 0 ? null : alphas.subarray(0, last + 1);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = indexOf.get(key) ?? 0;
  }
  return { ct: 3, samples: indices, plte, trns };
}

// ---------------------------------------------------------------------------
// Screening: every candidate form x filter strategy is weighed by zlib at
// level 6 (cheap); the winner is re-encoded at level 9 under three
// strategies and the smallest file wins. Fixed candidate lists only, so the
// run is deterministic and bounded.
// ---------------------------------------------------------------------------

/** The PNG file for one form and one deflated stream. */
function buildPng(width: number, height: number, form: Form, deflated: Uint8Array): Uint8Array {
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, form.ct)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', deflated]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** File size of a form's PNG with a deflated stream of `n` bytes. */
function fileSize(form: Form, n: number): number {
  let s = 8 + 25 + 12 + 12; // signature, IHDR, IDAT, IEND
  if (form.plte !== null) s += 12 + form.plte.length;
  if (form.trns !== null) s += 12 + form.trns.length;
  return s + n;
}

/** All candidate forms for one analysed image. */
function candidateForms(rgba: Uint8Array, info: Analysis): Form[] {
  const forms: Form[] = [];
  if (info.colours !== null) {
    for (const order of ['count', 'luminance', 'first'] as PaletteOrder[]) {
      forms.push(paletteForm(rgba, info.colours, order));
    }
  }
  if (info.grey) {
    if (info.opaque) {
      forms.push({ ct: 0, samples: samplesOf(rgba, 0), plte: null, trns: null });
    } else if (info.key >= 0) {
      const trns = new Uint8Array([0, info.key & 255]);
      forms.push({ ct: 0, samples: samplesOf(rgba, 0), plte: null, trns });
    } else {
      forms.push({ ct: 4, samples: samplesOf(rgba, 4), plte: null, trns: null });
    }
  } else if (info.opaque) {
    forms.push({ ct: 2, samples: samplesOf(rgba, 2), plte: null, trns: null });
  } else if (info.key >= 0) {
    const trns = new Uint8Array([0, (info.key >>> 16) & 255, 0, (info.key >>> 8) & 255, 0, info.key & 255]);
    forms.push({ ct: 2, samples: samplesOf(rgba, 2), plte: null, trns });
    forms.push({ ct: 6, samples: rgba, plte: null, trns: null });
  } else {
    forms.push({ ct: 6, samples: rgba, plte: null, trns: null });
  }
  return forms;
}

const PALETTE_STRATEGIES: FilterChoice[] = ['brute', 'minsum', 0, 4];
const FULL_STRATEGIES: FilterChoice[] = ['brute', 'minsum', 0, 1, 2, 3, 4];
const FINAL_STRATEGIES = [
  { level: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, strategy: constants.Z_FILTERED },
];

/** The smallest lossless PNG for one decoded image. */
function compress(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const info = analyse(rgba);
  const forms = candidateForms(rgba, info);
  // Finalists: the two best strategies per form by the level-6 screen. The
  // level-6 ranking and the level-9 ranking sometimes disagree (level 9
  // finds longer matches on palette data), so strategy diversity inside each
  // form is carried into the level-9 final instead of only a global top two.
  const perForm = new Map<Form, Array<{ raw: Uint8Array; size: number }>>();
  const consider = (form: Form, raw: Uint8Array, size: number): void => {
    let arr = perForm.get(form);
    if (arr === undefined) {
      arr = [];
      perForm.set(form, arr);
    }
    arr.push({ raw, size });
    arr.sort((a, b) => a.size - b.size);
    if (arr.length > 2) arr.length = 2;
  };
  for (const form of forms) {
    const bpp = CHANNELS[form.ct];
    const strategies = form.ct === 3 ? PALETTE_STRATEGIES : FULL_STRATEGIES;
    for (const strategy of strategies) {
      const raw = filterImage(form.samples, width, height, bpp, strategy);
      const comp = deflateSync(raw, { level: 6 });
      const size = fileSize(form, comp.length);
      if (process.env.PNG_DEBUG) console.error(`  ct=${form.ct} strategy=${strategy} level6=${size}`);
      consider(form, raw, size);
    }
  }
  // Re-encode every finalist at level 9 under three strategies.
  let bestPng: Uint8Array | null = null;
  let bestFinal = Infinity;
  for (const [form, arr] of perForm) {
    for (const f of arr) {
      for (const opts of FINAL_STRATEGIES) {
        const comp = deflateSync(f.raw, opts);
        const size = fileSize(form, comp.length);
        if (size < bestFinal) {
          bestFinal = size;
          bestPng = buildPng(width, height, form, comp);
        }
      }
    }
  }
  if (bestPng === null) throw new Error('no deflate');
  if (process.env.PNG_DEBUG) console.error(`WIN final=${bestFinal}`);
  return bestPng;
}

// ---------------------------------------------------------------------------
// Driver: every <id>/image.png under the input dir, in sorted order.
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compress(image.width, image.height, image.rgba));
}
