const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");

const HL3 = "PD119037", INOTIA = "PD005362", ZERO = "PD005576", HL4 = "PD140249"; // app_info / __adf__ from the actual archives
function modules(globals = {}) {
  const cache = new Map();
  function load(name) {
    if (cache.has(name)) return cache.get(name);
    const file = path.join(__dirname, "../src/ts", name + ".ts");
    const exports = {};
    cache.set(name, exports);
    const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    vm.runInNewContext(compiled, { exports, ...globals, require: dep => dep === "lucide" ? { createIcons() {}, X: {} } : load(dep.replace(/^\.\//, "")) });
    return exports;
  }
  return load;
}

test("game identity ignores misleading titles and filenames; controls follow the archive PID", () => {
  const load = modules();
  const hl3 = load("hl3"), pad = load("pad_profile");
  const renamedHl3 = { id: HL3, title: "이노티아", filename: "inotia.zip" };
  const renamedInotia = { id: INOTIA, title: "영웅서기3", filename: "heroes-lore-3.zip" };
  assert.equal(hl3.isHeroesLore3(renamedInotia.id), false);
  assert.equal(hl3.isHeroesLore3(renamedHl3.id), true);
  assert.equal(pad.isInotia(renamedHl3), false);
  assert.equal(pad.remapKey(pad.padProfileFor(renamedHl3), "OK"), "OK");
  assert.equal(pad.remapKey(pad.padProfileFor(renamedInotia), "OK"), "5");
  assert.equal(hl3.isHeroesLore3Binary({ read: () => 0 }), false);
  assert.equal(hl3.isHeroesLore3Binary({ read: () => { throw Error("unmapped"); } }), false);
  assert.equal(hl3.isHeroesLore3Binary({ read: addr => addr === 0x38620 ? 0x307eb500 : 0xb0a8b5f0 }), true);
});

test("HL3 cannot open or restore cheats, and only its saved cheat/macro preferences are removed", () => {
  const saved = JSON.stringify([{ name: "old freeze", address: 0x1503c18, width: 2, value: 9999, freeze: true }]);
  const data = new Map([[`wie_cheats_${HL3}`, saved], [`wie_auto_${HL3}`, "old macros"],
    [`wie_cheats_${INOTIA}`, saved], [`wie_auto_${INOTIA}`, "keep"], [`wie_cheats_${HL4}`, saved],
    [`wie_game_${HL3}_screen_quality`, "hq"]]);
  let shown = 0, cleared = 0; const frozen = [];
  const dialog = { addEventListener() {}, showModal() { shown++; }, close() {} };
  const load = modules({
    document: { getElementById: () => dialog },
    window: { localStorage: { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) },
      setInterval() {}, clearInterval() {} },
  });
  const panel = load("cheats").getCheatPanel();
  const context = { appId: HL3, appTitle: "이노티아로 이름을 바꿔도 HL3", getCheats: () => ({ clearFreezes() { cleared++; }, freeze: (...args) => frozen.push(args) }) };
  panel.restore(context); panel.open(context);
  assert.equal(shown, 0); assert.equal(frozen.length, 0); assert.equal(cleared, 2);
  assert.equal(data.has(`wie_cheats_${HL3}`), false); assert.equal(data.has(`wie_auto_${HL3}`), false);
  for (const id of [INOTIA, HL4]) assert.equal(data.get(`wie_cheats_${id}`), saved);
  assert.equal(data.get(`wie_auto_${INOTIA}`), "keep");
  assert.equal(data.get(`wie_game_${HL3}_screen_quality`), "hq");
  panel.restore({ ...context, appId: HL4 });
  assert.equal(frozen.length, 1, "other games still restore their own settings");
  assert.equal(cleared, 2, "other games' freezes are not cleared");
});

test("blocked storage still cannot reactivate retired HL3 cheats", () => {
  let cleared = 0;
  const policy = modules({ window: { localStorage: { removeItem() { throw Error("blocked"); } } } })("cheat_policy");
  policy.clearRetiredCheats(HL3, { clearFreezes() { cleared++; } });
  assert.equal(cleared, 1);
  assert.equal(policy.allowsCheats(HL3), false);
  for (const id of [INOTIA, ZERO, HL4]) assert.equal(policy.allowsCheats(id), true);
});

test("영웅서기 제로 and 영웅서기4 get their own pads by PID while the other games keep theirs", () => {
  const load = modules();
  const pad = load("pad_profile"), zero = load("zero"), hl3 = load("hl3");
  const renamedZero = { id: ZERO, title: "영웅서기3", filename: "heroes-lore-3.zip" };
  const hl3Pad = pad.padProfileFor({ id: HL3 }), inotiaPad = pad.padProfileFor({ id: INOTIA }), zeroPad = pad.padProfileFor(renamedZero);
  assert.equal(pad.isZero(renamedZero), true);
  for (const other of [HL3, INOTIA]) {
    assert.equal(pad.isZero({ id: other }), false);
    assert.equal(zero.isZero(other), false);
  }
  // 영웅서기3 keeps its keys (its name selects its own, larger pad sizes) and walks diagonally on the field only;
  // 이노티아 keeps exactly the pad it had.
  assert.equal(hl3Pad.name, "hl3");
  assert.equal(pad.padProfileFor({ id: "PD000000" }).name, undefined);
  assert.equal(hl3Pad.diagonals, true);
  assert.equal(hl3Pad.windowed(undefined), true, "a d-pad off the field");
  assert.deepEqual({ ...hl3Pad.directions }, { UP: "UP", DOWN: "DOWN", LEFT: "LEFT", RIGHT: "RIGHT" });
  assert.equal(Object.keys(hl3Pad.buttons).length, 0);
  assert.equal(inotiaPad.name, "inotia");
  assert.equal(inotiaPad.diagonals, undefined);
  assert.deepEqual({ ...inotiaPad.directions }, { UP: "2", DOWN: "8", LEFT: "4", RIGHT: "6" });
  assert.equal(pad.remapKey(inotiaPad, "OK"), "5");
  assert.equal(inotiaPad.buttons.CALL.key, "UP");
  assert.equal(inotiaPad.stick, "fixed");
  assert.equal(hl3Pad.stick, undefined);
  // 제로: arrows (its menus take 2/4/6/8 as entry shortcuts), diagonals, OK attacks, the save key never reaches the game.
  assert.equal(zeroPad.name, "zero");
  assert.equal(zeroPad.diagonals, true);
  assert.deepEqual({ ...zeroPad.directions }, { UP: "UP", DOWN: "DOWN", LEFT: "LEFT", RIGHT: "RIGHT" });
  assert.equal(pad.remapKey(zeroPad, "OK"), "OK");
  assert.deepEqual(["1", "3", "7", "9", "0", "#"].map(key => zeroPad.buttons[key].key), ["1", "3", "7", "9", "0", "#"]);
  assert.equal(zeroPad.buttons.CALL.key, zero.ZERO_SAVE_KEY);
  assert.equal(zeroPad.windowed(undefined), false);
  // 영웅서기4: its own pad by PID only — four-way arrows, OK attacks, every slot presses its own key; the others never get it.
  const renamedHl4 = { id: HL4, title: "영웅서기3", filename: "heroes-lore-3.zip" };
  const hl4Pad = pad.padProfileFor(renamedHl4);
  assert.equal(pad.isHeroesLore4(renamedHl4), true);
  assert.equal(hl4Pad.name, "hl4");
  assert.equal(hl4Pad.layout, undefined);
  assert.equal(hl4Pad.stick, undefined);
  assert.equal(zeroPad.stick, undefined);
  assert.equal(hl4Pad.diagonals, undefined);
  assert.deepEqual({ ...hl4Pad.directions }, { UP: "UP", DOWN: "DOWN", LEFT: "LEFT", RIGHT: "RIGHT" });
  assert.equal(pad.remapKey(hl4Pad, "OK"), "OK");
  assert.deepEqual(Object.entries(hl4Pad.buttons).map(([from, { key }]) => [from, key]), [["7", "7"], ["#", "#"]]);
  for (const other of [HL3, INOTIA, ZERO]) {
    assert.equal(pad.isHeroesLore4({ id: other }), false);
    assert.notEqual(pad.padProfileFor({ id: other }).name, "hl4");
  }
  // The 회피 page action is not one of any game's keys.
  for (const profile of [hl3Pad, inotiaPad, zeroPad, hl4Pad]) {
    assert.ok(!Object.values(profile.buttons).some(({ key }) => key === pad.HL4_DODGE_KEY));
  }
  assert.equal(hl3.isHeroesLore3(HL4), false);
  assert.equal(zero.isZero(HL4), false);
});

test("legacy presentation choices migrate only to their owner; switching games preserves separate values", () => {
  const data = new Map([["wie_screen_quality", "pixel"], ["wie_screen_fit", "fill"], ["wie_bgm_engine", "gm"]]);
  const storage = { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  const { loadGamePreference: get, storeGamePreference: put } = modules({ window: { localStorage: storage } })("game_preferences");
  for (const [key, initial, changed] of [["screen_quality", "hq", "pixel"], ["screen_fit", "contain", "fill"], ["bgm_engine", "fm", "gm"], ["hit_effects", "on", "off"]]) {
    const migrated = get(HL3, key, initial, `wie_${key}`);
    assert.equal(get(INOTIA, key, initial), initial);
    put(HL3, key, changed);
    assert.equal(get(INOTIA, key, initial), initial);
    put(INOTIA, key, initial);
    assert.equal(get(HL3, key, initial, `wie_${key}`), changed);
    assert.equal(get(INOTIA, key, initial), initial);
    if (key !== "hit_effects") assert.equal(migrated, changed);
  }
  const before = [...data];
  put(undefined, "screen_quality", "pixel");
  assert.deepEqual([...data], before, "library settings cannot overwrite a running game's choices");
});
