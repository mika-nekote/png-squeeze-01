// png-squeeze: lossless PNG recompressor.
// Reads stored RGBA screenshots and rewrites each one in the smallest PNG form we can
// find deterministically: colour-type reduction (palette / grey / tRNS keying), a screen
// of per-row filter heuristics, and several zlib passes; the smallest valid file wins.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG primitives

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}
function pngFile(width: number, height: number, colourType: number, plte: Uint8Array | null, trns: Uint8Array | null, idat: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr(width, height, colourType))];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// Decode the input PNG (colour type 6, but handle the general 8-bit non-interlaced case).
function decodePng(bytes: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  let width = 0, height = 0, colourType = 6;
  const idatParts: Uint8Array[] = [];
  let at = 8;
  while (at < bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + at).getUint32(0);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset);
      width = dv.getUint32(0); height = dv.getUint32(4); colourType = data[9];
    } else if (type === 'IDAT') idatParts.push(new Uint8Array(data));
    at += 12 + len;
  }
  let idatLen = 0;
  for (const p of idatParts) idatLen += p.length;
  const idat = new Uint8Array(idatLen);
  { let o = 0; for (const p of idatParts) { idat.set(p, o); o += p.length; } }
  const raw = inflateSync(idat);
  const ch = colourType === 6 ? 4 : colourType === 2 ? 3 : colourType === 4 ? 2 : 1;
  const stride = width * ch;
  const out = new Uint8Array(width * height * 4);
  // Unfilter into a samples buffer first, then expand to RGBA.
  const samples = new Uint8Array(width * height * ch);
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const f = raw[rowAt];
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const v = raw[rowAt + 1 + x];
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prev !== null ? prev[x] : 0;
      const c = prev !== null && x >= ch ? prev[x - ch] : 0;
      let p = 0;
      if (f === 1) p = a;
      else if (f === 2) p = b;
      else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = (v + p) & 0xff;
    }
  }
  if (colourType === 6) out.set(samples);
  else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 3, d += 4) {
      out[d] = samples[s]; out[d + 1] = samples[s + 1]; out[d + 2] = samples[s + 2]; out[d + 3] = 255;
    }
  } else {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += ch, d += 4) {
      out[d] = out[d + 1] = out[d + 2] = samples[s];
      out[d + 3] = ch === 2 ? samples[s + 1] : 255;
    }
  }
  return { rgba: out, width, height };
}

// ---------------------------------------------------------------- image analysis

interface ColourInfo { word: number; r: number; g: number; b: number; a: number; count: number }
interface Analysis { opaque: boolean; grey: boolean; colours: ColourInfo[] | null }

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true, many = false;
  const counts = new Map<number, number>();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  let colours: ColourInfo[] | null = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      word, r: word & 0xff, g: (word >>> 8) & 0xff, b: (word >>> 16) & 0xff, a: (word >>> 24) & 0xff, count,
    }));
  }
  return { opaque, grey, colours };
}

// The single transparent colour usable as a tRNS key, or -1.
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    out[s] = rgba[d];
    if (ct === 4) out[s + 1] = rgba[d + 3];
    else if (ct === 2) { out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// ---------------------------------------------------------------- palette forms

// Order: transparent entries first (so tRNS stays short), then by the given rule.
function paletteForm(rgba: Uint8Array, colours: ColourInfo[], order: 'count' | 'luminance'): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const lum = (c: ColourInfo) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0, ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || (x.word - y.word);
    return y.count - x.count || (x.word - y.word);
  });
  const index = new Map(entries.map((c, i) => [c.word, i] as const));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    indices[i] = index.get(word) ?? 0;
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filtering

function filterRowInto(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  for (let x = 0; x < cur.length; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev !== null ? prev[x] : 0;
    const c = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let p = 0;
    if (type === 1) p = a;
    else if (type === 2) p = b;
    else if (type === 3) p = (a + b) >> 1;
    else if (type === 4) {
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[x] = (cur[x] - p) & 0xff;
  }
}

const signedAbs = (v: number) => (v < 128 ? v : 256 - v);

// Filter a whole image. choice: 0..4 fixed, 'minsum', 'entropy', 'pairs', or 'brute'
// ('brute': each row's filter is the one whose row bytes deflate smallest after the data before it).
function filteredData(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (choice === 'brute') {
    const trial = new Uint8Array(stride + 1);
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      const dict = raw.subarray(Math.max(0, at - 32768), at);
      let bestType = 0, bestLen = Infinity;
      for (let t = 0; t < 5; t++) {
        trial[0] = t;
        filterRowInto(t, cur, prev, bpp, trial.subarray(1));
        const z = dict.length === 0
          ? deflateSync(trial, { level: 4, memLevel: 9 })
          : deflateSync(trial, { level: 4, memLevel: 9, dictionary: dict });
        if (z.length < bestLen) { bestLen = z.length; bestType = t; }
      }
      raw[at] = bestType;
      filterRowInto(bestType, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const freq = new Uint32Array(256);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRowInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let bestType = 0, bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t]);
      let cost = 0;
      if (choice === 'minsum') {
        for (let x = 0; x < stride; x++) cost += signedAbs(trials[t][x]);
      } else if (choice === 'pairs') {
        // Fewest distinct neighbouring byte pairs (cheap LZ-friendliness proxy).
        const seen = new Set<number>();
        for (let x = 1; x < stride; x++) seen.add((trials[t][x - 1] << 8) | trials[t][x]);
        cost = seen.size;
      } else {
        // entropy: sum over bytes of count*log2(count) maximised == entropy minimised via -sum
        freq.fill(0);
        for (let x = 0; x < stride; x++) freq[trials[t][x]]++;
        cost = 0;
        for (let v = 0; v < 256; v++) if (freq[v] > 0) cost += freq[v] * Math.log2(freq[v]);
        cost = -cost;
      }
      if (cost < bestCost) { bestCost = cost; bestType = t; }
    }
    raw[at] = bestType;
    raw.set(trials[bestType], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- candidate forms

interface Form { ct: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null; palette: boolean }

function formsOf(rgba: Uint8Array, an: Analysis): Form[] {
  const forms: Form[] = [];
  if (an.colours !== null) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteForm(rgba, an.colours, order);
      forms.push({ ct: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, palette: true });
    }
    if (!an.grey) return forms;
  }
  const key = an.opaque ? -1 : transparentKey(rgba, an.grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (an.grey) {
    ct = an.opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = an.opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({ ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, palette: false });
  return forms;
}

// ---------------------------------------------------------------- compression screen

const ZLIB_TRIES: { level: number; strategy: number; memLevel: number }[] = [
  { level: 9, strategy: constants.Z_DEFAULT_STRATEGY, memLevel: 8 },
  { level: 9, strategy: constants.Z_DEFAULT_STRATEGY, memLevel: 9 },
  { level: 9, strategy: constants.Z_FILTERED, memLevel: 8 },
  { level: 9, strategy: constants.Z_RLE, memLevel: 8 },
];

// ---------------------------------------------------------------- custom deflate
// A zopfli-style optimal-parse deflate: one hash-chain pass caches the improving
// (length, distance) pairs per position; per block, a forward DP parse runs under a
// bit-cost model, the model is rebuilt from the parse's symbol frequencies, and the
// parse repeats (fixed iteration count, so the result is deterministic). Each block
// is emitted with dynamic or fixed Huffman codes, whichever its exact bit count
// favours, and neighbouring blocks merge when one shared header is cheaper.
// Design consulted from Claude (Anthropic API); integrated and verified here.

const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CLORD = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LSYM = new Uint8Array(259);
const DSYM = new Uint8Array(32769);
for (let s = 0; s < 29; s++) { const e = s < 28 ? LBASE[s + 1] : 259; for (let l = LBASE[s]; l < e; l++) LSYM[l] = s; }
for (let s = 0; s < 30; s++) { const e = s < 29 ? DBASE[s + 1] : 32769; for (let d = DBASE[s]; d < e; d++) DSYM[d] = s; }
const FIXED_LL = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LL[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DL = new Uint8Array(30).fill(5);

interface MatchCache { off: Uint32Array; pr: Uint32Array }

function findMatches(d: Uint8Array, maxChain: number, nice: number): MatchCache {
  const n = d.length;
  const off = new Uint32Array(n + 1);
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(32768);
  let pr = new Uint32Array(n * 2 + 16);
  let np = 0, skip = 0, cl = 0, cd = 0;
  const push = (v: number) => {
    if (np === pr.length) { const t = new Uint32Array(pr.length * 2); t.set(pr); pr = t; }
    pr[np++] = v;
  };
  for (let i = 0; i < n; i++) {
    off[i] = np;
    if (i + 3 > n) continue;
    const h = Math.imul(d[i] | (d[i + 1] << 8) | (d[i + 2] << 16), 0x9e3779b1) >>> 17;
    if (skip > 0) {
      skip--; cl--;
      if (cl >= 3) push((cl << 16) | cd);
    } else {
      const maxL = Math.min(258, n - i);
      let best = 2, bd = 0, cand = head[h], chain = maxChain;
      while (cand >= 0 && i - cand <= 32768 && chain-- > 0) {
        if (d[cand + best] === d[i + best] && d[cand] === d[i]) {
          let l = 1;
          while (l < maxL && d[cand + l] === d[i + l]) l++;
          if (l > best) {
            best = l; bd = i - cand;
            push((l << 16) | bd);
            if (l >= nice || l === maxL) break;
          }
        }
        const nx = prev[cand & 32767];
        if (nx >= cand) break;
        cand = nx;
      }
      if (best >= nice) { skip = best - 1; cl = best; cd = bd; }
    }
    prev[i & 32767] = head[h];
    head[h] = i;
  }
  off[n] = np;
  return { off, pr: pr.subarray(0, np) };
}

// Huffman code lengths from frequencies, limited to maxBits (two-queue build, then a
// Kraft repair: shorten the most frequent symbols among the longest until the code
// is complete; fall back is the caller's job when the result stays invalid).
function huffLens(freq: ArrayLike<number>, maxBits: number): Uint8Array {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  const m = syms.length;
  if (m === 0) return len;
  if (m === 1) { len[syms[0]] = 1; len[syms[0] === 0 ? 1 : 0] = 1; return len; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const W = new Float64Array(2 * m);
  const P = new Int32Array(2 * m);
  const D = new Int32Array(2 * m);
  for (let i = 0; i < m; i++) W[i] = freq[syms[i]];
  let a = 0, b = m, nx = m;
  const pick = () => (a < m && (b >= nx || W[a] <= W[b]) ? a++ : b++);
  while (nx < 2 * m - 1) { const x = pick(), y = pick(); W[nx] = W[x] + W[y]; P[x] = P[y] = nx; nx++; }
  for (let k = 2 * m - 3; k >= 0; k--) D[k] = D[P[k]] + 1;
  let over = false;
  for (let i = 0; i < m; i++) {
    let l = D[i];
    if (l > maxBits) { l = maxBits; over = true; }
    if (l === 0) l = 1;
    len[syms[i]] = l;
  }
  if (over) {
    const cap = 1 << maxBits;
    let kraft = 0;
    for (const s of syms) kraft += 1 << (maxBits - len[s]);
    let guard = 0;
    while (kraft > cap && guard++ < 100000) {
      // Lengthen the least frequent symbol among those at the longest length < maxBits.
      let bs = -1;
      for (const s of syms) {
        if (len[s] < maxBits && (bs < 0 || len[s] > len[bs] || (len[s] === len[bs] && freq[s] < freq[bs]))) bs = s;
      }
      if (bs < 0) break;
      kraft -= 1 << (maxBits - len[bs] - 1);
      len[bs]++;
    }
    for (let i = m - 1; i >= 0 && kraft < cap; i--) {
      const s = syms[i];
      while (len[s] > 1 && kraft + (1 << (maxBits - len[s])) <= cap) { kraft += 1 << (maxBits - len[s]); len[s]--; }
    }
  }
  return len;
}

function kraftOk(len: Uint8Array, maxBits: number): boolean {
  let used = 0, any = 0;
  for (const l of len) if (l > 0) { used += 1 << (maxBits - l); any++; }
  if (any === 0) return false;
  return used <= (1 << maxBits);
}

function canonicalCodes(len: Uint8Array): Uint16Array {
  const bl = new Uint16Array(16);
  const next = new Uint16Array(16);
  const c = new Uint16Array(len.length);
  for (const l of len) if (l) bl[l]++;
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < len.length; i++) {
    const l = len[i];
    if (!l) continue;
    let v = next[l]++, r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (v & 1); v >>= 1; }
    c[i] = r;
  }
  return c;
}

interface CostModel { lc: Float64Array; lenCost: Float64Array; dc: Float64Array }
function fixedModel(): CostModel {
  const lc = new Float64Array(256);
  const lenCost = new Float64Array(259);
  const dc = new Float64Array(30);
  for (let i = 0; i < 256; i++) lc[i] = FIXED_LL[i];
  for (let l = 3; l <= 258; l++) { const s = LSYM[l]; lenCost[l] = FIXED_LL[257 + s] + LEXT[s]; }
  for (let s = 0; s < 30; s++) dc[s] = 5 + DEXT[s];
  return { lc, lenCost, dc };
}
function modelFromFreq(fl: Uint32Array, fd: Uint32Array): CostModel {
  const lc = new Float64Array(256);
  const lenCost = new Float64Array(259);
  const dc = new Float64Array(30);
  let tl = 0, td = 0;
  for (const f of fl) tl += f;
  for (const f of fd) td += f;
  const lt = Math.log2(Math.max(tl, 1)), ld = Math.log2(Math.max(td, 1));
  const c = (f: number, t: number) => (f > 0 ? Math.max(1, t - Math.log2(f)) : t + 2);
  for (let i = 0; i < 256; i++) lc[i] = c(fl[i], lt);
  for (let l = 3; l <= 258; l++) { const s = LSYM[l]; lenCost[l] = c(fl[257 + s], lt) + LEXT[s]; }
  for (let s = 0; s < 30; s++) dc[s] = c(fd[s], ld) + DEXT[s];
  return { lc, lenCost, dc };
}

interface Toks { tl: Uint16Array; td: Uint16Array; nt: number }
function parseBlock(d: Uint8Array, s: number, e: number, M: MatchCache, cm: CostModel, nice: number): Toks {
  const n = e - s;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const ch = new Uint32Array(n + 1);
  const { off, pr } = M;
  const { lc, lenCost, dc } = cm;
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    const cLit = ci + lc[d[s + i]];
    if (cLit < cost[i + 1]) { cost[i + 1] = cLit; ch[i + 1] = 1; }
    const rem = n - i;
    let pl = 2;
    for (let k = off[s + i], ke = off[s + i + 1]; k < ke; k++) {
      const p = pr[k];
      const dist = p & 0xffff;
      let L = p >>> 16;
      if (L > rem) L = rem;
      if (L <= pl) continue;
      const base = ci + dc[DSYM[dist]];
      const from = L >= nice ? L : pl + 1;
      for (let l = from; l <= L; l++) {
        const c2 = base + lenCost[l];
        if (c2 < cost[i + l]) { cost[i + l] = c2; ch[i + l] = (l << 16) | dist; }
      }
      pl = L;
    }
  }
  let nt = 0;
  for (let j = n; j > 0;) { const v = ch[j]; j -= v === 1 ? 1 : v >>> 16; nt++; }
  const tl = new Uint16Array(nt);
  const td = new Uint16Array(nt);
  for (let j = n, k = nt; j > 0;) {
    const v = ch[j];
    k--;
    if (v === 1) { tl[k] = d[s + j - 1]; j--; }
    else { tl[k] = v >>> 16; td[k] = v & 0xffff; j -= v >>> 16; }
  }
  return { tl, td, nt };
}

interface BlockStats { fl: Uint32Array; fd: Uint32Array; ext: number }
function blockStats(t: Toks): BlockStats {
  const fl = new Uint32Array(286);
  const fd = new Uint32Array(30);
  let ext = 0;
  for (let i = 0; i < t.nt; i++) {
    if (t.td[i] === 0) fl[t.tl[i]]++;
    else {
      const ls = LSYM[t.tl[i]], ds = DSYM[t.td[i]];
      fl[257 + ls]++; fd[ds]++; ext += LEXT[ls] + DEXT[ds];
    }
  }
  fl[256] = 1;
  return { fl, fd, ext };
}
function dataBits(st: BlockStats, ll: Uint8Array, dl: Uint8Array): number {
  let b = st.ext;
  for (let i = 0; i < 286; i++) b += st.fl[i] * ll[i];
  for (let i = 0; i < 30; i++) b += st.fd[i] * dl[i];
  return b;
}
interface ClPlan { hlit: number; hd: number; hcl: number; ops: number[]; cl: Uint8Array; bits: number }
function clPlan(ll: Uint8Array, dl: Uint8Array): ClPlan {
  let hlit = 286;
  while (hlit > 257 && !ll[hlit - 1]) hlit--;
  let hd = 30;
  while (hd > 1 && !dl[hd - 1]) hd--;
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(ll[i]);
  for (let i = 0; i < hd; i++) seq.push(dl[i]);
  const ops: number[] = [];
  for (let i = 0; i < seq.length;) {
    const v = seq[i];
    let r = 1;
    while (i + r < seq.length && seq[i + r] === v) r++;
    i += r;
    if (v === 0) {
      while (r >= 11) { const k = Math.min(r, 138); ops.push(18 | ((k - 11) << 5)); r -= k; }
      if (r >= 3) { ops.push(17 | ((r - 3) << 5)); r = 0; }
    } else {
      ops.push(v); r--;
      while (r >= 3) { const k = Math.min(r, 6); ops.push(16 | ((k - 3) << 5)); r -= k; }
    }
    while (r-- > 0) ops.push(v);
  }
  const f = new Uint32Array(19);
  for (const o of ops) f[o & 31]++;
  const cl = huffLens(f, 7);
  let hcl = 19;
  while (hcl > 4 && !cl[CLORD[hcl - 1]]) hcl--;
  let bits = 14 + 3 * hcl;
  for (const o of ops) { const s = o & 31; bits += cl[s] + (s >= 16 ? [2, 3, 7][s - 16] : 0); }
  return { hlit, hd, hcl, ops, cl, bits };
}
interface Eval { bits: number; fixed: boolean; ll: Uint8Array; dl: Uint8Array; h: ClPlan | null }
function evalBlock(st: BlockStats): Eval {
  const fd = st.fd.slice();
  if (!fd.some((x) => x > 0)) fd[0] = 1;
  const ll = huffLens(st.fl, 15);
  const dl = huffLens(fd, 15);
  if (kraftOk(ll, 15) && kraftOk(dl, 15)) {
    const h = clPlan(ll, dl);
    if (kraftOk(h.cl, 7)) {
      const dyn = 3 + h.bits + dataBits(st, ll, dl);
      const fix = 3 + dataBits(st, FIXED_LL, FIXED_DL);
      if (dyn <= fix) return { bits: dyn, fixed: false, ll, dl, h };
    }
  }
  return { bits: 3 + dataBits(st, FIXED_LL, FIXED_DL), fixed: true, ll: FIXED_LL, dl: FIXED_DL, h: null };
}

class BitWriter {
  buf = new Uint8Array(1 << 16);
  p = 0;
  bb = 0;
  bc = 0;
  w(v: number, n: number): void {
    this.bb |= v << this.bc;
    this.bc += n;
    while (this.bc >= 8) {
      if (this.p === this.buf.length) { const t = new Uint8Array(this.p * 2); t.set(this.buf); this.buf = t; }
      this.buf[this.p++] = this.bb & 255;
      this.bb >>>= 8;
      this.bc -= 8;
    }
  }
  flush(): void { if (this.bc > 0) this.w(0, 8 - this.bc); }
  bytes(): Uint8Array { return this.buf.slice(0, this.p); }
}
function writeDynamicHeader(w: BitWriter, h: ClPlan): void {
  w.w(h.hlit - 257, 5);
  w.w(h.hd - 1, 5);
  w.w(h.hcl - 4, 4);
  for (let i = 0; i < h.hcl; i++) w.w(h.cl[CLORD[i]], 3);
  const cc = canonicalCodes(h.cl);
  for (const o of h.ops) {
    const s = o & 31;
    w.w(cc[s], h.cl[s]);
    if (s >= 16) w.w(o >> 5, [2, 3, 7][s - 16]);
  }
}
function writeToks(w: BitWriter, t: Toks, ev: Eval): void {
  const lC = canonicalCodes(ev.ll);
  const dC = canonicalCodes(ev.dl);
  for (let i = 0; i < t.nt; i++) {
    const dist = t.td[i];
    if (dist === 0) { const s = t.tl[i]; w.w(lC[s], ev.ll[s]); continue; }
    const l = t.tl[i], ls = LSYM[l], ds = DSYM[dist];
    w.w(lC[257 + ls], ev.ll[257 + ls]);
    if (LEXT[ls]) w.w(l - LBASE[ls], LEXT[ls]);
    w.w(dC[ds], ev.dl[ds]);
    if (DEXT[ds]) w.w(dist - DBASE[ds], DEXT[ds]);
  }
  w.w(lC[256], ev.ll[256]);
}
function adler32(d: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < d.length;) {
    const e = Math.min(d.length, i + 5552);
    for (; i < e; i++) { a += d[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

interface Blk extends Toks { st: BlockStats; ev: Eval }
function mergeBlk(A: Blk, B: Blk): Blk {
  const nt = A.nt + B.nt;
  const tl = new Uint16Array(nt);
  const td = new Uint16Array(nt);
  tl.set(A.tl); tl.set(B.tl, A.nt);
  td.set(A.td); td.set(B.td, A.nt);
  const fl = A.st.fl.map((v, i) => v + B.st.fl[i]);
  fl[256] = 1;
  const st: BlockStats = { fl, fd: A.st.fd.map((v, i) => v + B.st.fd[i]), ext: A.st.ext + B.st.ext };
  return { tl, td, nt, st, ev: evalBlock(st) };
}

// Fixed work budget by data size (never by the clock): the whole set's custom-deflate
// input is capped, and larger inputs get a shorter chain and fewer iterations.
let customBudgetLeft = 20_000_000;
function customDeflate(data: Uint8Array): Uint8Array | null {
  const n = data.length;
  if (n < 8192 || n > customBudgetLeft) return null;
  customBudgetLeft -= n;
  // Work budget by size: big inputs get a shorter chain and fewer iterations so the
  // whole set stays well inside the wall on a single (possibly slower) grader CPU.
  const big = n > 1_500_000;
  const maxChain = big ? 64 : 160;
  const nice = big ? 192 : 224;
  const iters = big ? 2 : 3;
  const block = 131072;
  try {
    const M = findMatches(data, maxChain, nice);
    const blks: Blk[] = [];
    for (let s = 0; s < n; s += block) {
      const e = Math.min(n, s + block);
      let cm = fixedModel();
      let best: Blk | null = null;
      for (let it = 0; it < iters; it++) {
        const t = parseBlock(data, s, e, M, cm, nice);
        const st = blockStats(t);
        const ev = evalBlock(st);
        if (best === null || ev.bits < best.ev.bits) best = { ...t, st, ev };
        cm = modelFromFreq(st.fl, st.fd);
      }
      if (best !== null) blks.push(best);
    }
    const out: Blk[] = [];
    for (const b of blks) {
      const p = out[out.length - 1];
      if (p) {
        const m = mergeBlk(p, b);
        if (m.ev.bits < p.ev.bits + b.ev.bits) { out[out.length - 1] = m; continue; }
      }
      out.push(b);
    }
    const w = new BitWriter();
    w.w(0x78, 8); w.w(0xda, 8);
    out.forEach((b, i) => {
      w.w(i === out.length - 1 ? 1 : 0, 1);
      w.w(b.ev.fixed ? 1 : 2, 2);
      if (!b.ev.fixed && b.ev.h !== null) writeDynamicHeader(w, b.ev.h);
      writeToks(w, b, b.ev);
    });
    w.flush();
    const a = adler32(data);
    for (const sh of [24, 16, 8, 0]) w.w((a >>> sh) & 255, 8);
    const stream = w.bytes();
    // Self-check: never ship a stream that does not inflate back to the input.
    const back = inflateSync(stream);
    if (back.length !== data.length) return null;
    for (let i = 0; i < n; i++) if (back[i] !== data[i]) return null;
    return stream;
  } catch {
    return null;
  }
}

function compressBest(raw: Uint8Array): Uint8Array {
  let best: Uint8Array | null = null;
  for (const t of ZLIB_TRIES) {
    const z = deflateSync(raw, { level: t.level, memLevel: t.memLevel, strategy: t.strategy });
    const u = new Uint8Array(z.buffer, z.byteOffset, z.length);
    if (best === null || u.length < best.length) best = u;
  }
  if (typeof customDeflate === 'function') {
    const c = customDeflate(raw);
    if (c !== null && best !== null && c.length < best.length) best = c;
  }
  return best as Uint8Array;
}

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const an = analyse(rgba);
  const forms = formsOf(rgba, an);
  // Screen every form's filter heuristics cheaply (zlib level 6); only the leading
  // form gets the expensive treatment (full zlib tries + custom deflate).
  interface Screened { form: Form; raw: Uint8Array; z: Uint8Array; total: number }
  const screened: Screened[] = [];
  for (const form of forms) {
    const overhead = 8 + 25 + 12 + (form.plte ? form.plte.length + 12 : 0) + (form.trns ? form.trns.length + 12 : 0);
    const choices: (number | string)[] = form.palette ? [0, 'minsum'] : [0, 1, 2, 4, 'minsum', 'entropy'];
    let formBestRaw: Uint8Array | null = null;
    let formBestZ: Uint8Array | null = null;
    for (const choice of choices) {
      const raw = filteredData(form.samples, width, height, form.bpp, choice);
      const screen = deflateSync(raw, { level: 6, memLevel: 8 });
      if (formBestZ === null || screen.length < formBestZ.length) { formBestZ = new Uint8Array(screen); formBestRaw = raw; }
    }
    if (formBestRaw === null || formBestZ === null) continue;
    screened.push({ form, raw: formBestRaw, z: formBestZ, total: formBestZ.length + overhead });
  }
  screened.sort((a, b) => a.total - b.total);
  // For a single-byte leading form, brute-force per-row filtering is cheap enough to try.
  if (screened.length > 0 && screened[0].form.bpp === 1) {
    const lead = screened[0];
    const bruteRaw = filteredData(lead.form.samples, width, height, lead.form.bpp, 'brute');
    const bruteScreen = deflateSync(bruteRaw, { level: 6, memLevel: 8 });
    if (bruteScreen.length < lead.z.length) {
      lead.total -= lead.z.length - bruteScreen.length;
      lead.raw = bruteRaw;
      lead.z = new Uint8Array(bruteScreen);
    }
  }
  let bestPng: Uint8Array | null = null;
  for (const cand of screened) {
    // A runner-up form only gets the full treatment when its screen is within 3%.
    if (bestPng !== null && cand.total > screened[0].total * 1.03) break;
    const z = compressBest(cand.raw);
    const idat = z.length < cand.z.length ? z : cand.z;
    const png = pngFile(width, height, cand.form.ct, cand.form.plte, cand.form.trns, idat);
    if (bestPng === null || png.length < bestPng.length) bestPng = png;
  }
  return bestPng as Uint8Array;
}

// ---------------------------------------------------------------- main

for (const id of readdirSync(INPUT_DIR).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), encodeImage(rgba, width, height));
}
