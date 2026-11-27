// Lossless PNG squeezer: reads each screenshot, re-encodes the identical
// pixels as the smallest PNG it can find. Plain Node built-ins only.
//
// Method: decode to RGBA, work out which colour types can hold the image
// exactly (palette when there are at most 256 colours, grey forms when every
// pixel is grey, RGB when opaque, a tRNS key when one transparent value
// suffices, RGBA otherwise), try a fixed list of row-filter strategies for
// each candidate form (fixed filters, minimum-sum, fewest-pairs, entropy,
// and a brute-force per-row choice weighed by real deflate runs), keep the
// form whose filtered bytes deflate smallest at level 6 (re-weighing the
// two finalists at level 9), then write that winner with the best of a few
// level-9 zlib settings and an optimal-parsing deflater of this entry's
// own. Every trial list is fixed, so two runs write identical bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------- CRC-32 (PNG chunk checksums) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------- PNG decoding ----------
const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(left, up, upLeft) {
  const p = left + up - upLeft;
  const dl = Math.abs(p - left);
  const du = Math.abs(p - up);
  const dul = Math.abs(p - upLeft);
  if (dl <= du && dl <= dul) return left;
  return du <= dul ? up : upLeft;
}

// Decode any 8-bit non-interlaced PNG of the accepted colour types to RGBA.
function decodeToRgba(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  while (pos + 8 <= bytes.length) {
    const len = view.getUint32(pos);
    const kind = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (kind === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { w: dv.getUint32(0), h: dv.getUint32(4), depth: data[8], ct: data[9] };
      if (data[12] !== 0) throw new Error('interlaced PNG not supported');
      if (header.depth !== 8) throw new Error('only 8-bit PNGs supported');
    } else if (kind === 'PLTE') palette = data;
    else if (kind === 'tRNS') trns = data;
    else if (kind === 'IDAT') idatParts.push(data);
    else if (kind === 'IEND') break;
  }
  if (!header || idatParts.length === 0) throw new Error('incomplete PNG');
  const { w, h, ct } = header;
  const bpp = CHANNELS[ct];
  const stride = w * bpp;
  const raw = inflateSync(Buffer.concat(idatParts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength))));
  if (raw.length !== h * (stride + 1)) throw new Error('inflated size mismatch');

  // Undo the per-row filters.
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? samples[dst + i - bpp] : 0;
      const above = y > 0 ? samples[up + i] : 0;
      const diag = y > 0 && i >= bpp ? samples[up + i - bpp] : 0;
      let pred = 0;
      if (ft === 1) pred = left;
      else if (ft === 2) pred = above;
      else if (ft === 3) pred = (left + above) >> 1;
      else if (ft === 4) pred = paethPredictor(left, above, diag);
      samples[dst + i] = (raw[src + i] + pred) & 0xff;
    }
  }

  // Expand samples to RGBA.
  const rgba = new Uint8Array(w * h * 4);
  const n = w * h;
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, w, h };
}

// ---------- Image analysis ----------
function analyse(rgba) {
  const n = rgba.length >> 2;
  let allOpaque = true;
  let allGrey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) allOpaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) allGrey = false;
    if (!tooMany) {
      const key = rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24);
      const c = counts.get(key);
      if (c === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(key, 1);
      } else counts.set(key, c + 1);
    }
  }
  return { allOpaque, allGrey, counts: tooMany ? null : counts };
}

// The single transparent value usable as a tRNS key, or -1. Requires every
// pixel to be opaque or that exact value at alpha 0, and no opaque pixel to
// share the value (otherwise it would wrongly decode as transparent).
function findTransparentKey(rgba, grey) {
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

// ---------- Candidate forms ----------
function channelSamples(rgba, ct) {
  if (ct === 6) return rgba;
  const n = rgba.length >> 2;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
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

function buildPaletteForm(rgba, counts, orderBy) {
  const entries = [];
  for (const [key, count] of counts) {
    entries.push({ r: key & 0xff, g: (key >> 8) & 0xff, b: (key >> 16) & 0xff, a: (key >> 24) & 0xff, count, key });
  }
  const luminance = (e) => 299 * e.r + 587 * e.g + 114 * e.b;
  const seenOrder = new Map(entries.map((e, i) => [e.key, i]));
  entries.sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty; // transparent entries first, tRNS stays short
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (orderBy === 'luminance') return luminance(x) - luminance(y) || x.key - y.key;
    if (orderBy === 'rgb') return (x.r << 16 | x.g << 8 | x.b) - (y.r << 16 | y.g << 8 | y.b) || x.key - y.key;
    if (orderBy === 'seen') return seenOrder.get(x.key) - seenOrder.get(y.key);
    return y.count - x.count || x.key - y.key;
  });
  const indexOf = new Map(entries.map((e, i) => [e.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let trnsLen = 0;
  entries.forEach((e, i) => {
    plte[i * 3] = e.r;
    plte[i * 3 + 1] = e.g;
    plte[i * 3 + 2] = e.b;
    if (e.a !== 255) trnsLen = i + 1;
  });
  const trns = trnsLen === 0 ? null : Uint8Array.from(entries.slice(0, trnsLen), (e) => e.a);
  const n = rgba.length >> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = indexOf.get(rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24));
  }
  return { ct: 3, bpp: 1, samples: indices, plte, trns };
}

function candidateForms(rgba) {
  const { allOpaque, allGrey, counts } = analyse(rgba);
  const forms = [];
  if (counts !== null) {
    forms.push({ ...buildPaletteForm(rgba, counts, 'count'), filters: [0, 'entropy'] });
    forms.push({ ...buildPaletteForm(rgba, counts, 'luminance'), filters: [0, 'minsum', 'pairs', 'entropy', 'brute'] });
    forms.push({ ...buildPaletteForm(rgba, counts, 'rgb'), filters: [0, 'entropy'] });
    forms.push({ ...buildPaletteForm(rgba, counts, 'seen'), filters: [0, 'entropy'] });
    if (!allGrey) return forms; // palette holds it in far fewer bytes than RGB/RGBA
  }
  const key = allOpaque ? -1 : findTransparentKey(rgba, allGrey);
  let ct;
  let trns = null;
  if (allGrey) {
    ct = allOpaque || key >= 0 ? 0 : 4;
    if (key >= 0) trns = Uint8Array.of(0, key);
  } else {
    ct = allOpaque || key >= 0 ? 2 : 6;
    if (key >= 0) trns = Uint8Array.of(0, key >> 16, 0, (key >> 8) & 0xff, 0, key & 0xff);
  }
  forms.push({
    ct,
    bpp: CHANNELS[ct],
    samples: channelSamples(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'entropy', 'brute'],
  });
  return forms;
}

// ---------- Row filtering ----------
function filterOneRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const diag = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paethPredictor(left, up, diag);
    out[i] = (cur[i] - pred) & 0xff;
  }
}

function signedAbsSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function distinctPairs(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const p = (row[i - 1] << 8) | row[i];
    if (seen[p] !== stamp) {
      seen[p] = stamp;
      n++;
    }
  }
  return n;
}

// Shannon entropy of the row's byte distribution, in bits: a cheap stand-in
// for how well deflate will do on the row.
function rowEntropy(row, freq) {
  freq.fill(0);
  for (let i = 0; i < row.length; i++) freq[row[i]]++;
  let e = 0;
  for (let i = 0; i < 256; i++) {
    const f = freq[i];
    if (f) e += f * Math.log2(f);
  }
  return row.length * Math.log2(row.length) - e;
}

// How much already-written filtered data brute force compresses each
// candidate row after, and the zlib level it weighs candidates at.
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// Filter every row of `samples` by a fixed type or a per-row heuristic.
// 'brute' weighs each candidate row by actually deflating it (filter byte
// included) after the filtered data written so far, and keeps the smallest.
function applyFilters(samples, w, h, bpp, choice) {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  const seen = new Uint32Array(65536);
  const freq = new Uint32Array(256);
  let stamp = 0;
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterOneRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterOneRow(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedAbsSum(trials[t].subarray(1));
      else if (choice === 'pairs') cost = distinctPairs(trials[t].subarray(1), seen, ++stamp);
      else if (choice === 'entropy') cost = rowEntropy(trials[t].subarray(1), freq);
      else {
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        const opts = { level: BRUTE_LEVEL, memLevel: 9 };
        if (before.length > 0) opts.dictionary = Buffer.from(before.buffer, before.byteOffset, before.byteLength);
        cost = deflateSync(Buffer.from(trials[t].buffer, trials[t].byteOffset, trials[t].byteLength), opts).length;
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestType = t;
      }
    }
    raw.set(trials[bestType], at);
  }
  return raw;
}

// ---------- Optimal-parsing deflate ----------
// A small zopfli-style deflater written for this entry: hash-chain match
// finding, a greedy parse to seed Huffman costs, then shortest-path
// (dynamic-programming) parses that choose literals vs matches by true bit
// cost, emitted as dynamic-Huffman blocks of about 256 KiB of input. It
// usually beats zlib level 9 by a few percent on filtered screenshot data.
// The caller verifies the stream by inflating it and falls back to zlib on
// any mismatch, so a bug here can only cost bytes, never correctness.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LEN_CANDIDATES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const IS_LEN_CANDIDATE = (() => { const t = new Uint8Array(259); for (const l of LEN_CANDIDATES) t[l] = 1; return t; })();

function lenSymbolOf(len) { let s = 28; while (LEN_BASE[s] > len) s--; return s; }
function distSymbolOf(d) { let s = 29; while (DIST_BASE[s] > d) s--; return s; }

function adler32Of(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length;) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) { a += buf[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Length-limited Huffman code lengths by package-merge.
function huffmanLengths(freq, maxBits) {
  const lengths = new Uint8Array(freq.length);
  const symbols = [];
  for (let i = 0; i < freq.length; i++) if (freq[i] > 0) symbols.push(i);
  if (symbols.length === 0) return lengths;
  if (symbols.length === 1) { lengths[symbols[0]] = 1; return lengths; }
  const singles = () => symbols.map((s) => ({ w: freq[s], syms: [s] })).sort((a, b) => a.w - b.w);
  let list = singles();
  for (let l = 1; l < maxBits; l++) {
    const pkgs = [];
    for (let k = 0; k + 1 < list.length; k += 2) pkgs.push({ w: list[k].w + list[k + 1].w, syms: list[k].syms.concat(list[k + 1].syms) });
    const fresh = singles();
    const merged = [];
    let i = 0, j = 0;
    while (i < pkgs.length || j < fresh.length) {
      if (j >= fresh.length || (i < pkgs.length && pkgs[i].w <= fresh[j].w)) merged.push(pkgs[i++]);
      else merged.push(fresh[j++]);
    }
    list = merged;
  }
  const chosen = list.slice(0, 2 * symbols.length - 2);
  for (const pkg of chosen) for (const s of pkg.syms) lengths[s]++;
  return lengths;
}

function canonicalCodes(lengths) {
  let maxBits = 0;
  for (const l of lengths) if (l > maxBits) maxBits = l;
  const blCount = new Uint32Array(maxBits + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const next = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) codes[i] = next[lengths[i]]++;
  return codes;
}

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.acc = 0;
    this.nbits = 0;
  }
  write(value, bits) {
    this.acc |= value << this.nbits;
    this.nbits += bits;
    while (this.nbits >= 8) {
      if (this.pos >= this.buf.length) {
        const bigger = new Uint8Array(this.buf.length * 2);
        bigger.set(this.buf);
        this.buf = bigger;
      }
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, bits) {
    let rev = 0;
    for (let i = 0; i < bits; i++) rev = (rev << 1) | ((code >>> i) & 1);
    this.write(rev, bits);
  }
  finish() {
    if (this.nbits > 0) {
      if (this.pos >= this.buf.length) {
        const bigger = new Uint8Array(this.buf.length + 1);
        bigger.set(this.buf);
        this.buf = bigger;
      }
      this.buf[this.pos++] = this.acc & 0xff;
    }
    return this.buf.subarray(0, this.pos);
  }
}

// Longest match (length, distance) at every position, by hash chains over
// 3-byte sequences. Positions inside a run of one byte take the distance-1
// match directly, which keeps filtered data (full of zero runs) fast.
function findMatches(data, chainLimit) {
  const n = data.length;
  const matchLen = new Uint16Array(n);
  const matchDist = new Uint16Array(n);
  const HASH_SIZE = 1 << 15;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HASH_SIZE - 1);
    if (i > 0 && data[i] === data[i - 1] && data[i] === data[i + 1]) {
      let run = 2;
      const cap = Math.min(258, n - i);
      while (run < cap && data[i + run] === data[i]) run++;
      if (run >= 3) { matchLen[i] = run; matchDist[i] = 1; }
      prev[i] = head[h];
      head[h] = i;
      continue;
    }
    let cand = head[h];
    let bestLen = 0, bestDist = 0, tries = 0, limit = chainLimit;
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && tries < limit) {
      const dist = i - cand;
      if (dist > 32768) break;
      if (bestLen === 0 || (bestLen < maxLen && data[cand + bestLen] === data[i + bestLen])) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l >= 3 && (l > bestLen || (l === bestLen && dist < bestDist))) {
          bestLen = l;
          bestDist = dist;
          if (l >= 258) break;
          if (l >= 64) limit = Math.min(limit, tries + 16);
          else if (l >= 32) limit = Math.min(limit, tries + 32);
        }
      }
      cand = prev[cand];
      tries++;
    }
    if (bestLen >= 3) { matchLen[i] = bestLen; matchDist[i] = bestDist; }
    prev[i] = head[h];
    head[h] = i;
  }
  return { matchLen, matchDist };
}

function greedyParse(data, matchLen, matchDist) {
  const tokens = [];
  const n = data.length;
  for (let i = 0; i < n;) {
    const ml = matchLen[i];
    if (ml >= 3) {
      if (i + 1 < n && matchLen[i + 1] > ml + 1) { tokens.push({ lit: data[i], at: i }); i++; continue; }
      const len = Math.min(ml, n - i);
      tokens.push({ len, dist: matchDist[i], at: i });
      i += len;
    } else { tokens.push({ lit: data[i], at: i }); i++; }
  }
  return tokens;
}

// Shortest-path parse: from the end, each position keeps the cheapest of a
// literal or a match of any candidate length, under the given bit costs.
function optimalParse(data, matchLen, matchDist, litBits, distBits) {
  const n = data.length;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Uint16Array(n);
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) { const s = lenSymbolOf(l); lenCost[l] = litBits[257 + s] + LEN_EXTRA[s]; }
  for (let i = n - 1; i >= 0; i--) {
    let best = litBits[data[i]] + cost[i + 1];
    let bl = 0, bd = 0;
    const ml = matchLen[i];
    if (ml >= 3) {
      const d = matchDist[i];
      const ds = distSymbolOf(d);
      const dc = distBits[ds] + DIST_EXTRA[ds];
      const maxL = Math.min(ml, n - i);
      for (const L of LEN_CANDIDATES) {
        if (L > maxL) break;
        const c = lenCost[L] + dc + cost[i + L];
        if (c < best) { best = c; bl = L; bd = d; }
      }
      if (maxL >= 3 && !IS_LEN_CANDIDATE[maxL]) {
        const c = lenCost[maxL] + dc + cost[i + maxL];
        if (c < best) { best = c; bl = maxL; bd = d; }
      }
    }
    cost[i] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
  const tokens = [];
  for (let i = 0; i < n;) {
    if (choiceLen[i] >= 3) { tokens.push({ len: choiceLen[i], dist: choiceDist[i], at: i }); i += choiceLen[i]; }
    else { tokens.push({ lit: data[i], at: i }); i++; }
  }
  return tokens;
}

function tokenFreqs(tokens, from, to) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let k = from; k < to; k++) {
    const t = tokens[k];
    if (t.lit !== undefined) litFreq[t.lit]++;
    else { litFreq[257 + lenSymbolOf(t.len)]++; distFreq[distSymbolOf(t.dist)]++; }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

// A lone 1-bit code is an incomplete prefix code; pair it with a dummy
// second code so every inflater accepts the tree.
function completeLoneCode(lengths, dummy) {
  let used = 0, lastUsed = -1;
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) { used++; lastUsed = i; }
  if (used === 1) lengths[lastUsed === dummy ? (dummy + 1) % lengths.length : dummy] = 1;
}

function emitBlock(bw, tokens, from, to, isFinal) {
  const { litFreq, distFreq } = tokenFreqs(tokens, from, to);
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  completeLoneCode(litLen, 0);
  completeLoneCode(distLen, 0);
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  let hlit = 288; while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const allLens = [...litLen.subarray(0, hlit), ...distLen.subarray(0, hdist)];
  const clenFreq = new Uint32Array(19);
  const clenOps = [];
  for (let i = 0; i < allLens.length;) {
    const v = allLens[i];
    let run = 1;
    while (i + run < allLens.length && allLens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clenOps.push({ sym: 18, extra: take - 11, ebits: 7 }); clenFreq[18]++; r -= take; }
      if (r >= 3) { clenOps.push({ sym: 17, extra: r - 3, ebits: 3 }); clenFreq[17]++; r = 0; }
      while (r-- > 0) { clenOps.push({ sym: 0 }); clenFreq[0]++; }
    } else {
      clenOps.push({ sym: v }); clenFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clenOps.push({ sym: 16, extra: take - 3, ebits: 2 }); clenFreq[16]++; r -= take; }
      while (r-- > 0) { clenOps.push({ sym: v }); clenFreq[v]++; }
    }
    i += run;
  }
  const clenLen = huffmanLengths(clenFreq, 7);
  completeLoneCode(clenLen, 18);
  const clenCode = canonicalCodes(clenLen);
  let hclen = 19; while (hclen > 4 && clenLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;

  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.write(clenLen[CLEN_ORDER[i]], 3);
  for (const op of clenOps) {
    bw.writeCode(clenCode[op.sym], clenLen[op.sym]);
    if (op.ebits) bw.write(op.extra, op.ebits);
  }
  for (let k = from; k < to; k++) {
    const t = tokens[k];
    if (t.lit !== undefined) bw.writeCode(litCode[t.lit], litLen[t.lit]);
    else {
      const ls = lenSymbolOf(t.len);
      bw.writeCode(litCode[257 + ls], litLen[257 + ls]);
      if (LEN_EXTRA[ls]) bw.write(t.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbolOf(t.dist);
      bw.writeCode(distCode[ds], distLen[ds]);
      if (DIST_EXTRA[ds]) bw.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeCode(litCode[256], litLen[256]);
}

// A zlib stream of `data` by optimal parsing, or null when anything about
// the result fails verification (the caller then keeps its zlib stream).
function deflateOptimal(data) {
  if (data.length < 1024) return null;
  const big = data.length > 3000000;
  const chain = big ? 32 : data.length > 1200000 ? 128 : 256;
  const { matchLen, matchDist } = findMatches(data, chain);
  let tokens = greedyParse(data, matchLen, matchDist);
  const passes = big ? 1 : data.length > 1200000 ? 2 : 3;
  for (let p = 0; p < passes; p++) {
    const { litFreq, distFreq } = tokenFreqs(tokens, 0, tokens.length);
    // Smooth the frequencies so every symbol has a code and therefore a
    // nonzero cost in the parse (a zero cost would corrupt the choice).
    const litSmooth = Uint32Array.from(litFreq, (f) => f + 1);
    const distSmooth = Uint32Array.from(distFreq, (f) => f + 1);
    const litBits = huffmanLengths(litSmooth, 15);
    const distBits = huffmanLengths(distSmooth, 15);
    tokens = optimalParse(data, matchLen, matchDist, litBits, distBits);
  }
  // Emit at a few block sizes and keep the smallest stream: per-block
  // Huffman headers pay off on varied data but cost on uniform data.
  let body = null;
  for (const blockSize of [131072, 262144, 524288, data.length]) {
    const bw = new BitWriter(data.length + (data.length >> 3) + 65536);
    let from = 0;
    while (from < tokens.length) {
      let to = from;
      const blockEnd = tokens[from].at + blockSize;
      while (to < tokens.length && tokens[to].at < blockEnd) to++;
      emitBlock(bw, tokens, from, to, to >= tokens.length);
      from = to;
    }
    const candidate = bw.finish();
    if (body === null || candidate.length < body.length) body = candidate;
  }
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32Of(data));
  // Verify before trusting it: the stream must inflate back to the input.
  try {
    const back = inflateSync(out);
    if (back.length !== data.length) return null;
    for (let i = 0; i < data.length; i++) if (back[i] !== data[i]) return null;
  } catch {
    return null;
  }
  return out;
}

// ---------- PNG encoding ----------
function chunk(kind, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = kind.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function assemblePng(w, h, form, idat) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, w);
  v.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = form.ct;
  const parts = [Uint8Array.from(SIG), chunk('IHDR', ihdr)];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
}

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_TRIALS = [
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_RLE },
];

function squeeze(rgba, w, h) {
  // Stage 1: weigh every candidate at level 6, keep the two lightest.
  const finalists = [];
  for (const form of candidateForms(rgba)) {
    const overhead = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    for (const choice of form.filters) {
      const raw = applyFilters(form.samples, w, h, form.bpp, choice);
      const weight = deflateSync(raw, SCREEN_OPTS).length + overhead;
      finalists.push({ form, raw, overhead, weight });
      finalists.sort((a, b) => a.weight - b.weight);
      if (finalists.length > 2) finalists.length = 2;
    }
  }
  // Stage 2: the level-6 order can misrank close candidates, so re-weigh the
  // finalists at level 9 before spending the full trial list on the winner.
  let best = finalists[0];
  if (finalists.length > 1) {
    let bestWeight = Infinity;
    for (const cand of finalists) {
      const weight = deflateSync(cand.raw, FINAL_TRIALS[1]).length + cand.overhead;
      if (weight < bestWeight) {
        bestWeight = weight;
        best = cand;
      }
    }
  }
  let idat = null;
  for (const opts of FINAL_TRIALS) {
    const z = deflateSync(best.raw, opts);
    if (idat === null || z.length < idat.length) idat = z;
  }
  const optimal = deflateOptimal(best.raw);
  if (optimal !== null && optimal.length < idat.length) {
    return assemblePng(w, h, best.form, optimal);
  }
  return assemblePng(w, h, best.form, new Uint8Array(idat.buffer, idat.byteOffset, idat.length));
}

// ---------- Driver ----------
const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(inputDir).sort()) {
  const bytes = new Uint8Array(readFileSync(join(inputDir, id, 'image.png')));
  const { rgba, w, h } = decodeToRgba(bytes);
  mkdirSync(join(outputDir, id), { recursive: true });
  writeFileSync(join(outputDir, id, 'image.png'), squeeze(rgba, w, h));
}
