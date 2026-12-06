const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");

function load(name, modules = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../src/ts", name + ".ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, require: name => modules[name] ?? {} });
  return exports;
}

const hl3 = load("hl3");
const glow = load("hl3_refine_glow", { "./hl3": hl3 });
const { Hl3SkillWatch, skillColours } = load("hl3_skill_fx", { "./hl3": hl3, "./hl3_refine_glow": glow });

const STATE = 0x01503ab0, EQUIP = 0x01503e14, HERO = 0x42000000;

function soulmaster() {
  const bytes = new Map();
  const write = (address, value, width = 1) => {
    for (let i = 0; i < width; i++) bytes.set(address + i, (value >>> (8 * i)) & 255);
  };
  const read = (address, width = 1) => {
    let n = 0;
    for (let i = 0; i < width; i++) n |= (bytes.get(address + i) ?? 0) << (8 * i);
    return n >>> 0;
  };
  write(0x01503b59, 9); write(0x01503b5a, 10);
  write(EQUIP + 0x22, 9, 2); write(EQUIP + 0x31, 40);
  write(EQUIP + 6 * 60 + 0x22, 10, 2); write(EQUIP + 6 * 60 + 0x31, 0xff);
  write(STATE + 0x9ba8, HERO, 4); write(HERO + 0x10, 120, 2); write(HERO + 0x12, 0xfff6, 2);
  return { api: { read: (address, width) => read(address, width) }, write };
}

test("암흑 and 파동 are noticed once as they start, at the hero, with their own stone's refinement", () => {
  const { api, write } = soulmaster();
  const watch = new Hl3SkillWatch();
  assert.equal(watch.sample(api).length, 0);
  write(STATE + 0x180 + 8 + 1, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(watch.sample(api))), [{ kind: "dark", x: 120, y: -10, refine: 40 }]);
  assert.equal(watch.sample(api).length, 0, "still in use: not again");
  write(STATE + 0x180 + 8 + 1, 0);
  write(STATE + 0x1c8 + 8 + 1, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(watch.sample(api))), [{ kind: "wave", x: 120, y: -10, refine: 0 }]);
  // Another class's skills in the same records are not the soulmaster's.
  write(0x01503b59, 4); write(0x01503b5a, 5);
  write(STATE + 0x1c8 + 8 + 1, 0);
  write(STATE + 0x180 + 8 + 1, 1);
  assert.equal(watch.sample(api).length, 0);
});

test("the skills take the stone's refinement colour, and their own without one", () => {
  assert.notEqual(skillColours("dark", 0).rim, skillColours("dark", 40).rim);
  assert.equal(skillColours("dark", 0).core, skillColours("dark", 40).core, "darkness stays dark");
  assert.equal(skillColours("wave", 60).core, "rgb(255,255,255)", "light stays white at its core");
});

test("with the holy stone first, 파동 is in the first weapon's skills and 암흑 in the second's", () => {
  const { api, write } = soulmaster();
  write(0x01503b59, 10); write(0x01503b5a, 9);
  const watch = new Hl3SkillWatch();
  write(STATE + 0x180 + 8 + 1, 1);
  assert.equal(watch.sample(api)[0].kind, "wave");
  write(STATE + 0x1c8 + 8 + 1, 1);
  assert.equal(watch.sample(api)[0].kind, "dark");
});
