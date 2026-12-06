const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");

function load(name, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../src/ts", name + ".ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, ...globals });
  return exports;
}

const { Hl3RefineGlow } = load("hl3_refine_glow", { require: () => load("hl3") });

const STATE = 0x01503ab0, EQUIP = 0x01503e14, LAYER = 0x42000000, DATA = 0x42100000, COPY = 0x42200000;
const WIDTH = 10, HEIGHT = 8;
/** Transparent, black outline, three greys. */
const COLOURS = [0xf81f, 0x0000, 0x4208, 0x8410, 0xc618];
/** A 2 × 2 weapon in the middle of a 10 × 8 picture. */
const OWN = Array.from({ length: WIDTH * HEIGHT }, (_, i) => {
  const x = i % WIDTH, y = Math.floor(i / WIDTH);
  return x >= 4 && x <= 5 && y >= 3 && y <= 4 ? 2 + ((x + y) % 3) : 0;
});

/** 영웅서기3 with the hero's weapon (category 6, in slot 0) refined `refine` times and its one picture loaded. */
function game(refine) {
  const bytes = new Map();
  const write = (address, value, width = 1) => {
    for (let i = 0; i < width; i++) bytes.set(address + i, (value >>> (8 * i)) & 255);
  };
  const read = (address, width = 1) => {
    let n = 0;
    for (let i = 0; i < width; i++) n |= (bytes.get(address + i) ?? 0) << (8 * i);
    return n >>> 0;
  };
  write(0x38620, 0x307eb500, 4); write(0x17080, 0xb0a8b5f0, 4);
  write(0x01503b59, 6); write(EQUIP + 0x22, 6, 2); write(EQUIP + 0x31, refine);
  write(EQUIP + 6 * 60 + 0x22, 5, 2); write(EQUIP + 6 * 60 + 0x31, 99);
  write(STATE + 0x9bdc + 4 * 5, LAYER, 4);
  write(LAYER, WIDTH, 2); write(LAYER + 2, HEIGHT, 2); write(LAYER + 6, COLOURS.length, 2); write(LAYER + 8, DATA, 4); write(LAYER + 12, COPY, 4);
  write(DATA, 11); write(DATA + 1, WIDTH, 2); write(DATA + 3, HEIGHT, 2); write(DATA + 7, COLOURS.length, 2);
  COLOURS.forEach((colour, k) => { write(DATA + 9 + 2 * k, colour, 2); write(COPY + 2 * k, colour, 2); });
  const pixels = DATA + 9 + 2 * COLOURS.length;
  OWN.forEach((value, i) => write(pixels + (i >> 1), read(pixels + (i >> 1)) | (i & 1 ? value : value << 4)));
  const api = {
    read: (address, width) => read(address, width),
    write: (address, width, _float, value) => write(address, value, width),
    dump: (address, size) => Uint8Array.from({ length: size }, (_, i) => read(address + i)),
    writeBytes: (address, data) => data.forEach((byte, i) => write(address + i, byte)),
  };
  const pixel = i => (i & 1 ? read(pixels + (i >> 1)) & 15 : read(pixels + (i >> 1)) >> 4);
  const colour = k => read(COPY + 2 * k, 2);
  return { api, write, pixel, colour };
}

test("a refined weapon is drawn in its refinement's colour with an outline, and as before once it is not", () => {
  const { api, write, pixel, colour } = game(20);
  const glow = new Hl3RefineGlow();
  glow.sample(api, 1000);
  assert.equal(colour(0), 0xf81f, "transparent colour kept");
  assert.equal(colour(1), 0x0000, "black outline kept");
  for (const k of [2, 3, 4]) {
    const c = colour(k);
    assert.notEqual(c, COLOURS[k], `grey ${k} shifted`);
    assert.ok((c & 31) > (c >> 11), `grey ${k} turned blue`);
  }
  for (let i = 0; i < WIDTH * HEIGHT; i++) {
    const x = i % WIDTH, y = Math.floor(i / WIDTH);
    const next = !OWN[i] && [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => OWN[(y + dy) * WIDTH + x + dx] && x + dx >= 0 && x + dx < WIDTH);
    assert.equal(pixel(i), OWN[i] || (next ? 13 : 0), `pixel ${x},${y}`);
  }
  assert.notEqual(colour(13), 0, "outline colour set");

  write(EQUIP + 0x31, 0);
  glow.sample(api, 1100);
  COLOURS.forEach((c, k) => assert.equal(colour(k), c, `colour ${k} back`));
  OWN.forEach((value, i) => assert.equal(pixel(i), value, `pixel ${i} back`));
});

test("the brightest refinement sparkles around the weapon, never on it or its outline", () => {
  const { api, pixel } = game(99);
  new Hl3RefineGlow().sample(api, 5000);
  let sparkles = 0;
  for (let i = 0; i < WIDTH * HEIGHT; i++) {
    if (OWN[i]) assert.equal(pixel(i), OWN[i], `weapon pixel ${i} kept`);
    if (pixel(i) === 12) sparkles++;
  }
  assert.ok(sparkles >= 3, `${sparkles} sparkle pixels`);
});

test("attack and skill effects take the refinement's colour, keeping their shading, and their own colours without it", () => {
  const { api, write } = game(20);
  const EFFECT = 0x42300000, EFFECT_DATA = 0x42400000, EFFECT_COPY = 0x42500000;
  /** Transparent, black, dark, middle and light orange, white. */
  const FIRE = [0xf81f, 0x0000, 0x6940, 0xdb82, 0xfd85, 0xffdf];
  write(STATE + 0x9bdc + 4 * 4, EFFECT, 4);
  write(EFFECT, 4, 2); write(EFFECT + 2, 2, 2); write(EFFECT + 6, FIRE.length, 2);
  write(EFFECT + 8, EFFECT_DATA, 4); write(EFFECT + 12, EFFECT_COPY, 4);
  FIRE.forEach((colour, k) => { write(EFFECT_DATA + 9 + 2 * k, colour, 2); write(EFFECT_COPY + 2 * k, colour, 2); });
  const copy = k => api.read(EFFECT_COPY + 2 * k, 2);
  const glow = new Hl3RefineGlow();
  glow.sample(api, 0);
  assert.deepEqual([copy(0), copy(1)], [0xf81f, 0x0000], "transparent and black kept");
  const lightness = c => ((c >> 11) & 31) * 2 + ((c >> 5) & 63) + (c & 31);
  for (const k of [2, 3, 4]) assert.ok((copy(k) & 31) > ((copy(k) >> 11) & 31) / 2, `shade ${k} turned towards the refinement's colour`);
  assert.ok(lightness(copy(2)) < lightness(copy(3)) && lightness(copy(3)) < lightness(copy(4)), "dark stays dark, light stays light");
  write(EQUIP + 0x31, 0);
  glow.sample(api, 0);
  FIRE.forEach((colour, k) => assert.equal(copy(k), colour, `colour ${k} back`));
});

test("the body's clothes take the body armour's refinement, skin keeps its colour, and all comes back without it", () => {
  const { api, write } = game(0);
  const BODY = 0x42300000, BODY_DATA = 0x42400000, BODY_COPY = 0x42500000;
  /** Transparent, black, dark and light grey cloth, skin. */
  const CLOTH = [0xf81f, 0x0000, 0x4208, 0xbdf7, 0xfd75];
  write(STATE + 0x9bdc + 4 * 1, BODY, 4);
  write(BODY, 4, 2); write(BODY + 2, 2, 2); write(BODY + 6, CLOTH.length, 2);
  write(BODY + 8, BODY_DATA, 4); write(BODY + 12, BODY_COPY, 4);
  CLOTH.forEach((colour, k) => { write(BODY_DATA + 9 + 2 * k, colour, 2); write(BODY_COPY + 2 * k, colour, 2); });
  const copy = k => api.read(BODY_COPY + 2 * k, 2);
  // Body armour (category 1) at +20, violet, and gloves (2) at +60 in slots 3 and 4. The rest is empty.
  for (let slot = 1; slot < 10; slot++) if (slot !== 6) write(EQUIP + slot * 60 + 0x22, 0xff, 2);
  write(EQUIP + 3 * 60 + 0x22, 1, 2); write(EQUIP + 3 * 60 + 0x31, 20);
  write(EQUIP + 4 * 60 + 0x22, 2, 2); write(EQUIP + 4 * 60 + 0x31, 60);
  const glow = new Hl3RefineGlow();
  glow.sample(api, 0);
  assert.deepEqual([copy(0), copy(1)], [0xf81f, 0x0000], "transparent and black kept");
  const light = copy(3);
  assert.ok((light & 31) > ((light >> 5) & 63) / 2, "light cloth turned towards violet");
  const skin = copy(4);
  assert.ok((skin >> 11) >= (skin & 31), "skin stays warm");
  write(EQUIP + 3 * 60 + 0x31, 0); write(EQUIP + 4 * 60 + 0x31, 0);
  glow.sample(api, 0);
  CLOTH.forEach((colour, k) => assert.equal(copy(k), colour, `colour ${k} back`));
});
