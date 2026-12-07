const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { createHash, webcrypto } = require("node:crypto");
const { zipSync, unzipSync } = require("fflate");
const ts = require("typescript");
const digest = data => createHash("sha256").update(data).digest("hex");

function load(name = "prepareGameArchive") {
  const source = fs.readFileSync(path.join(__dirname, "../src/ts/game_update.ts"), "utf8").replaceAll("import.meta.url", '"https://test.invalid/game_update.js"');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, Uint8Array, atob, URL, crypto: webcrypto,
    fetch: () => { throw Error("unexpected fetch"); },
    require: dep => dep === "fflate" ? require(dep) : { isHeroesLore3: id => id === "PD119037" },
  });
  return exports[name];
}

function fixture() {
  const original = Buffer.from("native binary before");
  const target = Buffer.from("native binary after with new section");
  const resource = Buffer.from("original item stats");
  const metadata = Buffer.from([0xb4,0xeb,0xc1,0xf6,0x0a,...Buffer.from("FSize:1\nPID:PD119037\n")]);
  const archive = zipSync({ app_info: metadata, "icon.png": Buffer.from("picture"), "0002865E.jar": zipSync({
    "binary.mod": original, "res/dat/items": Buffer.from("cheated stats"), "res/art/hero": Buffer.from("keep graphics"),
  }) });
  return { archive, metadata, target, update: {
    targetSha256: digest(target), targetLength: target.length,
    sources: { [digest(original)]: { length: original.length, edits: [[0,target.toString("base64")]] } },
    resources: { "res/dat/items": { sha256: digest(resource), data: resource.toString("base64") } },
  } };
}

test("updates code and balance atomically while retaining graphics, metadata bytes and repeated-launch identity", async () => {
  const prepare = load(), { archive, update, target, metadata } = fixture();
  const before = Buffer.from(archive), next = await prepare("PD119037", archive, update);
  assert.deepEqual(Buffer.from(archive), before, "input never mutated");
  const outer = unzipSync(next), jar = unzipSync(outer["0002865E.jar"]);
  assert.deepEqual(Buffer.from(jar["binary.mod"]), target);
  assert.equal(Buffer.from(jar["res/dat/items"]).toString(), "original item stats");
  assert.equal(Buffer.from(jar["res/art/hero"]).toString(), "keep graphics");
  assert.deepEqual(Buffer.from(outer.app_info.slice(0,5)),metadata.slice(0,5), "CP949 preserved");
  assert.match(Buffer.from(outer.app_info).toString("latin1"), new RegExp(`FSize:${outer["0002865E.jar"].length}\\n`));
  assert.equal(await prepare("PD119037", next, update), next, "already updated archive is reused");
});

test("other games bypass archive parsing/network, and unsupported or corrupt updates leave the source unchanged", async () => {
  const prepare = load(), { archive, update } = fixture();
  for (const id of ["PD005362","PD140249","PD005576"]) assert.equal(await prepare(id, archive), archive);
  const before = Buffer.from(archive);
  await assert.rejects(prepare("PD119037", archive, { ...update, sources: {} }), /자동 갱신 대상/);
  const broken = structuredClone(update); Object.values(broken.sources)[0].edits[0][1] = Buffer.from("bad").toString("base64");
  await assert.rejects(prepare("PD119037", archive, broken), /검증/);
  assert.deepEqual(Buffer.from(archive),before);
});

test("the four actual released archives all produce the verified native patch", { skip: !process.env.HL3_FIXTURE_DIR }, async () => {
  const dir = process.env.HL3_FIXTURE_DIR, prepare = load();
  const update = JSON.parse(fs.readFileSync(path.join(__dirname,"../assets/hl3-normal-v8.json")));
  for (const name of ["original", "v5", "v6", "v7"]) {
    const input = new Uint8Array(fs.readFileSync(path.join(dir,`${name}.zip`)));
    const output = await prepare("PD119037",input,update), jar = unzipSync(unzipSync(output)["0002865E.jar"]);
    assert.equal(digest(jar["binary.mod"]),update.targetSha256,name);
    for (const [file,resource] of Object.entries(update.resources)) assert.equal(digest(jar[file]),resource.sha256,`${name}:${file}`);
    assert.equal(await prepare("PD119037",output,update),output);
  }
});

test("the computer edition changes 영웅서기 3's rules and screen width only in the session's copy", () => {
  const edition = load("sessionGameArchive");
  const binary = Buffer.alloc(0x60000);
  binary.writeUInt32LE(0xe3a020f0, 0x34 + 0x18); // mov r2, #240
  const thumb = (address, value) => binary.writeUInt16LE(value, 0x34 + address - 0x1000);
  thumb(0x4d6d6, 0x2004); // stat points 4
  thumb(0x4be5c, 0x041b); thumb(0x4be76, 0x0423); thumb(0x4beac, 9999); thumb(0x4be8e, 0x0403); // the damage total's 16-bit casts and cap
  thumb(0x2379a, 0x2b09); // the smith refuses from +10
  thumb(0x4f3e4, 0xf7f9); thumb(0x4f3e6, 0xfe0c); // bl 0x49000 after the options are added
  // Section headers (40 bytes each): .text, and the update's own code at 0x60000 (16 bytes at 0x5ff80).
  binary.writeUInt32LE(0x5ff00, 0x20); binary.writeUInt16LE(40, 0x2e); binary.writeUInt16LE(2, 0x30);
  binary.writeUInt32LE(0x1000, 0x5ff00 + 0x0c);
  binary.writeUInt32LE(0x60000, 0x5ff28 + 0x0c); binary.writeUInt32LE(0x5ff80, 0x5ff28 + 0x10); binary.writeUInt32LE(16, 0x5ff28 + 0x14);
  binary.write("its own 16 bytes", 0x5ff80, 16);
  thumb(0x253dc, 0xdc27); // refine failure: destroy or reset
  thumb(0x4057a, 0x061b); // popup x kept in a byte
  const name = Buffer.from([2, 0xb0, 0xa1]);
  const record = Buffer.concat([name, Buffer.from([15, 0, 0, 0, 1, 0x81, 0x03, 151, 0, 50, 0, 40, 0, 1, 2, 3, 4, 40, 0, 1, 0xff])]);
  const enemy = Buffer.concat([Buffer.from([record.length, 0]), record]);
  const skillRecord = (kind, cooldown, duration) => {
    const body = Buffer.concat([Buffer.from([2, 0xb0, 0xa1, kind, 0, 0x2c, 1, 0, 0, cooldown, 0, 0]), Buffer.from([duration & 0xff, duration >> 8, 7])]);
    return Buffer.concat([Buffer.from([body.length, 0]), body]);
  };
  const skills = Buffer.concat([skillRecord(2, 10, 80), skillRecord(2, 0x90, 0), skillRecord(1, 120, 20)]);
  // A story boss: name, level 14, HP 4200, attacks 172/209/246, defences 55/55, 7 more bytes.
  const bossRecord = Buffer.concat([name, Buffer.from([14, 0, 0x68, 0x10, 172, 0, 209, 0, 246, 0, 55, 0, 55, 0, 20, 10, 0, 0, 0, 0x33, 0])]);
  const boss = Buffer.concat([Buffer.from([bossRecord.length, 0]), bossRecord]);
  const archive = zipSync({ app_info: Buffer.from("FSize:1\nPID:PD119037\n"), "0002865E.jar": zipSync({ "binary.mod": binary, "res/dat/enemy_dat": enemy, "res/boss/boss_dat": boss, "res/skill/s6_dat": skills }) });
  const before = Buffer.from(archive);
  const files = width => unzipSync(unzipSync(edition("PD119037", archive, width))["0002865E.jar"]);
  const read = (mod, address) => Buffer.from(mod).readUInt16LE(0x34 + address - 0x1000);
  const narrow = files(240), wide = files(568);
  assert.equal(read(narrow["binary.mod"], 0x4d6d6), 0x2006, "6 stat points a level");
  assert.deepEqual([read(narrow["binary.mod"], 0x4be5c), read(narrow["binary.mod"], 0x4be76)], [0x001b, 0x1c23], "damage total in 32 bits");
  assert.deepEqual([read(narrow["binary.mod"], 0x4beac), read(narrow["binary.mod"], 0x4beae)], [0x4240, 0x000f], "damage cap 1000000");
  assert.equal(read(narrow["binary.mod"], 0x4be8e), 0x46c0, "the damage returned in 32 bits");
  assert.equal(read(narrow["binary.mod"], 0x253dc), 0xe027, "a failed refine only fails");
  assert.equal(read(narrow["binary.mod"], 0x2379a), 0x2b62, "refining up to +99");
  // The refine bonus: the code section moves to the end of the file with the hook after its own bytes.
  const mod = Buffer.from(narrow["binary.mod"]), section = 0x5ff28;
  assert.deepEqual([mod.readUInt32LE(section + 0x10), mod.readUInt32LE(section + 0x14)], [0x60000, 0x1a0 + 208 + 28 + 88 + 104 + 32 + 16 + 336]);
  assert.equal(mod.toString("latin1", 0x60000, 0x60010), "its own 16 bytes");
  assert.equal(mod.readUInt16LE(0x60000 + 0x1a0), 0xb5f1, "push {r0, r4-r7, lr}");
  assert.deepEqual([read(mod, 0x4f3e4), read(mod, 0x4f3e6)], [0xf010, 0xfedc], "bl 0x601a0");
  assert.equal(read(narrow["binary.mod"], 0x4057a), 0x061b, "240 wide: popup unchanged");
  assert.equal(Buffer.from(narrow["binary.mod"]).readUInt32LE(0x34 + 0x18), 0xe3a020f0);
  const enemyOut = Buffer.from(narrow["res/dat/enemy_dat"]);
  assert.equal(enemyOut.readUInt16LE(2 + 3 + 4 + 1 + 2), 151, "attack unchanged");
  assert.equal(enemyOut.readUInt16LE(2 + 3 + 17), 120, "experience tripled");
  assert.deepEqual([enemyOut.readUInt16LE(2 + 3 + 4 + 1 + 4), enemyOut.readUInt16LE(2 + 3 + 4 + 1 + 6)], [1000, 800], "defences 20 times");
  const bossOut = Buffer.from(narrow["res/boss/boss_dat"]);
  assert.deepEqual([bossOut.readUInt16LE(2 + 3 + 10), bossOut.readUInt16LE(2 + 3 + 12)], [1100, 1100], "boss defences 20 times");
  assert.equal(bossOut.readUInt16LE(2 + 3 + 4), 172, "boss attack kept (the code scales it)");
  // The refine step, the monsters' attack and HP, and the skill levels follow the refine bonus.
  assert.equal(mod.readUInt16LE(0x60000 + 0x270), 0xb507, "refine step: push {r0-r2, lr}");
  assert.equal(mod.readUInt16LE(0x60000 + 0x28c), 0x2314, "monster attack: movs r3, #20");
  assert.equal(mod.readUInt16LE(0x60000 + 0x2e4), 0x200a, "skill cap check");
  assert.equal(mod.readUInt16LE(0x60000 + 0x34c), 0xb510, "HP cap: push {r4, lr}");
  assert.equal(mod.readUInt16LE(0x60000 + 0x36c), 0x1053, "damage floor: asrs r3, r2, #1");
  const table = Buffer.from(narrow["res/skill/s6_dat"]), cooldown = 2 + 3 + 2 + 4, size = 15 + 2;
  assert.deepEqual([table[cooldown], table.readUInt16LE(cooldown + 3)], [0, 0x7fff], "a buff: no cooldown, lasting");
  assert.deepEqual([table[size + cooldown], table.readUInt16LE(size + cooldown + 3)], [0, 0], "a toggle: no cooldown");
  assert.deepEqual([table[2 * size + cooldown], table.readUInt16LE(2 * size + cooldown + 3)], [120, 20], "an attack unchanged");
  assert.equal(Buffer.from(wide["binary.mod"]).readUInt32LE(0x34 + 0x18), 0xe3a02f8e, "mov r2, #568");
  assert.equal(read(wide["binary.mod"], 0x4057a), 0x041b, "wide: popup position in 16 bits");
  assert.deepEqual(Buffer.from(archive), before, "stored archive untouched");
  for (const [id, width] of [["PD005362", 568], ["PD119037", 570], ["PD119037", 1024]]) assert.equal(edition(id, archive, width), archive);
});

