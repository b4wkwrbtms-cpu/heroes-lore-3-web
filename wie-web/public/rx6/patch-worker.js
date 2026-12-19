// Applies a BPS patch to a disc image and stores the result in this site's private
// on-device storage (OPFS). Runs in a worker so a ~560MB image never has to sit in
// memory: the image is read, patched and written 8MB at a time.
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

function crcUpdate(crc, buf) {
  let c = crc;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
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

// Reads the BPS header and footer and checks the patch file itself.
function readPatch(patch) {
  if (patch.length < 19 || patch[0] !== 0x42 || patch[1] !== 0x50 || patch[2] !== 0x53 || patch[3] !== 0x31) {
    throw fail("not-bps", "패치 파일(.bps)이 아니에요.");
  }
  const view = new DataView(patch.buffer, patch.byteOffset, patch.byteLength);
  const end = patch.length - 12;
  if ((crcUpdate(0xffffffff, patch.subarray(0, patch.length - 4)) ^ 0xffffffff) >>> 0 !== view.getUint32(patch.length - 4, true)) {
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
    sourceSize, targetSize, start: p, end, num: () => num(), pos: () => p, skip: (n) => { p += n; },
    sourceCrc: view.getUint32(end, true), targetCrc: view.getUint32(end + 4, true),
  };
}

async function openOutput(size) {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(OUT_NAME, { create: true });
  if (typeof handle.createSyncAccessHandle !== "function") {
    throw fail("no-storage", "이 브라우저는 게임을 기기에 저장하는 기능을 지원하지 않아요. iOS를 최신으로 업데이트해 주세요.");
  }
  const access = await handle.createSyncAccessHandle();
  access.truncate(size);
  return access;
}

async function removeOutput() {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(OUT_NAME);
  } catch (e) {}
}

// source + patch -> patched image. This patch format describes the output from start
// to end; the actions used are "same as the original here" and "these new bytes".
async function applyPatch(source, patchBuf, opts) {
  const patch = new Uint8Array(patchBuf);
  const info = readPatch(patch);
  if (source.size !== info.sourceSize) {
    throw fail("wrong-size", "원본 파일 크기가 달라요.", { got: source.size, want: info.sourceSize });
  }
  if (info.targetSize !== info.sourceSize) {
    throw fail("unsupported", "이 패치는 지원하지 않는 형식이에요.");
  }
  const access = await openOutput(info.targetSize);
  let srcCrc = 0xffffffff, outCrc = 0xffffffff;
  let action = 0, remain = 0;
  try {
    for (let pos = 0; pos < source.size; pos += STEP) {
      const chunkEnd = Math.min(source.size, pos + STEP);
      const buf = new Uint8Array(await source.slice(pos, chunkEnd).arrayBuffer());
      srcCrc = crcUpdate(srcCrc, buf);
      let out = pos;
      while (out < chunkEnd) {
        if (remain === 0) {
          if (info.pos() >= info.end) throw fail("patch-damaged", "패치 파일이 손상됐어요. 다시 받아 주세요.");
          const v = info.num();
          action = v & 3;
          remain = Math.floor(v / 4) + 1;
          if (action > 1) throw fail("unsupported", "이 패치는 지원하지 않는 형식이에요.");
        }
        const n = Math.min(remain, chunkEnd - out);
        if (action === 1) {
          const at = info.pos();
          buf.set(patch.subarray(at, at + n), out - pos);
          info.skip(n);
        }
        out += n;
        remain -= n;
      }
      outCrc = crcUpdate(outCrc, buf);
      let written = 0;
      while (written < buf.length) written += access.write(buf.subarray(written), { at: pos + written });
      postMessage({ type: "progress", done: chunkEnd, total: source.size });
    }
    access.flush();
  } finally {
    access.close();
  }
  srcCrc = (srcCrc ^ 0xffffffff) >>> 0;
  outCrc = (outCrc ^ 0xffffffff) >>> 0;
  if (!opts.skipChecks) {
    if (srcCrc !== info.sourceCrc) {
      await removeOutput();
      throw fail("wrong-source", "원본 파일이 패치가 요구하는 판과 달라요.", { got: hex8(srcCrc), want: hex8(info.sourceCrc) });
    }
    if (outCrc !== info.targetCrc || remain !== 0 || info.pos() !== info.end) {
      await removeOutput();
      throw fail("bad-result", "패치 결과가 맞지 않아요. 파일을 다시 받아 주세요.");
    }
  }
  return { size: info.targetSize, crc: hex8(outCrc), patched: true };
}

// Stores an image as it is (already patched, or played without the patch).
async function storePlain(source) {
  const access = await openOutput(source.size);
  let crc = 0xffffffff;
  try {
    for (let pos = 0; pos < source.size; pos += STEP) {
      const buf = new Uint8Array(await source.slice(pos, Math.min(source.size, pos + STEP)).arrayBuffer());
      crc = crcUpdate(crc, buf);
      let written = 0;
      while (written < buf.length) written += access.write(buf.subarray(written), { at: pos + written });
      postMessage({ type: "progress", done: pos + buf.length, total: source.size });
    }
    access.flush();
  } finally {
    access.close();
  }
  return { size: source.size, crc: hex8((crc ^ 0xffffffff) >>> 0), patched: false };
}

onmessage = async (ev) => {
  const m = ev.data;
  try {
    let result;
    if (m.type === "patch") result = await applyPatch(m.source, m.patch, m.opts || {});
    else if (m.type === "store") result = await storePlain(m.source);
    else if (m.type === "remove") { await removeOutput(); result = {}; }
    else throw fail("unknown", "알 수 없는 요청이에요.");
    postMessage({ type: "done", result });
  } catch (e) {
    postMessage({ type: "error", code: e.code || "error", message: e.message || String(e), got: e.got, want: e.want });
  }
};
