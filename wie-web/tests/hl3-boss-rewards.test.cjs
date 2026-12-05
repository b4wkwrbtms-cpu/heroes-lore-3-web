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

const { Hl3BossRewards } = load("hl3_boss_rewards", { require: () => load("hl3") });

const STATE = 0x01503ab0, BLOCK = 0x42000000, TABLES = 0x42100000, MONSTERS = 0x43000000, NAME = 0x44000000;
const BAG = BLOCK + 0x394;

/** 영웅서기3 on the field: a hero of level 30 with a knife and a sword, three monsters, an empty bag of 16. */
function field() {
  const bytes = new Map();
  const write = (address, value, width = 1) => {
    for (let i = 0; i < width; i++) bytes.set(address + i, (value >>> (8 * i)) & 255);
  };
  const read = (address, width = 1) => {
    let n = 0;
    for (let i = 0; i < width; i++) n |= (bytes.get(address + i) ?? 0) << (8 * i);
    return n >>> 0;
  };
  write(0x38620, 0x307eb500, 4); write(0x17080, 0xb0a8b5f0, 4); write(0x52b14, 0xb5f0, 2);
  write(0x01503b00, 4, 4); write(0x01503b6a, 30, 2); write(0x01503b59, 6); write(0x01503b5a, 5);
  write(0x0150d8b0, BLOCK, 4); write(BLOCK, TABLES, 4); write(BLOCK + 0x1668, 1);
  // Items: [grade, required level, stat, price, option value]; price 0 is an event item.
  const tables = {
    0: [[0, 1, 2, 100, 0], [1, 25, 20, 900, 5], [3, 28, 20, 900, 10], [4, 31, 40, 900, 0], [4, 30, 90, 0, 0]],
    1: [[0, 1, 10, 100, 0]], 2: [[0, 1, 7, 100, 0]], 3: [[0, 1, 6, 100, 0]],
    5: [[0, 1, 51, 100, 0], [1, 30, 160, 900, 0]], 6: [[0, 1, 47, 100, 0]], 11: [[0, 1, 3, 100, 0]],
    12: [[0, 1, 2, 100, 5], [5, 1, 15, 900, 60], [5, 1, 15, 900, 60], [3, 1, 8, 900, 30]],
  };
  for (const [category, items] of Object.entries(tables)) {
    const table = TABLES + 0x1000 * (1 + Number(category));
    write(TABLES + Number(category) * 4, table, 4);
    items.forEach(([grade, level, stat, price, option], index) => {
      const at = table + index * 32;
      write(at, NAME + index, 4); write(at + 4, NAME + index, 4); write(at + 8, price, 4);
      write(at + 0x10, grade); write(at + 0x11, level); write(at + 0x16, stat, 2);
      write(at + 0x1a, option ? 5 : 255); write(at + 0x1b, option); write(at + 0x1c, 255);
    });
  }
  write(STATE + 0x9c94, MONSTERS, 4); write(STATE + 0x9c98, 3, 2);
  const monster = (i, routine, enemy) => {
    write(MONSTERS + i * 0x158, 0x45000000 + i, 4); write(MONSTERS + i * 0x158 + 0x7e, 500, 2);
    write(MONSTERS + i * 0x158 + 0x154, routine, 4); write(MONSTERS + i * 0x158 + 0x3e, enemy, 2);
  };
  monster(0, 0x3a6cd, 5); monster(1, 0x2945d, 0); monster(2, 0x3a6cd, 31);
  // The game's add-item function: the first free record, a +0 or +1 roll in turn, 1–5 orb slots.
  let roll = 0;
  const calls = [];
  const guest = {
    idle: () => true,
    call: (address, [category, index, notice, refine]) => {
      assert.equal(address, 0x52b15);
      calls.push([category, index, notice, refine]);
      for (let slot = 0; slot < 16; slot++) {
        const record = BAG + slot * 60;
        if (read(record + 0x1f)) continue;
        write(record + 0x1f, 1); write(record + 0x22, category, 2); write(record + 0x24, index, 2);
        write(record + 0x31, refine ? roll++ % 2 : 0); write(record + 0x32, 2);
        return 1;
      }
      return 0;
    },
  };
  const cheats = {
    read: (address, width, bigEndian) => (assert.equal(bigEndian, false), read(address, width)),
    write: (address, width, bigEndian, value) => (assert.equal(bigEndian, false), write(address, value, width)),
    writeBytes: (address, data) => data.forEach((value, i) => write(address + i, value)),
  };
  const notices = [];
  const rewards = new Hl3BossRewards({ cheats, guest }, message => notices.push(message), run => run());
  const bag = () => Array.from({ length: 16 }, (_, slot) => BAG + slot * 60).filter(record => read(record + 0x1f))
    .map(record => [read(record + 0x22, 2), read(record + 0x24, 2), read(record + 0x31), read(record + 0x32)]);
  return { rewards, read, write, bag, calls, notices, hp: (i, value) => write(MONSTERS + i * 0x158 + 0x7e, value, 2) };
}

test("영웅서기3 computer: a story boss's defeat puts the best gear for the hero's level into the bag", () => {
  const f = field();
  f.rewards.sample();
  f.hp(0, 0);
  f.rewards.sample();
  assert.deepEqual(f.bag(), [], "an ordinary monster gives nothing");

  f.hp(1, 0);
  f.rewards.sample();
  // Head: the strongest the level allows (not the level-31 one, not the event item); then body, hands, feet, both
  // weapons, the shield, and the two best accessories; each +1 with five orb slots.
  assert.deepEqual(f.bag(), [
    [0, 2, 1, 5], [1, 0, 1, 5], [2, 0, 1, 5], [3, 0, 1, 5], [6, 0, 1, 5], [5, 1, 1, 5], [11, 0, 1, 5], [12, 2, 1, 5], [12, 1, 1, 5],
  ]);
  assert.ok(f.calls.every(([, , notice, refine]) => notice === 255 && refine === 1), "silently, with the drop's own +1 roll");
  assert.equal(f.calls.length, 18, "every +0 roll is given back and made again");
  assert.deepEqual(f.notices, ["보스 보상: 장비 9개를 가방에 넣었습니다."]);
  f.rewards.sample();
  assert.equal(f.bag().length, 9, "once a defeat");

  // A story enemy without drops counts too; a full bag gets what fits.
  f.hp(2, 0);
  f.rewards.sample();
  assert.equal(f.bag().length, 16);
  assert.equal(f.notices[1], "보스 보상: 가방이 가득 차서 장비 9개 중 7개만 넣었습니다.");
});
