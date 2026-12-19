// Game file handling for the rx6 page, in a worker so a ~600MB disc image never has to
// sit in memory. Everything is read, processed and written a few MB at a time, and the
// result lives in this site's private on-device storage (OPFS).
//
//   store  : keep a .bin as it is
//   un7z   : unpack the first stream of a (split) .7z archive
//   patch  : apply a BPS patch to the stored image, in place (OPFS copy only)
//   remove : delete the stored image
"use strict";

const OUT_NAME = "rx6.bin";
const STEP = 8 * 1024 * 1024;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crcUpdate(crc, buf, from, to) {
  let c = crc;
  const end = to === undefined ? buf.length : to;
  for (let i = from || 0; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c;
}

function hex8(v) {
  return (v >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

function fail(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra || {});
  return e;
}

async function openAccess(create) {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(OUT_NAME, { create: !!create });
  if (typeof handle.createSyncAccessHandle !== "function") {
    throw fail("no-storage", "이 브라우저는 게임을 기기에 저장하는 기능을 지원하지 않아요. iOS를 최신으로 업데이트해 주세요.");
  }
  return await handle.createSyncAccessHandle();
}

async function removeOutput() {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(OUT_NAME);
  } catch (e) {}
}

function writeAll(access, buf, at) {
  let written = 0;
  while (written < buf.length) written += access.write(buf.subarray(written), { at: at + written });
}

function readAll(access, buf, at) {
  let got = 0;
  while (got < buf.length) {
    const n = access.read(buf.subarray(got), { at: at + got });
    if (!n) throw fail("read", "저장된 게임 파일을 읽지 못했어요.");
    got += n;
  }
}

let lastStage = "", lastPct = 0;
function progress(done, total, stage) {
  lastStage = stage; lastPct = Math.floor((done / total) * 100);
  postMessage({ type: "progress", done, total, stage });
}

// Two places the image can be kept. The fast one is a file in OPFS. Where the browser
// refuses that, the image is kept as 8MB pieces in IndexedDB instead.
const DB_NAME = "rx6-store", DB_STORE = "chunks";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function dbRun(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, mode);
    fn(tx.objectStore(DB_STORE));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
async function clearDb() {
  try {
    const db = await openDb();
    await dbRun(db, "readwrite", (st) => st.clear());
    db.close();
  } catch (e) {}
}

class OpfsSink {
  static async open() {
    await removeOutput(); // also drops anything a stopped earlier attempt left behind
    const s = new OpfsSink();
    s.access = await openAccess(true);
    s.pos = 0;
    return s;
  }
  async append(buf) { writeAll(this.access, buf, this.pos); this.pos += buf.length; }
  async finish() { this.access.truncate(this.pos); this.access.flush(); this.access.close(); this.access = null; }
  async abort() { try { if (this.access) this.access.close(); } catch (e) {} await removeOutput(); }
}

class IdbSink {
  static async open() {
    const s = new IdbSink();
    s.db = await openDb();
    await dbRun(s.db, "readwrite", (st) => st.clear());
    s.buf = new Uint8Array(STEP); s.len = 0; s.count = 0;
    return s;
  }
  async put(bytes) {
    const blob = new Blob([bytes]);
    const key = this.count++;
    await dbRun(this.db, "readwrite", (st) => st.put(blob, key));
  }
  async append(src) {
    let from = 0;
    while (from < src.length) {
      const n = Math.min(src.length - from, STEP - this.len);
      this.buf.set(src.subarray(from, from + n), this.len);
      this.len += n; from += n;
      if (this.len === STEP) { await this.put(this.buf.slice(0)); this.len = 0; }
    }
  }
  async finish() {
    if (this.len > 0) { await this.put(this.buf.slice(0, this.len)); this.len = 0; }
    this.db.close();
  }
  async abort() { try { this.db.close(); } catch (e) {} await clearDb(); }
}

function describe(e) {
  return e ? ((e.name ? e.name + ": " : "") + (e.message || String(e))) : "";
}

// Runs a job that writes the image through a sink; tries OPFS, then IndexedDB.
async function withSink(job, opts) {
  let first = null;
  if (!opts.forceIdb) {
    let sink = null;
    try {
      sink = await OpfsSink.open();
      const r = await job(sink);
      await sink.finish();
      await clearDb();
      return Object.assign(r, { store: "opfs" });
    } catch (e) {
      if (sink) await sink.abort();
      if (e.code) throw e;
      first = { text: describe(e), stage: lastStage, pct: lastPct };
    }
  }
  let sink = null;
  try {
    sink = await IdbSink.open();
    const r = await job(sink);
    await sink.finish();
    await removeOutput();
    return Object.assign(r, { store: "idb" });
  } catch (e) {
    if (sink) await sink.abort();
    if (e.code) throw e;
    const second = { text: describe(e), stage: lastStage, pct: lastPct };
    throw fail("storage", "기기에 저장하지 못했어요.", { detail: [first, second].filter(Boolean).map((x) => x.stage + " " + x.pct + "% · " + x.text).join("\n") });
  }
}

// ---------------------------------------------------------------- store a .bin as it is
async function storePlain(source, sink) {
  let crc = 0xffffffff;
  progress(0, source.size, "save");
  for (let pos = 0; pos < source.size; pos += STEP) {
    const buf = new Uint8Array(await source.slice(pos, Math.min(source.size, pos + STEP)).arrayBuffer());
    crc = crcUpdate(crc, buf);
    await sink.append(buf);
    progress(pos + buf.length, source.size, "save");
  }
  return { size: source.size, crc: hex8((crc ^ 0xffffffff) >>> 0) };
}

// ---------------------------------------------------------------- BPS patch, in place
function readPatch(patch) {
  if (patch.length < 19 || patch[0] !== 0x42 || patch[1] !== 0x50 || patch[2] !== 0x53 || patch[3] !== 0x31) {
    throw fail("not-bps", "패치 파일(.bps)이 아니에요.");
  }
  const view = new DataView(patch.buffer, patch.byteOffset, patch.byteLength);
  const end = patch.length - 12;
  if ((crcUpdate(0xffffffff, patch, 0, patch.length - 4) ^ 0xffffffff) >>> 0 !== view.getUint32(patch.length - 4, true)) {
    throw fail("patch-damaged", "패치 파일이 손상됐어요. 다시 받아 주세요.");
  }
  let p = 4;
  const num = () => {
    let data = 0, shift = 1;
    for (;;) {
      const x = patch[p++];
      data += (x & 0x7f) * shift;
      if (x & 0x80) break;
      shift *= 128;
      data += shift;
    }
    return data;
  };
  const sourceSize = num();
  const targetSize = num();
  const metaLen = num(); // read first: num() moves p
  p += metaLen;
  return {
    sourceSize, targetSize, end, num, pos: () => p, skip: (n) => { p += n; },
    sourceCrc: view.getUint32(end, true), targetCrc: view.getUint32(end + 4, true),
  };
}

// The stored image is checked against the patch first (size, then checksum, read-only).
// Only then are the patch's new bytes written over the matching places, and the result
// is checked against the checksum the patch promises.
async function applyPatch(patchBuf, opts) {
  const patch = new Uint8Array(patchBuf);
  const info = readPatch(patch);
  const access = await openAccess(false);
  let outCrc = 0xffffffff;
  let action = 0, remain = 0;
  try {
    const size = access.getSize();
    if (size !== info.sourceSize) throw fail("wrong-size", "게임 파일 크기가 패치와 맞지 않아요.", { got: size, want: info.sourceSize });
    if (info.targetSize !== info.sourceSize) throw fail("unsupported", "이 패치는 지원하지 않는 형식이에요.");
    const buf = new Uint8Array(STEP);

    let srcCrc = 0xffffffff;
    for (let pos = 0; pos < size; pos += STEP) {
      const part = buf.subarray(0, Math.min(STEP, size - pos));
      readAll(access, part, pos);
      srcCrc = crcUpdate(srcCrc, part);
      progress(pos + part.length, size * 2, "check");
    }
    srcCrc = (srcCrc ^ 0xffffffff) >>> 0;
    if (!opts.skipChecks && srcCrc !== info.sourceCrc) {
      throw fail("wrong-source", "게임 파일이 패치가 요구하는 판과 달라요.", { got: hex8(srcCrc), want: hex8(info.sourceCrc) });
    }

    for (let pos = 0; pos < size; pos += STEP) {
      const chunkEnd = Math.min(size, pos + STEP);
      const part = buf.subarray(0, chunkEnd - pos);
      readAll(access, part, pos);
      let out = pos, changed = false;
      while (out < chunkEnd) {
        if (remain === 0) {
          if (info.pos() >= info.end) throw fail("patch-damaged", "패치 파일이 손상됐어요. 다시 받아 주세요.");
          const v = info.num();
          action = v & 3;
          remain = Math.floor(v / 4) + 1;
          // Only "same as the original here" (0) and "these new bytes" (1) keep every
          // byte in its place, which is what makes patching in place possible.
          if (action > 1) throw fail("unsupported", "이 패치는 지원하지 않는 형식이에요.");
        }
        const n = Math.min(remain, chunkEnd - out);
        if (action === 1) {
          const at = info.pos();
          part.set(patch.subarray(at, at + n), out - pos);
          info.skip(n);
          changed = true;
        }
        out += n;
        remain -= n;
      }
      outCrc = crcUpdate(outCrc, part);
      if (changed) writeAll(access, part, pos);
      progress(size + chunkEnd, size * 2, "patch");
    }
    access.flush();
    outCrc = (outCrc ^ 0xffffffff) >>> 0;
    if (!opts.skipChecks && (outCrc !== info.targetCrc || remain !== 0 || info.pos() !== info.end)) {
      throw fail("bad-result", "패치 결과가 맞지 않아서 게임 파일을 지웠어요. 게임 파일을 다시 넣어 주세요.");
    }
    access.close();
    return { size, crc: hex8(outCrc), patched: true };
  } catch (e) {
    access.close();
    // Nothing is written before the checks pass; after that a failure leaves a half
    // patched file, which must not be kept.
    if (e.code === "bad-result" || e.code === "patch-damaged" || e.code === "read") await removeOutput();
    throw e;
  }
}

// ---------------------------------------------------------------- .7z (LZMA2) unpacking
// Reads the pieces of a split archive as one stream and decodes the first packed stream.
// The decoder follows the public LZMA / LZMA2 format description (range coder with
// adaptive bit models, literal / match / rep states, length and distance coding).

class Input {
  constructor(blob, start) { this.blob = blob; this.at = start; this.buf = new Uint8Array(0); this.pos = 0; }
  async need(n) {
    if (this.buf.length - this.pos >= n) return;
    const keep = this.buf.subarray(this.pos);
    const want = Math.max(n - keep.length, 4 * 1024 * 1024);
    const more = new Uint8Array(await this.blob.slice(this.at, Math.min(this.blob.size, this.at + want)).arrayBuffer());
    this.at += more.length;
    const next = new Uint8Array(keep.length + more.length);
    next.set(keep, 0);
    next.set(more, keep.length);
    this.buf = next;
    this.pos = 0;
    if (next.length < n) throw fail("7z-short", "압축 파일이 중간에 끝나요. 조각이 빠졌거나 덜 받아진 조각이 있어요.");
  }
}

const WINDOW = 64 * 1024 * 1024; // covers every dictionary size 7-Zip normally uses

// probability table layout
const P_IS_MATCH = 0, P_IS_REP = 192, P_IS_REP_G0 = 204, P_IS_REP_G1 = 216, P_IS_REP_G2 = 228,
  P_IS_REP0_LONG = 240, P_POS_SLOT = 432, P_SPEC_POS = 688, P_ALIGN = 803, P_LEN = 819,
  P_REP_LEN = 1333, P_LIT = 1847;
// a length coder is: choice, choice2, low[16][8], mid[16][8], high[256]  (514 entries)

class Lzma {
  constructor() {
    this.win = new Uint8Array(WINDOW);
    this.wpos = 0;        // write position in the window
    this.total = 0;       // bytes produced since the last dictionary reset
    this.produced = 0;    // bytes produced overall
    this.probs = new Uint16Array(0);
    this.lc = 0; this.lp = 0; this.pb = 0;
    this.state = 0; this.rep0 = 0; this.rep1 = 0; this.rep2 = 0; this.rep3 = 0;
  }
  setProps(d) {
    if (d >= 225) throw fail("7z-bad", "지원하지 않는 압축 형식이에요.");
    this.lc = d % 9; d = Math.floor(d / 9); this.lp = d % 5; this.pb = Math.floor(d / 5);
    if (this.lc + this.lp > 4) throw fail("7z-bad", "지원하지 않는 압축 형식이에요.");
    this.probs = new Uint16Array(P_LIT + (0x300 << (this.lc + this.lp)));
  }
  resetState() {
    this.probs.fill(1024);
    this.state = 0; this.rep0 = 0; this.rep1 = 0; this.rep2 = 0; this.rep3 = 0;
  }
  putRaw(src, from, len) {
    const win = this.win;
    let w = this.wpos;
    for (let i = 0; i < len; i++) { win[w] = src[from + i]; w++; if (w === WINDOW) w = 0; }
    this.wpos = w; this.total += len; this.produced += len;
  }
  // Decodes one LZMA2 compressed chunk: inp[from .. from+packSize) -> outSize bytes.
  decode(inp, from, packSize, outSize) {
    const probs = this.probs, win = this.win;
    const lc = this.lc, lpMask = (1 << this.lp) - 1, pbMask = (1 << this.pb) - 1;
    let state = this.state, rep0 = this.rep0, rep1 = this.rep1, rep2 = this.rep2, rep3 = this.rep3;
    let wpos = this.wpos, total = this.total;
    let ip = from;
    const iend = from + packSize;
    if (packSize < 5 || inp[ip] !== 0) throw fail("7z-bad", "압축 파일이 손상됐어요.");
    let code = ((inp[ip + 1] << 24) | (inp[ip + 2] << 16) | (inp[ip + 3] << 8) | inp[ip + 4]) >>> 0;
    let range = 0xffffffff;
    ip += 5;
    let left = outSize;

    const bit = (idx) => {
      const p = probs[idx];
      const bound = (range >>> 11) * p;
      let b;
      if (code < bound) { range = bound; probs[idx] = p + ((2048 - p) >>> 5); b = 0; }
      else { range = (range - bound) >>> 0; code = (code - bound) >>> 0; probs[idx] = p - (p >>> 5); b = 1; }
      if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | inp[ip++]) >>> 0; }
      return b;
    };
    const tree = (base, bits) => {
      let m = 1;
      for (let i = 0; i < bits; i++) m = (m << 1) | bit(base + m);
      return m - (1 << bits);
    };
    const treeRev = (base, bits) => {
      let m = 1, sym = 0;
      for (let i = 0; i < bits; i++) { const b = bit(base + m); m = (m << 1) | b; sym |= b << i; }
      return sym;
    };
    const direct = (bits) => {
      let res = 0;
      for (; bits > 0; bits--) {
        range >>>= 1;
        let b = 0;
        if (code >= range) { code = (code - range) >>> 0; b = 1; }
        res = ((res << 1) | b) >>> 0;
        if (range < 0x1000000) { range = (range << 8) >>> 0; code = ((code << 8) | inp[ip++]) >>> 0; }
      }
      return res;
    };
    const length = (base, posState) => {
      if (bit(base) === 0) return tree(base + 2 + (posState << 3), 3);
      if (bit(base + 1) === 0) return 8 + tree(base + 130 + (posState << 3), 3);
      return 16 + tree(base + 258, 8);
    };
    const bad = () => fail("7z-bad", "압축 파일이 손상됐거나 지원하지 않는 설정으로 압축됐어요.");

    while (left > 0) {
      const posState = total & pbMask;
      if (bit(P_IS_MATCH + (state << 4) + posState) === 0) {
        const prev = total === 0 ? 0 : win[wpos === 0 ? WINDOW - 1 : wpos - 1];
        const base = P_LIT + 0x300 * (((total & lpMask) << lc) + (prev >> (8 - lc)));
        let sym = 1;
        if (state >= 7) {
          let d = wpos - rep0 - 1; if (d < 0) d += WINDOW;
          let mb = win[d];
          do {
            const mbit = (mb >> 7) & 1;
            mb <<= 1;
            const b = bit(base + ((1 + mbit) << 8) + sym);
            sym = (sym << 1) | b;
            if (mbit !== b) break;
          } while (sym < 0x100);
        }
        while (sym < 0x100) sym = (sym << 1) | bit(base + sym);
        win[wpos] = sym & 0xff; wpos++; if (wpos === WINDOW) wpos = 0;
        total++; left--;
        state = state < 4 ? 0 : (state < 10 ? state - 3 : state - 6);
        continue;
      }
      let len;
      if (bit(P_IS_REP + state) !== 0) {
        if (total === 0) throw bad();
        if (bit(P_IS_REP_G0 + state) === 0) {
          if (bit(P_IS_REP0_LONG + (state << 4) + posState) === 0) {
            if (rep0 >= total || rep0 >= WINDOW) throw bad();
            state = state < 7 ? 9 : 11;
            let d = wpos - rep0 - 1; if (d < 0) d += WINDOW;
            win[wpos] = win[d]; wpos++; if (wpos === WINDOW) wpos = 0;
            total++; left--;
            continue;
          }
        } else {
          let dist;
          if (bit(P_IS_REP_G1 + state) === 0) dist = rep1;
          else {
            if (bit(P_IS_REP_G2 + state) === 0) dist = rep2;
            else { dist = rep3; rep3 = rep2; }
            rep2 = rep1;
          }
          rep1 = rep0;
          rep0 = dist;
        }
        len = length(P_REP_LEN, posState);
        state = state < 7 ? 8 : 11;
      } else {
        rep3 = rep2; rep2 = rep1; rep1 = rep0;
        len = length(P_LEN, posState);
        state = state < 7 ? 7 : 10;
        const slot = tree(P_POS_SLOT + ((len < 4 ? len : 3) << 6), 6);
        if (slot < 4) rep0 = slot;
        else {
          const nb = (slot >> 1) - 1;
          let dist = ((2 | (slot & 1)) << nb) >>> 0;
          if (slot < 14) dist += treeRev(P_SPEC_POS + dist - slot, nb);
          else {
            dist = (dist + ((direct(nb - 4) << 4) >>> 0)) >>> 0;
            dist = (dist + treeRev(P_ALIGN, 4)) >>> 0;
          }
          rep0 = dist;
        }
      }
      len += 2;
      if (rep0 >= total || rep0 >= WINDOW || len > left) throw bad();
      let d = wpos - rep0 - 1; if (d < 0) d += WINDOW;
      left -= len; total += len;
      if (d + len <= WINDOW && wpos + len <= WINDOW && rep0 + 1 >= len) {
        win.copyWithin(wpos, d, d + len);
        wpos += len; if (wpos === WINDOW) wpos = 0;
      } else {
        for (; len > 0; len--) {
          win[wpos] = win[d];
          wpos++; if (wpos === WINDOW) wpos = 0;
          d++; if (d === WINDOW) d = 0;
        }
      }
    }
    if (ip > iend) throw bad();
    this.state = state; this.rep0 = rep0; this.rep1 = rep1; this.rep2 = rep2; this.rep3 = rep3;
    this.wpos = wpos; this.total = total; this.produced += outSize;
  }
}

async function un7z(parts, sink) {
  const all = new Blob(parts);
  const head = new Uint8Array(await all.slice(0, 32).arrayBuffer());
  const sig = [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c];
  if (head.length < 32 || !sig.every((b, i) => head[i] === b)) {
    throw fail("7z-bad", "첫 조각(.001)이 빠졌거나 7z 압축 파일이 아니에요.");
  }
  const dv = new DataView(head.buffer);
  const want = 32 + dv.getUint32(12, true) + dv.getUint32(16, true) * 4294967296 + dv.getUint32(20, true);
  if (all.size < want) throw fail("7z-missing", "압축 파일 조각이 모자라요.", { got: all.size, want });

  progress(0, want, "unpack");
  const inp = new Input(all, 32);
  const lz = new Lzma();
  const SYNC = [0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0];
  const pending = new Uint8Array(4 * 1024 * 1024);
  let pendLen = 0, flushed = 0, started = false, outPos = 0, crc = 0xffffffff;
  let needProps = true, needDictReset = true;

  const emit = async () => {
    let from = 0;
    if (!started) {
      // A tiny text file may sit in front of the image in the same stream: start at
      // the first raw-sector marker.
      from = -1;
      for (let k = 0; k + 12 <= Math.min(pendLen, 8192); k++) {
        if (SYNC.every((b, i) => pending[k + i] === b)) { from = k; break; }
      }
      if (from < 0) throw fail("7z-not-disc", "압축 파일 안의 첫 파일이 플레이스테이션 디스크 이미지(.bin)가 아니에요.");
      started = true;
    }
    const part = pending.subarray(from, pendLen);
    crc = crcUpdate(crc, part);
    await sink.append(part);
    outPos += part.length;
    pendLen = 0;
  };
  // Moves newly decoded bytes out of the window; writes whenever 4MB has gathered.
  const drain = async () => {
    let n = lz.produced - flushed;
    let r = lz.wpos - n; if (r < 0) r += WINDOW;
    while (n > 0) {
      const take = Math.min(n, WINDOW - r, pending.length - pendLen);
      pending.set(lz.win.subarray(r, r + take), pendLen);
      pendLen += take; r += take; if (r === WINDOW) r = 0; n -= take; flushed += take;
      if (pendLen === pending.length) await emit();
    }
  };

  {
    for (;;) {
      await inp.need(1);
      const control = inp.buf[inp.pos++];
      if (control === 0) break;
      if (control === 1 || control === 2) {
        if (control === 1) { lz.total = 0; needDictReset = false; }
        else if (needDictReset) throw fail("7z-bad", "지원하지 않는 압축 방식이에요. (LZMA2만 지원해요)");
        await inp.need(2);
        const size = ((inp.buf[inp.pos] << 8) | inp.buf[inp.pos + 1]) + 1;
        inp.pos += 2;
        await inp.need(size);
        lz.putRaw(inp.buf, inp.pos, size);
        inp.pos += size;
      } else if (control >= 0x80) {
        await inp.need(5);
        const b = inp.buf, p = inp.pos;
        const outSize = (((control & 0x1f) << 16) | (b[p] << 8) | b[p + 1]) + 1;
        const packSize = ((b[p + 2] << 8) | b[p + 3]) + 1;
        const mode = (control >> 5) & 3;
        inp.pos += 4;
        if (mode === 3) { lz.total = 0; needDictReset = false; }
        else if (needDictReset) throw fail("7z-bad", "지원하지 않는 압축 방식이에요. (LZMA2만 지원해요)");
        if (mode >= 2) { lz.setProps(inp.buf[inp.pos++]); needProps = false; }
        else if (needProps) throw fail("7z-bad", "압축 파일이 손상됐어요.");
        if (mode >= 1) lz.resetState();
        await inp.need(packSize);
        lz.decode(inp.buf, inp.pos, packSize, outSize);
        inp.pos += packSize;
      } else {
        throw fail("7z-bad", "지원하지 않는 압축 방식이에요. (LZMA2만 지원해요)");
      }
      await drain();
      progress(Math.min(inp.at, want), want, "unpack");
    }
    if (pendLen > 0 || !started) await emit();
    if (outPos % 2352 !== 0) {
      throw fail("7z-not-disc", "압축 파일 구성이 지원하는 형태가 아니에요. 압축을 풀어서 .bin 파일만 넣어 주세요.");
    }
  }
  return { size: outPos, crc: hex8((crc ^ 0xffffffff) >>> 0) };
}

onmessage = async (ev) => {
  const m = ev.data;
  try {
    let result;
    const opts = m.opts || {};
    if (m.type === "store") result = await withSink((sink) => storePlain(m.source, sink), opts);
    else if (m.type === "un7z") result = await withSink((sink) => un7z(m.parts, sink), opts);
    else if (m.type === "patch") result = await applyPatch(m.patch, opts);
    else if (m.type === "remove") { await removeOutput(); await clearDb(); result = {}; }
    else throw fail("unknown", "알 수 없는 요청이에요.");
    postMessage({ type: "done", result });
  } catch (e) {
    postMessage({
      type: "error", code: e.code || "error", message: e.message || String(e), got: e.got, want: e.want,
      detail: e.detail || (e.code ? "" : lastStage + " " + lastPct + "% · " + describe(e)),
    });
  }
};
