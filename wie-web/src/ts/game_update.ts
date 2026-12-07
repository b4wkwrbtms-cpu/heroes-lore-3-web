import { unzipSync, zipSync } from "fflate";

import { isHeroesLore3 } from "./hl3";

interface BinaryUpdate {
  targetSha256: string;
  targetLength: number;
  sources: Record<string, { length: number; edits: Array<[number, string]> }>;
  resources: Record<string, { sha256: string; data: string }>;
}

let hl3Update: Promise<BinaryUpdate> | undefined;
const loadUpdate = (): Promise<BinaryUpdate> => {
  hl3Update ??= fetch(new URL("../../assets/hl3-normal-v8.json", import.meta.url)).then(async response => {
    if (!response.ok) throw new Error("영웅서기 3 업데이트를 불러오지 못했어요. 연결을 확인하고 다시 실행해 주세요.");
    return response.json() as Promise<BinaryUpdate>;
  }).catch(error => {
    hl3Update = undefined;
    throw error;
  });
  return hl3Update;
};

const digest = async (bytes: Uint8Array): Promise<string> => {
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes).buffer);
  return Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, "0")).join("");
};

const decode = (base64: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(base64), value => value.charCodeAt(0));

/** Archive-only update. PID-scoped progress, display settings and other games stay separate. */
export async function prepareGameArchive(appId: string, archive: Uint8Array, suppliedUpdate?: BinaryUpdate): Promise<Uint8Array> {
  if (!isHeroesLore3(appId)) return archive;
  const update = suppliedUpdate ?? await loadUpdate();
  const outer = unzipSync(archive);
  const jar = outer["0002865E.jar"];
  if (!jar || !outer.app_info) throw new Error("영웅서기 3 정상화 v8 ZIP을 앱 추가로 다시 넣어 주세요. 저장 기록은 유지됩니다.");
  const files = unzipSync(jar);
  const binary = files["binary.mod"];
  if (!binary) throw new Error("영웅서기 3 실행 파일이 없어요.");
  const currentHash = await digest(binary);
  let changed = false;
  if (currentHash !== update.targetSha256) {
    const source = update.sources[currentHash];
    if (!source || source.length !== binary.length) {
      throw new Error("이 영웅서기 3 파일은 자동 갱신 대상과 달라요. 정상화 v8 ZIP을 앱 추가로 넣어 주세요. 저장 기록은 유지됩니다.");
    }
    const next = new Uint8Array(update.targetLength);
    next.set(binary.subarray(0, next.length));
    for (const [offset, bytes] of source.edits) next.set(decode(bytes), offset);
    if (await digest(next) !== update.targetSha256) throw new Error("영웅서기 3 업데이트 검증에 실패했어요. 기존 파일은 변경하지 않았습니다.");
    files["binary.mod"] = next;
    changed = true;
  }
  for (const [name, resource] of Object.entries(update.resources)) {
    if (files[name] && await digest(files[name]) === resource.sha256) continue;
    const next = decode(resource.data);
    if (await digest(next) !== resource.sha256) throw new Error("영웅서기 3 자료 검증에 실패했어요. 다시 실행해 주세요.");
    files[name] = next;
    changed = true;
  }
  if (!changed) return archive;
  return repack(outer, files, 6);
}

/** The archive with its jar replaced by `files`, and app_info's size field updated to match. */
const repack = (outer: Record<string, Uint8Array>, files: Record<string, Uint8Array>, level: 1 | 6): Uint8Array => {
  outer["0002865E.jar"] = zipSync(files, { level });
  // app_info is CP949, so edit its ASCII size field without decoding Korean.
  let metadata = Array.from(outer.app_info, value => String.fromCharCode(value)).join("");
  metadata = metadata.replace(/^FSize:\d+/m, `FSize:${outer["0002865E.jar"].length}`);
  outer.app_info = Uint8Array.from(metadata, value => value.charCodeAt(0));
  return zipSync(outer, { level: 0 });
};

/** One Thumb instruction of binary.mod (by its address) changed from `from` to `to`. */
type ThumbPatch = readonly [address: number, from: number, to: number];

/**
 * 영웅서기 3's rules (on a computer and a phone alike), as changes to its own code. Each is applied only where the
 * instruction is still the original one.
 */
const SESSION_RULES: readonly ThumbPatch[] = [
  // A hit's damage (0x4bca0): each part's (attack × (100 + skill bonus) ÷ 100 − defence) ÷ hits is added up in 16
  // bits and then read as signed, so a big total (a skill's bonus grows with level² + level; high refines) wrapped
  // below 0 and became 1. The total is kept in 32 bits, and capped at 30000 instead of 9999 (1000000 with DAMAGE_32).
  // A monster's hits on the hero stay at 9999.
  [0x4be5c, 0x041b, 0x001b],
  [0x4be5e, 0x0c1b, 0x46c0],
  [0x4be76, 0x0423, 0x1c23],
  [0x4be78, 0x141b, 0x46c0],
  [0x4beac, 0x270f, 0x7530],
  // Level-up: stat points 4 → 6 a level (the game keeps at most 276 unspent; now 510).
  [0x4d6d6, 0x2004, 0x2006],
  [0x4d628, 0x238a, 0x23ff],
  // Level-up: a skill point every level (not only up to 20 and on even levels after), 1 → 10 (at most 44 kept; now 255).
  [0x4d6f4, 0xdd02, 0xe002],
  [0x4d6fc, 0x2001, 0x200a],
  [0x4d664, 0x2c2c, 0x2cff],
  [0x4d668, 0x232c, 0x23ff],
  // Refining: a failure only fails; the item is never destroyed or reset to +0.
  [0x253dc, 0xdc27, 0xe027],
  // Refining never fails: the smith's roll (success when rand(1, 100) ≤ 80) always succeeds.
  [0x2535e, 0xdc2a, 0x46c0],
  // Refining up to +99 (the smith refused from +10, and its windows read 제련도 n/10), and for free (it cost
  // 300 × (level + 1)² gold, worked out in three places).
  [0x2379a, 0x2b09, 0x2b62],
  [0x21594, 0x2b09, 0x2b62],
  [0x5bf9a, 0x3031, 0x3939],
  [0x5bfed, 0x3031, 0x3939],
  [0x211fc, 0x4353, 0x2300],
  [0x21588, 0x4353, 0x2300],
  [0x25320, 0x4353, 0x2300],
];

/**
 * Refining also raises options: the stat calculation (0x4f014) adds every worn item's options with the game's own
 * 0x4ee34(option, value) and then calls 0x49000(character). That call goes to REFINE_BONUS instead, which adds, for
 * each worn weapon and armour piece (slots 0–8; in the equipment window's comparison, the compared item in its slot),
 * value × refine level ÷ 16 of each option below, and then calls 0x49000 through HP_CAP.
 * Options: 2 HP max %, 3 HP regeneration, 5 physical attack %, 6 special attack %, 7 physical defence %, 8 special
 * defence %, 9 accuracy, 10 evasion, 11 shield, 12 stun, 13 resistance, 14 SP cost −, 15 SP regeneration, 16 HP drain,
 * 17 cooldown −, 18 shield ignore.
 * Weapons: attack 3 %, special attack 3 %, accuracy 2, stun 1, shield ignore 1, HP drain 1 %, cooldown − 1 %, SP cost
 * − 1 % a level (the last three stop at 99 % in all). Armour: defences and HP max 1 %, evasion, resistance and shield
 * half, HP and SP regeneration a quarter a level.
 * Assembled from src/asm/hl3_refine_bonus.s (llvm-mc -triple=thumbv5te-none-eabi), placed at REFINE_BONUS_AT.
 */
const hex = (text: string): Uint8Array => Uint8Array.from(text.match(/../g) ?? [], byte => parseInt(byte, 16));
const REFINE_BONUS_AT = 0x601a0;
const REFINE_BONUS = hex(
  "f1b5041c00251f98002811d01e99a9420ed11d99ff2927d02a1c082a00d10222264b5a433c2359435218254bd21803e03c226a43234bd218"
  + "a618708c31217756002f11dd0c280fda11a6042801db0a2800dd14a63078002806d0717879430911194b98470236f5e70135082dcbdd12a6"
  + "3178002906d0605e632801dd632060520136f5e7f1bc08bc9e46104b1847c0460530063009200c101210101011100e100000c04607100810"
  + "0a080d080b08021003040f040000c0466a6e7000c0120000f4040000d802000035ee04004d030600",
);
/**
 * A refinement raises the level by 1 to 10 at random (at most 99) instead of 1: the refine (0x130d8) calls
 * REFINE_STEP in place of reading the level and adding 1. Assembled from src/asm/hl3_refine_step.s, placed right
 * after REFINE_BONUS.
 */
const REFINE_STEP = hex("07b501200a21044b98476b7a1b18632b00dd632307bd0000a1bf0100");
/**
 * Monsters (story bosses too) 20 times as strong: the damage a monster deals (0x38518) starts from 20 times its attack
 * (at most 20000), and the damage it takes (0x3863c) takes a twentieth of that from its HP, rounded at random in
 * proportion, as if it had 20 times the HP (the damage reaches it in 32 bits, DAMAGE_32). The defences are raised in the
 * tables (sessionEnemies, strongBosses). Assembled from src/asm/hl3_monsters_x20.s, placed right after REFINE_STEP:
 * the attack at 0x6028c, the HP at 0x6029e.
 */
const MONSTERS_X20 = hex(
  "14235a430f4b9a4200dd1a1c00920906704731b5cd170c1c6c40641b00201321094b984700191421084b98470849884200dd081c6840411b"
  + "31bc08bc9e46054b1847c046204e0000a1bf0100b1a40500ff7f000021860300",
);
/**
 * Skills up to level 20 instead of 5, but for each weapon's combo skill (index 0), whose level is how many hits a
 * combo can have (its table has hits for 5 levels): the skill point function (0x4fa74) checks the raised level
 * against 20 (5 for the combo), and above the cap keeps the cap without taking a point, as it did above 5. Passives
 * are checked against 20 in the function itself (cmp and the cap at 0x4fc98/0x4fc9c). The skill window shows a level
 * as five boxes; above 5 they count again from 1, in blue for 6-10, violet for 11-15 and gold for 16-20. A skill's
 * numbers grow with its level by the game's own formulas. Assembled from src/asm/hl3_skill_levels.s, placed right
 * after MONSTERS_X20: the checks at 0x602e4 and 0x602e8, the boxes at 0x60306.
 */
const SKILL_LEVELS = hex(
  "0a2000e0182001b41420002f00d10520834202dc01bc70440047031c01bc1048004730b4039c052c0fdd641e0025641f6d1c052cfbda641c"
  + "0394032d00dd03256d1ead0003a464590494064ca44630bc6047c046ffb45000ff7cc0003cccff00bdfc0400c5150400",
);
/**
 * The HP max 0x49000 works out grows with option 2 (HP max %), which refined armour raises; it stops at 30000, as the
 * current HP is a 16-bit number. Assembled from src/asm/hl3_hp_cap.s, placed right after SKILL_LEVELS (0x6034c).
 */
const HP_CAP = hex("10b5041c044b9847a06b044a904200dda26310bc08bc18470190040030750000");
/**
 * A hit's damage (0x4bca0) is each part's attack × (100 + skill bonus) ÷ 100 less the monster's defence, divided by
 * the hits. With the defences 20 times as high a plain attack was nearly always below them and did 1; this puts the
 * division (0x5a4b0) behind a floor of half the attack. Assembled from src/asm/hl3_damage_floor.s, placed right after
 * HP_CAP (0x6036c).
 */
const DAMAGE_FLOOR = hex("5310984200da181c004b1847b1a40500");
/**
 * A hit's damage up to 1000000 instead of 30000: the attacks (0x4de90 and 0x4e85c on) and the damage a monster takes
 * (0x3863c) keep it in 32 bits instead of cutting it to 16, and the HP takes a twentieth of it (MONSTERS_X20), at most
 * 32767, all of any monster's HP. The number over a monster is 16 bits: above 32767 it holds 32767 and the damage is
 * kept beside the code (`big`, a word for each monster), where the game's number drawing (0x1ff8) takes it from, so it
 * shows every digit. What the hero drains back stops at 32767. Assembled from src/asm/hl3_damage_32.s, placed right
 * after DAMAGE_FLOOR (0x6037c).
 */
const DAMAGE_32 = hex(
  "06b44068d9088906090e11a25050aa3306bc14e00023f35e03b40c48834206d1f01fa338c0088006000e09a10b5803bc7047381c05498842"
  + "00dc011c704708b4024b984200dd181c08bc7047ff7f00000000000000000000000000000000000000000000000000000000000000000000"
  + "0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"
  + "0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"
  + "0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"
  + "0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
);
/**
 * The calls into the code above: `bl 0x49000` at 0x4f3e4 → `bl REFINE_BONUS_AT`; `ldrb r3, [r5, #9]; adds r3, #1` at
 * 0x13132 → `bl` REFINE_STEP.
 */
const CODE_CALLS: readonly ThumbPatch[] = [
  [0x4f3e4, 0xf7f9, 0xf010],
  [0x4f3e6, 0xfe0c, 0xfedc],
  [0x13132, 0x7a6b, 0xf04d],
  [0x13134, 0x3301, 0xf89d],
  // `lsls r1, r1, #24; str r2, [sp]` at 0x38520 → `bl` the attack; `bl 0x38620` at 0x386d6 → `bl` the HP.
  [0x38520, 0x0609, 0xf027],
  [0x38522, 0x9200, 0xfeb4],
  [0x386d6, 0xf7ff, 0xf027],
  [0x386d8, 0xffa3, 0xfde2],
  // `cmp r3, #5; ble` at 0x4faec and 0x4fbb4 → `bl` the checks; passives: `cmp r3, #5` and `movs r3, #5` → 20.
  [0x4faec, 0x2b05, 0xf010],
  [0x4faee, 0xdd04, 0xfbfa],
  [0x4fbb4, 0x2b05, 0xf010],
  [0x4fbb6, 0xdd0b, 0xfb98],
  [0x4fc98, 0x2b05, 0x2b14],
  [0x4fc9c, 0x2305, 0x2314],
  // The skill window's `bl 0x415c4` at 0x4391a → `bl` the boxes.
  [0x4391a, 0xf7fd, 0xf01c],
  [0x4391c, 0xfe53, 0xfcf4],
  // The damage's three divisions (`bl` the veneers at 0x4bdde, 0x4be42 and 0x4be54) → `bl` the damage floor.
  [0x4bdde, 0xf00e, 0xf014],
  [0x4bde0, 0xfc87, 0xfac5],
  [0x4be42, 0xf00e, 0xf014],
  [0x4be44, 0xfc59, 0xfa93],
  [0x4be54, 0xf00e, 0xf014],
  [0x4be56, 0xfc52, 0xfa8a],
  // Damage in 32 bits (DAMAGE_32): the cap 30000 → 1000000; the 16-bit casts of 0x4bca0's result, after it in both
  // attacks, at the call of 0x3863c and in it → `movs`/`adds`/`nop`; the number over the monster and the drains → `bl`
  // the code.
  [0x4beac, 0x7530, 0x4240],
  [0x4beae, 0x0000, 0x000f],
  [0x4be8e, 0x0403, 0x46c0],
  [0x4be90, 0x1418, 0x46c0],
  [0x4e128, 0x0400, 0x0000],
  [0x4e12a, 0x0c00, 0x46c0],
  [0x4e1b6, 0x040a, 0x1c0a],
  [0x4e1b8, 0x1412, 0x46c0],
  [0x4e860, 0x0400, 0x1c07],
  [0x4e862, 0x0c07, 0x46c0],
  [0x4e8d8, 0x043a, 0x1c3a],
  [0x4e8dc, 0x1412, 0x46c0],
  [0x3863e, 0x0412, 0x0012],
  [0x38642, 0x0c12, 0x46c0],
  [0x386d2, 0x0409, 0x0009],
  [0x386d4, 0x1409, 0x46c0],
  [0x386fc, 0x8880, 0xf027],
  [0x386fe, 0x33aa, 0xfe3e],
  [0x4e210, 0x0401, 0xf012],
  [0x4e212, 0x1409, 0xf8ce],
  [0x4e936, 0x0439, 0xf011],
  [0x4e938, 0x1409, 0xfd3a],
  // The number drawing's seven `movs rN, #0; ldrsh r3, [r6, rN]` → `bl` the value.
  [0x2034, 0x2100, 0xf05e],
  [0x2036, 0x5e73, 0xf9ac],
  [0x2052, 0x2200, 0xf05e],
  [0x2054, 0x5eb3, 0xf99d],
  [0x2074, 0x2100, 0xf05e],
  [0x2076, 0x5e73, 0xf98c],
  [0x208e, 0x2200, 0xf05e],
  [0x2090, 0x5eb3, 0xf97f],
  [0x20b0, 0x2100, 0xf05e],
  [0x20b2, 0x5e73, 0xf96e],
  [0x20cc, 0x2200, 0xf05e],
  [0x20ce, 0x5eb3, 0xf960],
  [0x20ea, 0x2400, 0xf05e],
  [0x20ec, 0x5f33, 0xf951],
];
/** The section this edition's code is added to: .hl3normal (the update's own code, at 0x60000). */
const CODE_SECTION = 0x60000;

/**
 * Wider screens: the small menu that opens over the equipment and skill windows (장비장착, 포인트투자) keeps its item
 * positions in a byte, so on a screen wider than 256 its text wrapped to the left edge. They are kept in 16 bits.
 */
const WIDE_SCREEN_FIXES: readonly ThumbPatch[] = [
  [0x4057a, 0x061b, 0x041b],
  [0x40580, 0x0e1b, 0x0c1b],
  [0x40588, 0x061b, 0x041b],
  [0x4058c, 0x0e1b, 0x0c1b],
];

/**
 * binary.mod with `code` at `address` in the section at CODE_SECTION: the section's bytes move to the end of the file,
 * followed by the code, and its header says so (the platform loads each section from its header). Undefined when the
 * section is not there or already reaches `address`.
 */
const withCode = (binary: Uint8Array, address: number, code: Uint8Array): Uint8Array<ArrayBuffer> | undefined => {
  if (binary.length < 0x34) return undefined;
  const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  const headers = view.getUint32(0x20, true), size = view.getUint16(0x2e, true), count = view.getUint16(0x30, true);
  for (let i = 0; i < count; i++) {
    const header = headers + i * size;
    if (header + 0x18 > binary.length || view.getUint32(header + 0x0c, true) !== CODE_SECTION) continue;
    const offset = view.getUint32(header + 0x10, true), length = view.getUint32(header + 0x14, true);
    const start = address - CODE_SECTION;
    if (length > start || offset + length > binary.length) return undefined;
    const end = (binary.length + 3) & ~3;
    const next = new Uint8Array(end + start + code.length);
    next.set(binary);
    next.set(binary.subarray(offset, offset + length), end);
    next.set(code, end + start);
    const edited = new DataView(next.buffer);
    edited.setUint32(header + 0x10, end, true);
    edited.setUint32(header + 0x14, start + code.length, true);
    return next;
  }
  return undefined;
};

const applyThumb = (binary: Uint8Array, patches: readonly ThumbPatch[]) => {
  const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  for (const [address, from, to] of patches) {
    // .text starts at file offset 0x34 (address 0x1000).
    const at = 0x34 + address - 0x1000;
    if (at + 2 <= binary.length && view.getUint16(at, true) === from) view.setUint16(at, to, true);
  }
};

/**
 * Enemy tables ([u16 length][record]…, record = [u8 length]name, u32 level, u8 kind, u16 HP, u16 attack, u16 defence,
 * u16 special defence, 4 bytes, u16 experience, …): each record's experience tripled. The game gives for a kill this
 * value × (13 × level + 130) × (10 + 2 × level difference) ÷ 100 (0x4d388). With `strong`, the two defences are 20
 * times as high too (at most 7240; MONSTERS_X20 takes care of HP and attack, which the game keeps in 16 bits).
 */
const sessionEnemies = (table: Uint8Array, strong: boolean): Uint8Array<ArrayBuffer> => {
  const next = new Uint8Array(table);
  const view = new DataView(next.buffer);
  for (let at = 0; at + 2 <= next.length;) {
    const length = view.getUint16(at, true), record = at + 2;
    const defence = record + 1 + next[record] + 4 + 1 + 2 + 2, exp = defence + 2 + 2 + 4;
    if (exp + 2 <= record + length) {
      view.setUint16(exp, Math.min(0xffff, view.getUint16(exp, true) * 3), true);
      if (strong) for (const field of [defence, defence + 2]) view.setUint16(field, twentyTimes(view.getUint16(field, true)), true);
    }
    at = record + length;
  }
  return next;
};

/** A defence 20 times as high, kept well inside the 16 bits the game subtracts it in. */
const twentyTimes = (value: number): number => Math.min(30000, value * 20);

/**
 * Story boss tables (boss_dat: [u16 length][record]…, record = [u8 length]name, u16 level, u16 HP, three u16 attacks,
 * u16 defence, u16 special defence, …): the two defences 20 times as high.
 */
const strongBosses = (table: Uint8Array): Uint8Array<ArrayBuffer> => {
  const next = new Uint8Array(table);
  const view = new DataView(next.buffer);
  for (let at = 0; at + 2 <= next.length;) {
    const length = view.getUint16(at, true), record = at + 2;
    const defence = record + 1 + next[record] + 2 + 2 + 6;
    if (defence + 4 <= record + length) {
      for (const field of [defence, defence + 2]) view.setUint16(field, twentyTimes(view.getUint16(field, true)), true);
    }
    at = record + length;
  }
  return next;
};

/**
 * Skill tables ([u16 length][record]…, record = [u8 length]name, u8 kind, [u8 length]description, u32 SP × 10, u8
 * cooldown, 2 bytes, u16 duration, …): buffs (kind 2) get no cooldown and, where they last a while, last as long as
 * the game can count (a toggle such as 지축 has no duration and stays one).
 */
const lastingBuffs = (table: Uint8Array): Uint8Array<ArrayBuffer> => {
  const next = new Uint8Array(table);
  const view = new DataView(next.buffer);
  for (let at = 0; at + 2 <= next.length;) {
    const length = view.getUint16(at, true), record = at + 2, end = record + length;
    const kind = record + 1 + next[record];
    const sp = kind + 2 + (next[kind + 1] ?? 0);
    if (next[kind] === 2 && sp + 9 <= end) {
      next[sp + 4] = 0;
      if (view.getUint16(sp + 7, true) > 0) view.setUint16(sp + 7, 0x7fff, true);
    }
    at = end;
  }
  return next;
};

/**
 * 영웅서기 3, for this session only (the stored archive is unchanged), on a computer and a phone alike: its own rules
 * (see SESSION_RULES and the code above; experience from monsters tripled; monsters and story bosses 20 times as
 * strong; buffs without cooldown, lasting), and on a computer optionally a wider screen.
 * The game draws to the size its startup code asks the platform for (binary.mod's first ARM instructions: width 240,
 * then height 320) and lays out its field, windows and dialogs from the screen it gets, so asking for a wider screen
 * shows more of the map. `width` is a multiple of 4 from 240 to 1020 (an ARM immediate). Another game or binary stays
 * as it is.
 */
export function sessionGameArchive(appId: string, archive: Uint8Array, width = 240): Uint8Array {
  if (!isHeroesLore3(appId) || width % 4 !== 0 || width < 240 || width > 1020) return archive;
  const outer = unzipSync(archive);
  const jar = outer["0002865E.jar"];
  if (!jar || !outer.app_info) return archive;
  const files = unzipSync(jar);
  const binary = files["binary.mod"];
  // +0x18 is `mov r2, #240`, the width set before the call.
  const at = 0x34 + 0x18;
  if (!binary || binary.length < at + 4) return archive;
  if (new DataView(binary.buffer, binary.byteOffset, binary.byteLength).getUint32(at, true) !== 0xe3a020f0) return archive;
  const next = withCode(binary, REFINE_BONUS_AT, Uint8Array.from([...REFINE_BONUS, ...REFINE_STEP, ...MONSTERS_X20, ...SKILL_LEVELS, ...HP_CAP, ...DAMAGE_FLOOR, ...DAMAGE_32])) ?? binary.slice();
  applyThumb(next, SESSION_RULES);
  if (next.length > binary.length) applyThumb(next, CODE_CALLS);
  if (width !== 240) {
    // mov r2, #width: an 8-bit value rotated right by twice the 4-bit field (width / 4, rotated right by 30).
    new DataView(next.buffer).setUint32(at, 0xe3a02f00 | (width >> 2), true);
    applyThumb(next, WIDE_SCREEN_FIXES);
  }
  files["binary.mod"] = next;
  // Monsters and story bosses 20 times as strong only with the code that scales their HP and attack.
  const strong = next.length > binary.length;
  for (const name of ["res/dat/enemy_dat", "res/dat/enemyh_dat"]) if (files[name]) files[name] = sessionEnemies(files[name], strong);
  if (strong) for (const name of ["res/boss/boss_dat", "res/boss/bossh_dat"]) if (files[name]) files[name] = strongBosses(files[name]);
  for (const name of Object.keys(files)) if (/^res\/skill\/s\d+_dat$/.test(name)) files[name] = lastingBuffs(files[name]);
  return repack(outer, files, 1);
}
