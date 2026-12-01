// Reads a DS game from a .nds file or a .zip that contains one, without loading
// the whole archive into memory at once. Exposes MapleImport on the global object.
(function (root) {
  "use strict";

  function u16(b, o) { return b[o] | (b[o + 1] << 8); }
  function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }

  async function bytes(blob, start, end) {
    return new Uint8Array(await blob.slice(start, end).arrayBuffer());
  }

  async function isZip(blob) {
    if (blob.size < 4) return false;
    const h = await bytes(blob, 0, 4);
    return h[0] === 0x50 && h[1] === 0x4b && (h[2] === 3 || h[2] === 5) && (h[3] === 4 || h[3] === 6);
  }

  // Locate the largest *.nds entry through the central directory.
  async function findNdsEntry(blob) {
    const tailLen = Math.min(blob.size, 65557);
    const tail = await bytes(blob, blob.size - tailLen, blob.size);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (u32(tail, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("압축 파일 구조를 읽을 수 없어요.");
    const cdSize = u32(tail, eocd + 12);
    const cdOff = u32(tail, eocd + 16);
    const cd = await bytes(blob, cdOff, cdOff + cdSize);
    const dec = new TextDecoder();
    let best = null;
    for (let p = 0; p + 46 <= cd.length && u32(cd, p) === 0x02014b50;) {
      const method = u16(cd, p + 10);
      const compSize = u32(cd, p + 20);
      const size = u32(cd, p + 24);
      const nameLen = u16(cd, p + 28);
      const extraLen = u16(cd, p + 30);
      const commentLen = u16(cd, p + 32);
      const localOff = u32(cd, p + 42);
      const name = dec.decode(cd.subarray(p + 46, p + 46 + nameLen));
      if (/\.nds$/i.test(name) && (!best || size > best.size)) best = { name, method, compSize, size, localOff };
      p += 46 + nameLen + extraLen + commentLen;
    }
    if (!best) throw new Error("압축 파일 안에 .nds 게임 파일이 없어요.");
    const lh = await bytes(blob, best.localOff, best.localOff + 30);
    if (u32(lh, 0) !== 0x04034b50) throw new Error("압축 파일이 손상된 것 같아요.");
    best.dataStart = best.localOff + 30 + u16(lh, 26) + u16(lh, 28);
    return best;
  }

  async function extractNds(blob, onProgress) {
    const e = await findNdsEntry(blob);
    const raw = blob.slice(e.dataStart, e.dataStart + e.compSize);
    if (e.method === 0) return { name: e.name, blob: raw };
    if (e.method !== 8) throw new Error("지원하지 않는 압축 방식이에요. 파일 앱에서 압축을 푼 뒤 .nds 파일을 골라 주세요.");
    if (typeof DecompressionStream === "undefined") {
      throw new Error("이 기기에서는 압축을 바로 풀 수 없어요. 파일 앱에서 zip을 눌러 압축을 푼 뒤 .nds 파일을 골라 주세요.");
    }
    const reader = raw.stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const parts = [];
    let pending = [];
    let pendingBytes = 0;
    let done = 0;
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      pending.push(r.value);
      pendingBytes += r.value.length;
      done += r.value.length;
      if (pendingBytes >= 16 * 1024 * 1024) {
        parts.push(new Blob(pending));
        pending = [];
        pendingBytes = 0;
      }
      if (onProgress) onProgress(done / e.size);
    }
    if (pending.length) parts.push(new Blob(pending));
    const out = new Blob(parts, { type: "application/octet-stream" });
    if (out.size !== e.size) throw new Error("압축을 푸는 중 크기가 맞지 않아요. 파일이 손상됐을 수 있어요.");
    return { name: e.name, blob: out };
  }

  // Read the cartridge header; returns null when the data is not a DS game.
  async function readHeader(blob) {
    if (blob.size < 0x200) return null;
    const h = await bytes(blob, 0, 0x200);
    let title = "";
    for (let i = 0; i < 12; i++) title += h[i] ? String.fromCharCode(h[i]) : "";
    let code = "";
    for (let i = 12; i < 16; i++) code += String.fromCharCode(h[i]);
    // Same 16-byte id the DeSmuME-wasm player uses for save names.
    let gameId = "";
    for (let i = 0; i < 16; i++) gameId += h[i] === 0 ? " " : String.fromCharCode(h[i]);
    const printable = /^[\x20-\x7e]*$/.test(title + code);
    const arm9Off = u32(h, 0x20);
    if (!printable || arm9Off < 0x200 || arm9Off >= blob.size) return null;
    return { title: title.trim(), code, gameId };
  }

  async function importGame(file, onProgress) {
    let name = file.name || "game.nds";
    let blob = file;
    if (await isZip(file)) {
      const r = await extractNds(file, onProgress);
      name = r.name;
      blob = r.blob;
    }
    const header = await readHeader(blob);
    if (!header) throw new Error("닌텐도 DS 게임 파일(.nds)이 아닌 것 같아요.");
    return { name, blob, header };
  }

  root.MapleImport = { importGame, readHeader, extractNds, findNdsEntry };
})(typeof window !== "undefined" ? window : globalThis);
