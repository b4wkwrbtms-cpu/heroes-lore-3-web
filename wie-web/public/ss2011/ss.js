// 2011 슈퍼사커 player: runs the game's 32-bit ARM engine (the Thumb library the Android release keeps inside
// its arm64 library) in sscore.wasm and shows it on an iPhone in landscape. The game draws its own touch
// buttons (CLR/OK and the play pad); the page hands it the fingers with their pointer ids.
const VERSION = "2";
const $ = id => document.getElementById(id);

// ---------------------------------------------------------------------------------------------
// Preferences (prefixed: the origin is shared with the other games of this site)
const PREF_KEY = "ss2011.prefs";
const prefs = Object.assign(
  { quality: "hd", color: "vivid", glow: "off", fit: "keep", screen: "notch", sound: "on", perf: "off" },
  (() => { try { return JSON.parse(localStorage.getItem(PREF_KEY)) || {}; } catch { return {}; } })(),
);
const savePrefs = () => { try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch {} };

function toast(msg, ms = 2200) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), ms);
}

// ---------------------------------------------------------------------------------------------
// IndexedDB: game files and saves
const DB_NAME = "soccer2011-player";
let dbPromise;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      // "backup": the version of each of the game's save files from before it was last replaced or removed
      for (const name of ["game", "files", "backup"]) if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function idb(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
const idbGet = (store, key) => idb(store, "readonly", s => s.get(key));
const idbPut = (store, key, v) => idb(store, "readwrite", s => s.put(v, key));
const idbDel = (store, key) => idb(store, "readwrite", s => s.delete(key));
const idbClear = store => idb(store, "readwrite", s => s.clear());
async function idbEntries(store) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const out = [];
    const tx = d.transaction(store, "readonly");
    const req = tx.objectStore(store).openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (c) { out.push([c.key, c.value]); c.continue(); }
    };
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error);
  });
}

// ---------------------------------------------------------------------------------------------
// Zip reading (the game arrives as the apk, or as a zip holding it)
async function readZip(blob) {
  const tailLen = Math.min(blob.size, 66000);
  const tail = new DataView(await blob.slice(blob.size - tailLen).arrayBuffer());
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("zip 또는 apk 파일이 아니에요");
  const count = tail.getUint16(eocd + 10, true);
  const cdSize = tail.getUint32(eocd + 12, true);
  const cdOff = tail.getUint32(eocd + 16, true);
  const cd = new DataView(await blob.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const entries = [];
  const dec = new TextDecoder();
  for (let p = 0, n = 0; n < count && p + 46 <= cd.byteLength; n++) {
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const method = cd.getUint16(p + 10, true);
    const csize = cd.getUint32(p + 20, true);
    const usize = cd.getUint32(p + 24, true);
    const nameLen = cd.getUint16(p + 28, true), extraLen = cd.getUint16(p + 30, true), commentLen = cd.getUint16(p + 32, true);
    const lho = cd.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(cd.buffer, p + 46, nameLen));
    entries.push({ name, method, csize, usize, lho });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
async function zipData(blob, e) {
  const lh = new DataView(await blob.slice(e.lho, e.lho + 30).arrayBuffer());
  const start = e.lho + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
  const raw = blob.slice(start, start + e.csize);
  if (e.method === 0) return new Uint8Array(await raw.arrayBuffer());
  if (e.method !== 8) throw new Error("지원하지 않는 압축 방식이에요");
  return new Uint8Array(await new Response(raw.stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
}


// ---------------------------------------------------------------------------------------------
// The game file. The Android release this player was made for keeps the game in lib/arm64-v8a/libgameDSO.so,
// a 64-bit runtime with the original 32-bit engine stored inside it as a whole ELF file; older releases have
// the engine itself under lib/armeabi*. Either way the 32-bit engine is what runs here.
const ENTRY = "Java_com_gamevil_nexus2_Natives_NativeRender";
function findBytes(hay, needle, from = 0) {
  outer: for (let i = from; i <= hay.length - needle.length; i++) {
    if (hay[i] !== needle[0]) continue;
    for (let j = 1; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}
function isArm32Engine(b) {
  return b.length > 52 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46 && b[4] === 1 && b[18] === 40 &&
    findBytes(b, new TextEncoder().encode(ENTRY)) >= 0;
}
// the embedded engine: an ELF32 ARM image inside the bigger library; its size is where its section table ends
function embeddedEngine(so) {
  const magic = [0x7f, 0x45, 0x4c, 0x46, 1, 1, 1];
  for (let i = findBytes(so, magic, 1); i >= 0; i = findBytes(so, magic, i + 1)) {
    const dv = new DataView(so.buffer, so.byteOffset + i);
    if (dv.getUint16(18, true) !== 40) continue;
    const end = dv.getUint32(32, true) + dv.getUint16(48, true) * dv.getUint16(46, true);
    if (end < 52 || i + end > so.length) continue;
    const img = so.slice(i, i + end);
    if (isArm32Engine(img)) return img;
  }
  return null;
}
async function importGame(file, progress) {
  progress(0.02);
  let apk = file;
  let entries = await readZip(file);
  const libs = es => es.filter(e => /^lib\/[^/]+\/libgameDSO\.so$/.test(e.name));
  if (!libs(entries).length) {
    // an apk inside a zip: skip the "._" copies macOS and iPhone zips add (__MACOSX/), try every apk in it
    const inner = entries.filter(e => /\.apk$/i.test(e.name) && !/(^|\/)__MACOSX\//.test(e.name) && !/(^|\/)\._/.test(e.name));
    let found = false;
    for (const e of inner) {
      progress(0.05);
      try {
        const blob = new Blob([await zipData(file, e)]);
        const es = await readZip(blob);
        if (libs(es).length) { apk = blob; entries = es; found = true; break; }
      } catch {}
    }
    if (!found) throw new Error("zip 안에서 슈퍼사커 apk를 찾지 못했어요");
  }
  let engine = null;
  // the 32-bit engine itself first, then the one inside the 64-bit library
  for (const e of libs(entries).sort((a, b) => (a.name.includes("arm64") ? 1 : 0) - (b.name.includes("arm64") ? 1 : 0))) {
    const so = await zipData(apk, e);
    engine = isArm32Engine(so) ? so : embeddedEngine(so);
    if (engine) break;
  }
  if (!engine) throw new Error("슈퍼사커 2011 게임 엔진을 찾지 못했어요 (libgameDSO.so)");
  progress(0.1);
  const assetEntries = entries.filter(e => e.name.startsWith("assets/") && !e.name.endsWith("/"));
  const parts = [];
  const index = {};
  let total = 0;
  for (let i = 0; i < assetEntries.length; i++) {
    const e = assetEntries[i];
    const buf = await zipData(apk, e);
    index[e.name.slice(7)] = [total, buf.length];
    parts.push(buf);
    total += buf.length;
    if (i % 16 === 0) progress(0.1 + 0.7 * (i / assetEntries.length));
  }
  if (!Object.keys(index).length) throw new Error("게임 데이터(assets)가 없어요");
  const assets = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { assets.set(p, off); off += p.length; }
  progress(0.84);
  const sounds = {};
  for (const e of entries.filter(e => /^res\/raw\/s\d+\.ogg$/i.test(e.name)))
    sounds[e.name.slice(8).replace(/\.[^.]+$/, "")] = (await zipData(apk, e)).buffer;
  const titleEntry = entries.find(e => e.name === "res/drawable/title.png");
  const title = titleEntry ? (await zipData(apk, titleEntry)).buffer : null;
  progress(0.94);
  await idbPut("game", "so", engine.buffer);
  await idbPut("game", "assets", assets.buffer);
  await idbPut("game", "index", index);
  await idbPut("game", "sounds", sounds);
  await idbPut("game", "title", title);
  await idbPut("game", "meta", { version: VERSION, imported: Date.now() });
  progress(1);
}

// ---------------------------------------------------------------------------------------------
// Layout: the game's screen is 400x240 (the Android release's own size). In portrait the whole frame is
// turned 90° so the phone can be held sideways even with the rotation lock on. 비율 유지 keeps the shape
// (5:3) and centres it; 꽉 채우기 stretches it over the whole screen.
const layout = { rotated: false, lw: 0, lh: 0, stage: { x: 0, y: 0, w: 0, h: 0 } };
const LCD_W = 400, LCD_H = 240;
function readInsets() {
  const cs = getComputedStyle($("probe"));
  return { t: parseFloat(cs.paddingTop) || 0, r: parseFloat(cs.paddingRight) || 0, b: parseFloat(cs.paddingBottom) || 0, l: parseFloat(cs.paddingLeft) || 0 };
}
function cameraOnLeft(rotated) {
  if (rotated) return true;
  const a = typeof screen.orientation?.angle === "number" ? screen.orientation.angle : window.orientation;
  return !(a === 270 || a === -90);
}
function landscapeMetrics() {
  const vw = window.innerWidth, vh = window.innerHeight, ins = readInsets();
  const rotated = vh > vw;
  const lw = rotated ? vh : vw, lh = rotated ? vw : vh;
  const inset = Math.max(rotated ? ins.t : Math.max(ins.l, ins.r), 0);
  const camLeft = cameraOnLeft(rotated);
  const mode = prefs.screen;
  const camMargin = mode === "full" ? 0 : inset;
  const otherMargin = mode === "safe" ? (rotated ? ins.b : inset) : 0;
  const l = camLeft ? camMargin : otherMargin, r = camLeft ? otherMargin : camMargin;
  return { vw, vh, rotated, lw, lh, l, r, camLeft };
}
function applyLayout() {
  const m = landscapeMetrics();
  const frame = $("frame");
  frame.style.width = m.lw + "px";
  frame.style.height = m.lh + "px";
  frame.style.transform = m.rotated ? `translate(${m.vw}px, 0) rotate(90deg)` : "none";
  const aw = m.lw - m.l - m.r, ah = m.lh;
  let sw, sh;
  if (prefs.fit === "fill") { sw = Math.round(aw); sh = Math.round(ah); }
  else { const scale = Math.min(aw / LCD_W, ah / LCD_H); sw = Math.round(LCD_W * scale); sh = Math.round(LCD_H * scale); }
  const sx = Math.round(m.l + (aw - sw) / 2), sy = Math.round((ah - sh) / 2);
  Object.assign(layout, { rotated: m.rotated, lw: m.lw, lh: m.lh, stage: { x: sx, y: sy, w: sw, h: sh } });
  const st = $("stage");
  st.style.left = sx + "px";
  st.style.top = sy + "px";
  st.style.width = sw + "px";
  st.style.height = sh + "px";
  // the settings button: in a side margin when there is one, otherwise small and faint at the top middle
  const side = $("side");
  const margin = m.camLeft ? sx : m.lw - sx - sw;
  const other = m.camLeft ? m.lw - sx - sw : sx;
  const room = Math.max(margin, other);
  side.classList.toggle("mini", room < 44);
  if (room >= 44) {
    const onCam = margin >= other;
    const cx = (onCam ? m.camLeft : !m.camLeft) ? room / 2 : m.lw - room / 2;
    side.style.left = cx - 20 + "px";
    side.style.top = Math.max(8, Math.round(m.lh * 0.04)) + "px";
  } else {
    side.style.left = sx + Math.round(sw * 0.5) - 15 + "px";
    side.style.top = sy + 2 + "px";
  }
  renderer?.resize(sw, sh);
}
// client point -> game coordinates
function toLcd(cx, cy) {
  const r = $("stage").getBoundingClientRect();
  let x, y;
  if (layout.rotated) {
    x = ((cy - r.top) / r.height) * LCD_W;
    y = ((r.right - cx) / r.width) * LCD_H;
  } else {
    x = ((cx - r.left) / r.width) * LCD_W;
    y = ((cy - r.top) / r.height) * LCD_H;
  }
  return [Math.max(0, Math.min(LCD_W - 1, Math.floor(x))), Math.max(0, Math.min(LCD_H - 1, Math.floor(y)))];
}

// ---------------------------------------------------------------------------------------------
// Renderer: RGB565 frame -> screen (smooth or sharp bilinear, or the original pixels), with an optional
// glow on bright coloured parts and a little more colour. The game is drawn at about the screen's own
// resolution, so no upscaling filter is needed.
const VS = `attribute vec2 aPos; varying vec2 vUv; uniform float uFlip;
void main(){ vUv = vec2(aPos.x * 0.5 + 0.5, uFlip > 0.5 ? 0.5 - aPos.y * 0.5 : aPos.y * 0.5 + 0.5); gl_Position = vec4(aPos, 0.0, 1.0); }`;
// HD: an xBR-style pass doubles the picture, rounding the stair steps of diagonal edges into lines (pass 1
// decides per pixel corner, pass 2 draws); the output pass then scales that the last bit to the screen.
const FS_XBR_DEC = `precision highp float; varying vec2 vUv; uniform sampler2D uTex; uniform vec2 uTexSize; uniform vec2 uReg;
vec3 px(vec2 c, vec2 o){ return texture2D(uTex, clamp(c + o / uTexSize, vec2(0.5) / uTexSize, (uReg - 0.5) / uTexSize)).rgb; }
float wd(vec3 a, vec3 b){
  vec3 d = a - b;
  return 48.0 * abs(dot(d, vec3(0.299, 0.587, 0.114))) + 7.0 * abs(dot(d, vec3(-0.169, -0.331, 0.5))) + 6.0 * abs(dot(d, vec3(0.5, -0.419, -0.081)));
}
bool eq(vec3 a, vec3 b){ return wd(a, b) < 2.4; }
// one corner, named as if it were the bottom-right one. Result: 0 none, else 1 + 2 shallow + 4 steep + 8 if H's colour
float corner(vec3 E, vec3 B, vec3 D, vec3 F, vec3 H, vec3 C, vec3 G, vec3 I, vec3 F4, vec3 H5, vec3 I4, vec3 I5){
  if (eq(E, F) || eq(E, H)) return 0.0;
  bool keep = (!eq(F, B) && !eq(H, D)) || (eq(E, I) && !eq(F, I4) && !eq(H, I5)) || eq(E, G) || eq(E, C);
  if (!keep) return 0.0;
  float slash = wd(E, C) + wd(E, G) + wd(I, F4) + wd(I, H5) + 4.0 * wd(H, F);
  float back = wd(H, D) + wd(H, I5) + wd(F, I4) + wd(F, B) + 4.0 * wd(E, I);
  if (slash >= back) return 0.0;
  float v = 1.0, fg = wd(F, G), hc = wd(H, C);
  if (2.0 * fg <= hc && !eq(E, G) && !eq(D, G)) v += 2.0;
  if (fg >= 2.0 * hc && !eq(E, C) && !eq(B, C)) v += 4.0;
  if (wd(E, F) > wd(E, H)) v += 8.0;
  return v;
}
void main(){
  vec2 c = (floor(vUv * uReg) + 0.5) / uTexSize;
  vec3 A1 = px(c, vec2(-1.0, -2.0)), B1 = px(c, vec2(0.0, -2.0)), C1 = px(c, vec2(1.0, -2.0));
  vec3 A0 = px(c, vec2(-2.0, -1.0)), A = px(c, vec2(-1.0, -1.0)), B = px(c, vec2(0.0, -1.0)), C = px(c, vec2(1.0, -1.0)), C4 = px(c, vec2(2.0, -1.0));
  vec3 D0 = px(c, vec2(-2.0, 0.0)), D = px(c, vec2(-1.0, 0.0)), E = px(c, vec2(0.0)), F = px(c, vec2(1.0, 0.0)), F4 = px(c, vec2(2.0, 0.0));
  vec3 G0 = px(c, vec2(-2.0, 1.0)), G = px(c, vec2(-1.0, 1.0)), H = px(c, vec2(0.0, 1.0)), I = px(c, vec2(1.0, 1.0)), I4 = px(c, vec2(2.0, 1.0));
  vec3 G5 = px(c, vec2(-1.0, 2.0)), H5 = px(c, vec2(0.0, 2.0)), I5 = px(c, vec2(1.0, 2.0));
  // bottom-right, top-right, top-left, bottom-left: the neighbourhood turned so each is bottom-right
  gl_FragColor = vec4(corner(E, B, D, F, H, C, G, I, F4, H5, I4, I5), corner(E, D, H, B, F, A, I, C, B1, F4, C1, C4),
                      corner(E, H, F, D, B, G, C, A, D0, B1, A0, A1), corner(E, F, B, H, D, I, A, G, H5, D0, G5, G0)) / 255.0;
}`;
const FS_XBR = `precision highp float; varying vec2 vUv; uniform sampler2D uTex; uniform sampler2D uDec; uniform vec2 uTexSize; uniform vec2 uReg; uniform float uScale;
vec3 px(vec2 c, vec2 o){ return texture2D(uTex, clamp(c + o / uTexSize, vec2(0.5) / uTexSize, (uReg - 0.5) / uTexSize)).rgb; }
void apply(float v, float s, float t, vec3 F, vec3 H, float d, inout float best, inout vec3 col){
  if (v < 0.5) return;
  float m = smoothstep(0.5 - d * 1.414, 0.5 + d * 1.414, s + t);
  if (mod(floor(v / 2.0), 2.0) > 0.5) m = max(m, smoothstep(0.25 - d * 1.118, 0.25 + d * 1.118, t + 0.5 * s));
  if (mod(floor(v / 4.0), 2.0) > 0.5) m = max(m, smoothstep(0.25 - d * 1.118, 0.25 + d * 1.118, s + 0.5 * t));
  if (m > best) { best = m; col = v >= 8.0 ? H : F; }
}
void main(){
  vec2 p = vUv * uReg; vec2 ip = floor(p); vec2 f = p - ip - 0.5; vec2 c = (ip + 0.5) / uTexSize;
  vec4 code = floor(texture2D(uDec, (ip + 0.5) / uReg) * 255.0 + 0.5); // the decisions of pass 1
  vec3 E = px(c, vec2(0.0));
  if (code.r + code.g + code.b + code.a < 0.5) { gl_FragColor = vec4(E, 1.0); return; }
  vec3 R = px(c, vec2(1.0, 0.0)), Dn = px(c, vec2(0.0, 1.0)), U = px(c, vec2(0.0, -1.0)), L = px(c, vec2(-1.0, 0.0));
  float d = 0.5 / uScale, best = 0.0; vec3 col = E;
  apply(code.r, f.x, f.y, R, Dn, d, best, col);
  apply(code.g, -f.y, f.x, U, R, d, best, col);
  apply(code.b, -f.x, -f.y, L, U, d, best, col);
  apply(code.a, f.y, -f.x, Dn, L, d, best, col);
  gl_FragColor = vec4(mix(E, col, best), 1.0);
}`;
const FS_BRIGHT = `precision highp float; varying vec2 vUv; uniform sampler2D uTex; uniform vec2 uTexSize; uniform vec2 uReg;
void main(){
  vec2 q = (floor(vUv * uReg) * 2.0 + 1.0) / uTexSize;
  vec3 c = texture2D(uTex, q).rgb;
  float m = max(c.r, max(c.g, c.b)), n = min(c.r, min(c.g, c.b));
  float sat = (m - n) / max(m, 0.001);
  float k = smoothstep(0.55, 0.92, m) * smoothstep(0.3, 0.7, sat);
  gl_FragColor = vec4(c * k, 1.0);
}`;
const FS_BLUR = `precision highp float; varying vec2 vUv; uniform sampler2D uTex; uniform vec2 uTexSize; uniform vec2 uDir;
void main(){
  vec2 d = uDir / uTexSize;
  vec3 c = texture2D(uTex, vUv).rgb * 0.227;
  c += (texture2D(uTex, vUv + d * 1.385).rgb + texture2D(uTex, vUv - d * 1.385).rgb) * 0.316;
  c += (texture2D(uTex, vUv + d * 3.231).rgb + texture2D(uTex, vUv - d * 3.231).rgb) * 0.070;
  gl_FragColor = vec4(c, 1.0);
}`;
const FS_OUT = `precision highp float; varying vec2 vUv; uniform sampler2D uTex; uniform vec2 uTexSize; uniform vec2 uReg; uniform vec2 uOut;
uniform float uMode; uniform float uVivid; uniform sampler2D uBloom; uniform float uGlow;
void main(){
  vec2 p = vUv * uReg; vec2 uv;
  if (uMode > 1.5) uv = (floor(p) + 0.5) / uTexSize; // original pixels
  else if (uMode > 0.5) { // sharp bilinear: whole-pixel steps with a thin blend at the seams
    vec2 scale = max(uOut / uReg, vec2(1.0));
    vec2 ip = floor(p); vec2 cd = p - ip - 0.5; vec2 rr = 0.5 - 0.5 / scale;
    vec2 f = (cd - clamp(cd, -rr, rr)) * scale + 0.5;
    uv = (ip + f) / uTexSize;
  } else uv = p / uTexSize;
  vec3 c = texture2D(uTex, uv).rgb;
  if (uGlow > 0.0) c = 1.0 - (1.0 - c) * (1.0 - clamp(texture2D(uBloom, vUv).rgb * uGlow, 0.0, 1.0));
  if (uVivid > 0.0) {
    float l = dot(c, vec3(0.299, 0.587, 0.114));
    c = mix(vec3(l), c, 1.0 + 0.14 * uVivid);
    c = (c - 0.5) * (1.0 + 0.06 * uVivid) + 0.5;
  }
  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl", { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: "high-performance" });
    if (!gl) throw new Error("WebGL을 쓸 수 없어요");
    this.gl = gl;
    this.out = this.program(FS_OUT);
    this.bright = this.program(FS_BRIGHT);
    this.blur = this.program(FS_BLUR);
    this.xbr = this.program(FS_XBR);
    this.xbrDec = this.program(FS_XBR_DEC);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.srcW = 400;
    this.srcH = 240;
    this.src = this.texture(400, 240, gl.RGB, gl.UNSIGNED_SHORT_5_6_5);
    this.fbos = [];
    this.dirty = true;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
  }
  program(fs) {
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(p, 0, "aPos");
    gl.linkProgram(p);
    const u = {};
    for (const n of ["uTex", "uTexSize", "uReg", "uOut", "uMode", "uVivid", "uFlip", "uBloom", "uGlow", "uDir", "uDec", "uScale"]) u[n] = gl.getUniformLocation(p, n);
    return { p, u };
  }
  texture(w, h, fmt, type) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, fmt, w, h, 0, fmt, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }
  fbo(i, w, h) {
    const gl = this.gl;
    let f = this.fbos[i];
    if (f && f.w === w && f.h === h) return f;
    if (f) { gl.deleteFramebuffer(f.fb); gl.deleteTexture(f.tex); }
    const tex = this.texture(w, h, gl.RGBA, gl.UNSIGNED_BYTE);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    f = this.fbos[i] = { fb, tex, w, h };
    return f;
  }
  resize(cssW, cssH) {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.canvas.width = Math.round(cssW * dpr);
    this.canvas.height = Math.round(cssH * dpr);
    this.dirty = true;
  }
  upload(pixels, w, h) {
    const gl = this.gl;
    if (w !== this.srcW || h !== this.srcH) {
      gl.deleteTexture(this.src);
      this.src = this.texture(w, h, gl.RGB, gl.UNSIGNED_SHORT_5_6_5);
      this.srcW = w;
      this.srcH = h;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.src);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGB, gl.UNSIGNED_SHORT_5_6_5, pixels);
    this.dirty = true;
  }
  pass(prog, tex, texW, texH, regW, regH, target, outW, outH, extra) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fb : null);
    gl.viewport(0, 0, outW, outH);
    gl.useProgram(prog.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(prog.u.uTex, 0);
    gl.uniform2f(prog.u.uTexSize, texW, texH);
    gl.uniform2f(prog.u.uReg, regW, regH);
    gl.uniform1f(prog.u.uFlip, target ? 0 : 1);
    extra?.(gl, prog.u);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  draw() {
    const gl = this.gl;
    const W = this.srcW, H = this.srcH;
    const glow = prefs.glow === "strong" ? 0.9 : prefs.glow === "soft" ? 0.45 : 0;
    let bloom = null;
    if (glow) {
      const bw = W >> 1, bh = H >> 1;
      const g0 = this.fbo(0, bw, bh), g1 = this.fbo(1, bw, bh);
      this.pass(this.bright, this.src, W, H, bw, bh, g0, bw, bh);
      for (const [from, to, dx, dy] of [[g0, g1, 1, 0], [g1, g0, 0, 1], [g0, g1, 2, 0], [g1, g0, 0, 2]])
        this.pass(this.blur, from.tex, bw, bh, bw, bh, to, bw, bh, (gl, u) => gl.uniform2f(u.uDir, dx, dy));
      bloom = g0.tex;
    }
    let tex = this.src, tw = W, th = H;
    if (prefs.quality === "hd") {
      const dec = this.fbo(2, W, H), b = this.fbo(3, W * 2, H * 2);
      this.pass(this.xbrDec, this.src, W, H, W, H, dec, W, H);
      this.pass(this.xbr, this.src, W, H, W, H, b, W * 2, H * 2, (gl, u) => {
        gl.uniform1f(u.uScale, 2);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, dec.tex);
        gl.uniform1i(u.uDec, 1);
        gl.activeTexture(gl.TEXTURE0);
      });
      tex = b.tex; tw = W * 2; th = H * 2;
    }
    this.dirty = false;
    const ow = this.canvas.width, oh = this.canvas.height;
    this.pass(this.out, tex, tw, th, tw, th, null, ow, oh, (gl, u) => {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, bloom || tex);
      gl.uniform1i(u.uBloom, 1);
      gl.uniform1f(u.uGlow, glow);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform2f(u.uOut, ow, oh);
      gl.uniform1f(u.uMode, prefs.quality === "pixel" ? 2 : prefs.quality === "sharp" || prefs.quality === "hd" ? 1 : 0);
      gl.uniform1f(u.uVivid, prefs.color === "vivid" ? 1 : 0);
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Text: the game draws its words through Java (NexusFont), one character cell at a time into a small
// bitmap that it then reads back; here a canvas does what Android's Paint and Canvas did.
const FONT_FAMILY = '"Apple SD Gothic Neo", "Noto Sans KR", "Helvetica Neue", "Malgun Gothic", sans-serif';
class TextEngine {
  constructor() {
    this.size = 12;
    this.color = 0xff000000 | 0;
    this.aa = true;
    this.colorkey = 0xffff00ff | 0;
    this.bpp = 32;
    this.str = "";
    this.rect = [0, 0, 0, 0];
    this.size2 = [0, 0];
    this.utf8 = new TextDecoder("utf-8");
    this.euc = new TextDecoder("euc-kr");
    this.u16 = new TextDecoder("utf-16le");
    this.setBitmap(32, 32);
    this.widthCache = new Map();
    this.metricsCache = new Map();
    this.decoded = new Map();
    this.f32 = new Float32Array(1);
    this.i32 = new Int32Array(this.f32.buffer);
  }
  setBitmap(w, h) {
    this.w = Math.max(1, w);
    this.h = Math.max(1, h);
    this.canvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(this.w, this.h) : Object.assign(document.createElement("canvas"), { width: this.w, height: this.h });
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
  }
  font() { return `${this.size}px ${FONT_FAMILY}`; }
  width(s) {
    const key = this.size + "\u0001" + s;
    let v = this.widthCache.get(key);
    if (v === undefined) {
      this.ctx.font = this.font();
      v = this.ctx.measureText(s).width;
      if (this.widthCache.size > 20000) this.widthCache.clear();
      this.widthCache.set(key, v);
    }
    return v;
  }
  metrics() {
    let m = this.metricsCache.get(this.size);
    if (!m) {
      this.ctx.font = this.font();
      const t = this.ctx.measureText("Ag한");
      const asc = t.fontBoundingBoxAscent ?? this.size * 0.93;
      const desc = t.fontBoundingBoxDescent ?? this.size * 0.24;
      // Paint.FontMetricsInt rounds outwards; Java's GFA_GetAscent returns -ceil(ascent)
      m = { ascent: Math.ceil(asc), descent: Math.ceil(desc) };
      this.metricsCache.set(this.size, m);
    }
    return m;
  }
  charHeight() { return Math.trunc(this.size); }
  // Paint.breakText(s, true, maxWidth): how many characters from the start fit in maxWidth
  breakText(s, maxW) {
    if (this.width(s) <= maxW) return s.length;
    let lo = 0, hi = s.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.width(s.slice(0, mid)) <= maxW) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
  // the game sets the same few strings again every frame: decoded strings are kept by their bytes
  decode(mode, bytes) {
    let h = 2166136261 ^ mode;
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619);
    const key = h + ":" + bytes.length;
    const hit = this.decoded.get(key);
    if (hit && hit.b.length === bytes.length && hit.b.every((v, i) => v === bytes[i])) return hit.s;
    const s = mode === 2 ? this.euc.decode(bytes) : mode === 3 ? this.u16.decode(bytes) : this.utf8.decode(bytes);
    if (this.decoded.size > 4000) this.decoded.clear();
    this.decoded.set(key, { b: bytes.slice(), s });
    return s;
  }
  draw(mem, ptr, x, y) {
    const g = this.ctx;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.w, this.h);
    if (this.bpp === 16) {
      g.fillStyle = argbCss(this.colorkey);
      g.fillRect(0, 0, this.w, this.h);
    }
    g.font = this.font();
    g.textBaseline = "alphabetic";
    g.fillStyle = argbCss(this.color);
    g.fillText(this.str, x, y);
    if (!ptr) return;
    const img = g.getImageData(0, 0, this.w, this.h).data;
    const n = this.w * this.h;
    if (this.bpp === 16) {
      const out = new Uint16Array(mem.buffer, ptr, n);
      for (let i = 0, j = 0; i < n; i++, j += 4) out[i] = ((img[j] >> 3) << 11) | ((img[j + 1] >> 2) << 5) | (img[j + 2] >> 3);
    } else {
      // Bitmap.copyPixelsToBuffer: premultiplied colour, alpha in the top byte
      const out = new Uint32Array(mem.buffer, ptr, n);
      const aa = this.aa;
      for (let i = 0, j = 0; i < n; i++, j += 4) {
        let a = img[j + 3];
        if (!a) { out[i] = 0; continue; }
        let r = img[j], gg = img[j + 1], b = img[j + 2];
        if (!aa) {
          if (a < 128) { out[i] = 0; continue; }
          a = 255;
        } else if (a < 255) {
          r = (r * a + 127) / 255 | 0; gg = (gg * a + 127) / 255 | 0; b = (b * a + 127) / 255 | 0;
        }
        out[i] = ((a << 24) | (r << 16) | (gg << 8) | b) >>> 0;
      }
    }
  }
  // the operations core/jni.c asks for
  fromBits(v) { this.i32[0] = v; return this.f32[0]; }
  toBits(v) { this.f32[0] = v; return this.i32[0]; }
  op(mem, op, a, b, ptr, len) {
    switch (op) {
      case 1: { // set the string: a = 0 UTF-8 (b = character count to keep, 0 for all), 2 KSC5601, 3 UTF-16
        let s = ptr ? this.decode(a, new Uint8Array(mem.buffer, ptr, len)) : "";
        if (a === 0 && b > 0 && b < s.length) s = s.slice(0, b);
        this.str = s;
        return 0;
      }
      case 2: this.size = this.fromBits(a) || 12; return 0;
      case 3: this.color = a; return 0;
      case 4: { // GFA_DrawFont: the string at the left edge, baseline one line down
        const m = this.metrics();
        this.draw(mem, ptr, 0, this.charHeight() - m.descent + 1);
        this.rect = [0, 0, this.width(this.str), this.charHeight() + 1];
        return 0;
      }
      case 5: return this.toBits(this.width(this.str));
      case 6: this.bpp = len & 0xff; this.aa = !!(len & 0x100); this.setBitmap(a, b); return 0;
      case 7: { const m = this.metrics(); return (m.ascent << 16) | (m.descent & 0xffff); }
      case 9: { // GFA_GetWordwrapPositionEx(maxWidth, int[] out)
        const maxW = this.fromBits(a);
        let s = this.str, count = 0, pos = 0;
        const out = ptr ? new Int32Array(mem.buffer, ptr, b) : null;
        for (;;) {
          const brk = this.breakText(s, maxW);
          if (s.length <= 0 || brk <= 0 || brk >= s.length) return count;
          s = s.slice(brk);
          pos += brk;
          if (out && count < b) out[count] = pos;
          count++;
        }
      }
      case 10: return this.str.length;
      case 11: return this.color;
      case 12: return this.toBits(this.size);
      case 13: return this.charHeight();
      case 14: return Math.trunc(this.width("뷁"));
      case 15: { const r = new Float32Array(mem.buffer, ptr, 4); r.set(this.rect); return 0; }
      case 16: { // GFA_MeasureText(?, maxWidth): widest wrapped line and the height of the lines
        const maxW = this.fromBits(b) || 1e9;
        let s = this.str, lines = 1, widest = 0;
        for (;;) {
          const brk = Math.max(1, this.breakText(s, maxW));
          widest = Math.max(widest, this.width(s.slice(0, brk)));
          if (brk >= s.length) break;
          s = s.slice(brk);
          lines++;
        }
        const r = new Float32Array(mem.buffer, ptr, 2);
        r[0] = widest;
        r[1] = lines * this.charHeight() + this.metrics().descent;
        return 0;
      }
      case 18: this.colorkey = a; return 0;
      case 20: this.aa = !!a; return 0;
      case 21: { // GFA_DrawText(x, y, ?, maxWidth)
        const x = this.fromBits(a), y = this.fromBits(b);
        this.draw(mem, ptr, x, y + this.charHeight());
        this.rect = [x, y, this.width(this.str), this.charHeight() + this.metrics().descent];
        return 0;
      }
      case 22: { // GFA_GetWordwrapPosition(line, maxWidth): start of the given line
        const maxW = this.fromBits(b);
        let s = this.str, pos = 0;
        for (let line = 0; line < a; line++) {
          const brk = this.breakText(s, maxW);
          if (brk <= 0 || brk >= s.length) return -1;
          s = s.slice(brk);
          pos += brk;
        }
        return pos;
      }
      default: return 0;
    }
  }
}
function argbCss(c) {
  const a = ((c >>> 24) & 255) / 255, r = (c >>> 16) & 255, g = (c >>> 8) & 255, b = c & 255;
  return `rgba(${r},${g},${b},${a})`;
}

// ---------------------------------------------------------------------------------------------
// Sound: Natives.OnSoundPlay(id, volume, loop), as SoccerUIControllerView does it. Ids 100..199 are effects
// (SoundPool, res/raw/s<id>); volume 0 with loop stops the music; any other id is music, the res/raw file
// with that resource number (the files in name order: s001 is 0, s002 is 1, ...).
class AudioEngine {
  constructor(sounds) {
    this.sounds = sounds;
    this.raw = Object.keys(sounds).sort();
    this.ctx = null;
    this.bufs = new Map();
    this.music = null;
    this.musicTicket = 0;
    this.vol = 1;
  }
  unlock() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.connect(this.ctx.destination);
      this.musicGain = this.ctx.createGain();
      this.musicGain.connect(this.master);
      this.sfxGain = this.ctx.createGain();
      this.sfxGain.connect(this.master);
      this.applyVolumes();
      const b = this.ctx.createBuffer(1, 1, 22050), s = this.ctx.createBufferSource();
      s.buffer = b;
      s.connect(this.ctx.destination);
      s.start(0);
      for (const n of this.raw) if (this.isEffect(n)) this.decode(n);
    }
    if (this.ctx.state !== "running") this.ctx.resume().catch(() => {});
  }
  applyVolumes() { if (this.ctx) this.master.gain.value = prefs.sound === "on" ? 1 : 0; }
  suspend() { this.ctx?.suspend().catch(() => {}); }
  resume() { this.ctx?.resume().catch(() => {}); }
  isEffect(name) { const n = Number(name.slice(1)); return n >= 100 && n < 200; }
  decode(name) {
    let p = this.bufs.get(name);
    if (!p) {
      const bytes = this.sounds[name];
      p = !bytes || !this.ctx ? Promise.resolve(null) : new Promise(resolve => this.ctx.decodeAudioData(bytes.slice(0), resolve, () => resolve(null)));
      this.bufs.set(name, p);
    }
    return p;
  }
  play(id, vol, loop) {
    if (!this.ctx) return;
    const v = Math.max(0, Math.min(1, vol / 100));
    if (id >= 100 && id < 200) {
      const name = "s" + id;
      this.decode(name).then(buf => {
        if (!buf) return;
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        const g = this.ctx.createGain();
        g.gain.value = v || 0.2;
        src.connect(g);
        g.connect(this.sfxGain);
        src.start();
      });
      return;
    }
    if (vol === 0 && loop) { this.stopMusic(); return; }
    const file = this.raw[id];
    this.musicGain.gain.value = v || 0.2;
    if (!file) return;
    if (this.music?.name === file && this.music.loop && loop) return;
    this.stopMusic();
    const ticket = ++this.musicTicket;
    for (const [n] of this.bufs) if (!this.isEffect(n) && n !== file) this.bufs.delete(n);
    this.decode(file).then(buf => {
      if (!buf || ticket !== this.musicTicket) return;
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.loop = !!loop;
      src.connect(this.musicGain);
      src.start();
      this.music = { name: file, src, loop: !!loop };
    });
  }
  stopMusic() {
    this.musicTicket++;
    if (this.music) { try { this.music.src.stop(); } catch {} this.music = null; }
  }
}

// ---------------------------------------------------------------------------------------------
// The emulator core
class Core {
  async init(game, files, onEvent) {
    this.game = game;
    this.onEvent = onEvent;
    this.utf = new TextDecoder();
    this.logs = [];
    this.text = new TextEngine();
    const env = {
      host_log: (p, n) => {
        const s = this.utf.decode(new Uint8Array(this.mem.buffer, p, n).slice());
        this.logs.push(s);
        if (this.logs.length > 200) this.logs.shift();
        if (window.SS_DEBUG) console.debug("[game]", s);
      },
      host_now: () => Date.now(),
      host_file_saved: (p, pl, d, n) => saves.write(this.utf.decode(new Uint8Array(this.mem.buffer, p, pl)), new Uint8Array(this.mem.buffer, d, n).slice()),
      host_file_deleted: (p, pl) => saves.remove(this.utf.decode(new Uint8Array(this.mem.buffer, p, pl))),
      host_event: (kind, a, b, c) => this.onEvent(kind, a, b, c) | 0,
      host_asset: (p, n, dst, cap) => {
        const hit = this.game.index[this.utf.decode(new Uint8Array(this.mem.buffer, p, n))];
        if (!hit) return -1;
        if (dst) new Uint8Array(this.mem.buffer, dst, Math.min(cap, hit[1])).set(this.game.assets.subarray(hit[0], hit[0] + Math.min(cap, hit[1])));
        return hit[1];
      },
      host_sound: (op, id, vol, loop) => {
        if (op === 1) audio.play(id, vol, loop);
        else audio.stopMusic();
      },
      host_text: (op, a, b, ptr, len) => this.text.op(this.mem, op, a, b, ptr, len) | 0,
    };
    const resp = fetch(`sscore.wasm?v=${VERSION}`);
    const { instance } = await (WebAssembly.instantiateStreaming
      ? WebAssembly.instantiateStreaming(resp, { env })
      : WebAssembly.instantiate(await (await resp).arrayBuffer(), { env }));
    this.ex = instance.exports;
    this.mem = this.ex.memory;
    const ex = this.ex;
    const so = game.so;
    const p = ex.host_alloc(so.length);
    new Uint8Array(this.mem.buffer, p, so.length).set(so);
    ex.set_logging(window.SS_DEBUG ? 1 : 0);
    if (ex.load_library(p, so.length) !== 0) throw new Error("게임 엔진을 불러오지 못했어요");
    ex.host_free(p);
    for (const [path, data] of files) {
      const dp = ex.host_alloc(Math.max(1, data.length));
      new Uint8Array(this.mem.buffer, dp, data.length).set(data);
      ex.fs_put(this.cstr(path), dp, data.length);
    }
  }
  cstr(s) {
    const b = new TextEncoder().encode(s + "\0");
    const p = this.ex.host_alloc(b.length);
    new Uint8Array(this.mem.buffer, p, b.length).set(b);
    return p;
  }
  start() { return this.ex.app_start(LCD_W, LCD_H); }
  frame() { return this.ex.app_frame(); }
  // handleCletEvent(type, x, y, pointer): 23 down, 24 up, 25 move
  touch(type, x, y, id) { this.ex.app_event(type, x, y, id); }
  pause(on) { this.ex.app_pause(on ? 1 : 0); }
  frames() { return this.ex.frames(); }
  screen() {
    const w = this.ex.screen_w(), h = this.ex.screen_h();
    const p = this.ex.screen();
    if (!p) return null;
    if (this.view?.p !== p || this.view.w !== w || this.view.h !== h || this.view.px.buffer !== this.mem.buffer)
      this.view = { p, w, h, px: new Uint16Array(this.mem.buffer, p, w * h) };
    return this.view;
  }
}

// ---------------------------------------------------------------------------------------------
// Saves: every file the game writes is mirrored to IndexedDB. Before one of the game's save files
// (the core's save_store directory) is replaced or removed, the version it had is kept in "backup".
const saves = {
  dir: "/gameSave/", // the core's save_store()
  pending: new Map(),
  timer: 0,
  write(path, data) {
    this.pending.set(path, data);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 250);
  },
  remove(path) {
    this.pending.set(path, null);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 250);
  },
  async flush() {
    const items = [...this.pending];
    this.pending.clear();
    for (const [path, data] of items) {
      try {
        if (path.startsWith(this.dir)) {
          const old = await idbGet("files", path);
          if (old) await idbPut("backup", path, old);
        }
        data ? await idbPut("files", path, data) : await idbDel("files", path);
      } catch (e) { console.warn("save failed", e); }
    }
  },
};

// ---------------------------------------------------------------------------------------------
// Input. Every finger is its own pointer (0, 1, 2 ...). Android's queue gave the game one event per frame;
// here each pointer gets at most one press or release per frame and moves are merged.
const pointers = new Map();
const queue = [];
let core, audio, renderer;
let running = false;
function freePointerId() {
  const used = new Set([...pointers.values()].map(p => p.id));
  let i = 0;
  while (used.has(i)) i++;
  return i;
}
function touchStart(key, cx, cy) {
  if (pointers.has(key)) return;
  const [x, y] = toLcd(cx, cy);
  const p = { id: freePointerId(), x, y };
  pointers.set(key, p);
  queue.push({ type: 23, id: p.id, x, y });
}
function touchMove(key, cx, cy) {
  const p = pointers.get(key);
  if (!p) return;
  const [x, y] = toLcd(cx, cy);
  if (x === p.x && y === p.y) return;
  p.x = x;
  p.y = y;
  const last = queue.findLast(e => e.id === p.id);
  if (last && last.type === 25) { last.x = x; last.y = y; }
  else queue.push({ type: 25, id: p.id, x, y });
}
function touchEnd(key, cx, cy) {
  const p = pointers.get(key);
  if (!p) return;
  pointers.delete(key);
  const [x, y] = cx === undefined ? [p.x, p.y] : toLcd(cx, cy);
  queue.push({ type: 24, id: p.id, x, y });
}
function releaseAll() { for (const key of [...pointers.keys()]) touchEnd(key); }
function deliverInput() {
  const pressed = new Set();
  for (let i = 0; i < queue.length; ) {
    const e = queue[i];
    if (e.type !== 25) {
      if (pressed.has(e.id)) { i++; continue; }
      pressed.add(e.id);
    } else if (pressed.has(e.id)) { i++; continue; }
    queue.splice(i, 1);
    core.touch(e.type, e.x, e.y, e.id);
  }
}
function bindInput() {
  const opts = { passive: false };
  const isUi = t => t.closest?.(".side, .overlay.show");
  document.addEventListener("touchstart", e => {
    if (isUi(e.target)) return;
    e.preventDefault();
    audio?.unlock();
    if (!running) return;
    for (const t of e.changedTouches) touchStart(t.identifier, t.clientX, t.clientY);
  }, opts);
  document.addEventListener("touchmove", e => {
    if (e.target.closest?.("#settings .panel")) return;
    e.preventDefault();
    if (!running) return;
    for (const t of e.changedTouches) touchMove(t.identifier, t.clientX, t.clientY);
  }, opts);
  const end = e => {
    if (!running) return;
    for (const t of e.changedTouches) touchEnd(t.identifier, t.clientX, t.clientY);
  };
  document.addEventListener("touchend", end, opts);
  document.addEventListener("touchcancel", end, opts);
  let mouseDown = false;
  document.addEventListener("mousedown", e => { if (isUi(e.target) || !running) return; mouseDown = true; audio?.unlock(); touchStart("m", e.clientX, e.clientY); });
  document.addEventListener("mousemove", e => { if (mouseDown) touchMove("m", e.clientX, e.clientY); });
  document.addEventListener("mouseup", e => { if (mouseDown) { mouseDown = false; touchEnd("m", e.clientX, e.clientY); } });
  document.addEventListener("gesturestart", e => e.preventDefault());
  document.addEventListener("dblclick", e => e.preventDefault());
}

// events from the core: 1 vibrate, 2 UI status, 3 Natives.OnEvent, 4 in-app purchase, 5 frame rate
// (Natives.SetSpeed), 6 the title picture (1 shown, 0 hidden)
let frameInterval = 1000 / 15;
function onCoreEvent(kind, a) {
  if (kind === 4) toast("결제는 이 플레이어에서 쓸 수 없어요");
  if (kind === 5 && a > 0) frameInterval = 1000 / Math.min(60, a);
  if (kind === 6) $("title").classList.toggle("show", !!a && !!$("title").src);
  if (kind === 1 && navigator.vibrate) try { navigator.vibrate(Math.min(a, 400)); } catch {}
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Game loop: the GL thread renders (and the game runs one step) at the rate the game asked for.
const perf = { t0: 0, rafs: 0, frames: 0, game: 0 };
let acc = 0, lastT = 0, shownFrame = -1;
function frameLoop(t) {
  requestAnimationFrame(frameLoop);
  if (!running) { lastT = t; return; }
  const start = performance.now();
  const dt = lastT ? Math.min(t - lastT, 250) : 0;
  lastT = t;
  perf.rafs++;
  acc += dt;
  let ran = 0;
  while (acc >= frameInterval && ran < 2) {
    deliverInput();
    if (core.frame() !== 0) return crashed();
    acc -= frameInterval;
    ran++;
  }
  if (ran) { perf.frames += ran; perf.game += performance.now() - start; }
  if (acc > frameInterval) acc = 0;
  const n = core.frames();
  if (n !== shownFrame) {
    shownFrame = n;
    const frame = core.screen();
    if (frame) renderer.upload(frame.px, frame.w, frame.h);
  }
  if (renderer.dirty) renderer.draw();
  showPerf();
}
function showPerf() {
  const now = performance.now();
  if (now - perf.t0 < 1000) return;
  const el = $("perf"), secs = (now - perf.t0) / 1000;
  if (prefs.perf === "on" && perf.t0) {
    const g = perf.frames ? perf.game / perf.frames : 0;
    el.textContent = `${Math.round(perf.rafs / secs)}fps · 게임 ${Math.round(perf.frames / secs)}회 ${g.toFixed(1)}ms · v${VERSION}`;
    el.style.display = "block";
  } else el.style.display = "none";
  Object.assign(perf, { t0: now, rafs: 0, frames: 0, game: 0 });
}
function crashed() {
  running = false;
  const logs = core?.logs.slice(-12).join("\n") || "";
  showOverlay("tap");
  $("tap-text").innerHTML = "게임이 멈췄어요.<br>화면을 터치하면 다시 시작해요.";
  $("tap-err").textContent = logs;
  $("tap").onclick = () => location.reload();
}
function showOverlay(id) {
  for (const o of document.querySelectorAll(".overlay")) o.classList.toggle("show", o.id === id);
}
document.addEventListener("visibilitychange", () => {
  if (!core?.ex || !started) return;
  if (document.hidden) {
    if (running) { releaseAll(); deliverInput(); running = false; core.pause(true); audio.suspend(); }
    saves.flush();
  } else if (!running && !$("settings").classList.contains("show") && !$("tap").classList.contains("show")) {
    core.pause(false);
    audio.resume();
    running = true;
  }
});
window.addEventListener("pagehide", () => saves.flush());

// ---------------------------------------------------------------------------------------------
// Settings
function syncSettings() {
  for (const seg of document.querySelectorAll(".seg[data-pref]"))
    for (const b of seg.querySelectorAll("button")) b.classList.toggle("on", prefs[seg.dataset.pref] === b.dataset.v);
}
function bindSettings() {
  for (const seg of document.querySelectorAll(".seg[data-pref]")) {
    seg.addEventListener("click", e => {
      const b = e.target.closest("button");
      if (!b) return;
      const key = seg.dataset.pref;
      if (prefs[key] === b.dataset.v) return;
      prefs[key] = b.dataset.v;
      savePrefs();
      syncSettings();
      if (key === "sound") audio?.applyVolumes();
      if (key === "screen" || key === "fit") applyLayout();
      if (renderer) renderer.dirty = true;
    });
  }
  let settingsPaused = false;
  $("btn-settings").addEventListener("click", () => {
    if (running) { releaseAll(); deliverInput(); running = false; settingsPaused = true; }
    syncSettings();
    $("settings").classList.add("show");
  });
  $("btn-close").addEventListener("click", () => {
    $("settings").classList.remove("show");
    if (settingsPaused) { settingsPaused = false; running = true; }
  });
  $("btn-settings").addEventListener("touchstart", e => { e.stopPropagation(); audio?.unlock(); }, { passive: true });
  $("btn-restart").addEventListener("click", async () => { await saves.flush(); location.reload(); });
  $("btn-replace").addEventListener("click", async () => {
    if (!confirm("게임 파일을 지우고 다시 넣을까요? 세이브는 그대로 남아요.")) return;
    await saves.flush();
    await idbClear("game");
    location.reload();
  });
  $("btn-export").addEventListener("click", exportSaves);
  $("btn-undo-save").addEventListener("click", async () => {
    await saves.flush();
    const old = await idbEntries("backup");
    if (!old.length) return toast("되돌릴 이전 세이브가 없어요");
    if (!confirm("세이브를 마지막으로 바뀌기 바로 전으로 되돌리고 게임을 다시 시작할까요?")) return;
    running = false;
    saves.pending.clear();
    for (const [path, data] of old) await idbPut("files", path, data);
    location.reload();
  });
  $("btn-import-save").addEventListener("click", () => $("save-file").click());
  $("save-file").addEventListener("change", async e => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (data.game !== "soccer2011" || typeof data.files !== "object") throw new Error();
      if (!confirm("가져온 세이브로 바꾸고 게임을 다시 시작할까요?")) return;
      await idbClear("files");
      for (const [path, b64] of Object.entries(data.files)) await idbPut("files", path, Uint8Array.from(atob(b64), ch => ch.charCodeAt(0)));
      location.reload();
    } catch { toast("세이브 파일을 읽지 못했어요"); }
  });
}
async function exportSaves() {
  await saves.flush();
  const entries = await idbEntries("files");
  if (!entries.length) return toast("아직 세이브가 없어요");
  const files = {};
  for (const [path, data] of entries) { let s = ""; for (const b of data) s += String.fromCharCode(b); files[path] = btoa(s); }
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const name = `soccer2011-save-${stamp}.json`;
  const file = new File([JSON.stringify({ game: "soccer2011", saved: Date.now(), files })], name, { type: "application/json" });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: "슈퍼사커 2011 세이브" }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------------------------------------------------------------------------------------------
// Boot
let started = false;
async function loadGame() {
  const [so, assets, index, sounds, title, files] = await Promise.all(
    ["so", "assets", "index", "sounds", "title"].map(k => idbGet("game", k)).concat(idbEntries("files")),
  );
  if (!so || !assets || !index) return null;
  return { so: new Uint8Array(so), assets: new Uint8Array(assets), index, sounds: sounds || {}, title, files };
}
async function prepareAndWait(game) {
  showOverlay("tap");
  $("tap-text").textContent = "불러오는 중…";
  applyLayout();
  if (game.title) $("title").src = URL.createObjectURL(new Blob([game.title], { type: "image/png" }));
  audio = new AudioEngine(game.sounds);
  core = new Core();
  try {
    await core.init(game, game.files, onCoreEvent);
    const dir = new Uint8Array(core.mem.buffer, core.ex.save_store(), 64);
    saves.dir = new TextDecoder().decode(dir.subarray(0, dir.indexOf(0)));
  } catch (e) {
    $("tap-text").textContent = "게임을 불러오지 못했어요";
    $("tap-err").textContent = String(e?.message || e);
    return;
  }
  $("tap-text").textContent = "화면을 터치하면 시작해요";
  window.__ss = { core, audio: () => audio, running: () => running, hold: v => { running = !v; }, ready: true };
  $("tap").onclick = () => {
    if (started) return;
    started = true;
    audio.unlock();
    startGame();
  };
}
async function startGame() {
  try {
    if (core.start() !== 0) return crashed();
  } catch (e) {
    $("tap-err").textContent = String(e?.message || e);
    return;
  }
  showOverlay(null);
  running = true;
  requestAnimationFrame(frameLoop);
}
async function checkForUpdate() {
  try {
    const r = await fetch(`version.txt?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) return false;
    const v = (await r.text()).trim();
    if (!/^\d+$/.test(v) || Number(v) <= Number(VERSION) || sessionStorage.getItem("ss2011.update") === v) return false;
    sessionStorage.setItem("ss2011.update", v);
    location.replace(`./?v=${v}`);
    return true;
  } catch { return false; }
}
async function boot() {
  $("version").textContent = `버전 ${VERSION}`;
  if (await checkForUpdate()) return;
  bindInput();
  bindSettings();
  syncSettings();
  renderer = new Renderer($("screen"));
  $("screen").addEventListener("webglcontextlost", e => e.preventDefault());
  $("screen").addEventListener("webglcontextrestored", () => {
    renderer = new Renderer($("screen"));
    applyLayout();
    shownFrame = -1;
  });
  applyLayout();
  window.addEventListener("resize", () => setTimeout(applyLayout, 50));
  window.addEventListener("orientationchange", () => setTimeout(applyLayout, 200));
  screen.orientation?.addEventListener?.("change", () => setTimeout(applyLayout, 100));
  try { navigator.storage?.persist?.(); } catch {}
  let game = null;
  try { game = await loadGame(); } catch (e) { console.warn(e); }
  if (game) return prepareAndWait(game);
  showOverlay("home");
  $("btn-import").onclick = () => $("file").click();
  $("file").onchange = async e => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    $("home-err").textContent = "";
    $("btn-import").disabled = true;
    $("home-text").textContent = "게임 파일을 읽는 중이에요… (1분쯤 걸려요)";
    const bar = $("progress").firstElementChild;
    try {
      await importGame(f, p => (bar.style.width = Math.round(p * 100) + "%"));
      const g = await loadGame();
      await prepareAndWait(g);
    } catch (err) {
      $("home-err").textContent = String(err?.message || err);
      $("home-text").textContent = "다른 파일로 다시 시도해 주세요.";
      $("btn-import").disabled = false;
      bar.style.width = "0";
    }
  };
}

boot();
