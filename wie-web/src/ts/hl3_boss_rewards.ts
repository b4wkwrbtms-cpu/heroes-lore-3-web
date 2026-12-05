import type { CheatApi, GuestApi } from "./backend";
import { HL3, bagBase, isHeroesLore3Binary, recordAddress } from "./hl3";

/**
 * 영웅서기3 on a computer: defeating a story boss puts into the bag, for each equipment slot, the best item the hero's
 * level allows, made by the game's own item function and kept at the best roll a drop can have (+1, five orb slots).
 * The original story bosses drop nothing.
 *
 * Story bosses are the field's monster records that run the boss routine (res/boss/boss_dat: 리츠, 케이, 큐, 멜페토,
 * 벨루스, ...) and the story enemies of res/dat/enemy_dat that have no drops (중대장, 커브스쿠툼, 아이언비스트). A record
 * whose HP reaches 0 is a defeat. Everything is read from and written to the game's own memory.
 */
const STATE = 0x01503ab0;
const MONSTERS = STATE + 0x9c94;
const MONSTER_COUNT = STATE + 0x9c98;
const STRIDE = 0x158;
const ENEMY = 0x3e; // s16: enemy_dat index
const HP = 0x7e;
const ROUTINE = 0x154;
/** The routine the game gives monsters from res/boss/boss_dat (monster ids above 160). */
const BOSS_ROUTINE = 0x2945d;
/** enemy_dat entries of kind 3 with no drops: 코르버스·솔티안·아스크란 중대장, 커브스쿠툼, 아이언비스트. */
const STORY_ENEMIES: ReadonlySet<number> = new Set([30, 31, 32, 133, 139]);
const MAX_MONSTERS = 512;

/** The game's add-item function (category, index, notice line or 255 for none, whether a +1 may be rolled): 1 or 0 when full. */
const ADD_ITEM = 0x52b15;
const ADD_ITEM_START = 0x52b14; // push {r4-r7, lr}
/** Item tables: the game-state block starts with a pointer to one table per category, 32 bytes an item. */
const ITEM = 32;
const CATEGORIES = { head: 0, body: 1, hands: 2, feet: 3, shield: 11, accessory: 12 } as const;
const ACCESSORIES = 2;
/** Bag record: 0x1f exists, 0x22 category, 0x24 index, 0x31 refine level (a drop rolls 0 or 1), 0x32 orb slots (1–5). */
const EXISTS = 0x1f;
const REFINE = 0x31;
const ORB_SLOTS = 0x32;
const BEST_REFINE = 1;
const BEST_ORB_SLOTS = 5;
/** An empty bag record, as the game keeps one. */
const EMPTY = Uint8Array.from([
  ...new Array<number>(30).fill(0), 0, 0, 0, 0xff, 0xff, 0, 0xff, 0, 1, 0, ...new Array<number>(20).fill(0xff),
]);
const TRIES = 24;

const heap = (p: number): boolean => p >= HL3.HEAP_LO && p < HL3.HEAP_HI;
const signed16 = (n: number): number => (n << 16) >> 16;

interface Item {
  category: number;
  index: number;
  grade: number;
  stat: number;
  options: number;
}

/** The items of one category the hero may wear at `level`, in the game's table order. */
const itemsOf = (read: (address: number, width: number) => number, category: number, level: number): Item[] => {
  const tables = read(read(HL3.BAG_PTR, 4), 4);
  const table = heap(tables) ? read(tables + category * 4, 4) : 0;
  const items: Item[] = [];
  if (!heap(table)) return items;
  for (let index = 0; index < 128; index++) {
    const at = table + index * ITEM;
    const name = read(at, 4);
    // Each item's name pointer is kept twice; the table ends where that stops.
    if (!heap(name) || read(at + 4, 4) !== name) break;
    const grade = read(at + 0x10, 1), required = read(at + 0x11, 1);
    if (grade > 5 || required < 1 || required > 99) break;
    // Event items (no price) are not dropped in the game.
    if (read(at + 8, 4) === 0 || required > level) continue;
    let options = 0;
    for (const option of [0x1a, 0x1c]) if (read(at + option, 1) !== 0xff) options += read(at + option + 1, 1);
    items.push({ category, index, grade, stat: signed16(read(at + 0x16, 2)), options });
  }
  return items;
};

const rank = (item: Item): number[] => [item.stat, item.options, item.grade, item.index];
const better = (a: Item, b: Item): boolean => {
  const x = rank(a), y = rank(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};
const best = (items: readonly Item[], count = 1): Item[] =>
  [...items].sort((a, b) => (better(a, b) ? -1 : better(b, a) ? 1 : 0)).slice(0, count);

/** The reward for a hero of `level`: one best item for head, body, hands, feet, both weapons and the shield, and two accessories. */
export const bossReward = (read: (address: number, width: number) => number, level: number): Item[] => {
  const weapons = [read(HL3.WEAPON_A, 1), read(HL3.WEAPON_B, 1)].filter(kind => kind >= 4 && kind <= 11);
  const categories = [...new Set([
    CATEGORIES.head, CATEGORIES.body, CATEGORIES.hands, CATEGORIES.feet, ...weapons, CATEGORIES.shield,
  ])];
  return [
    ...categories.flatMap(category => best(itemsOf(read, category, level))),
    ...best(itemsOf(read, CATEGORIES.accessory, level), ACCESSORIES),
  ];
};

export class Hl3BossRewards {
  private table = 0;
  private count = 0;
  private readonly hp = new Uint16Array(MAX_MONSTERS);
  private readonly entities = new Uint32Array(MAX_MONSTERS);
  private readonly rewarded = new Set<number>();
  private pending = 0;
  private waiting = false;

  constructor(
    private readonly session: { cheats?: CheatApi; guest?: GuestApi },
    private readonly notify: (message: string) => void,
    private readonly later: (run: () => void) => void = run => requestAnimationFrame(run),
  ) {}

  /** After each guest frame: a story boss whose HP has just reached 0. */
  sample(): void {
    const api = this.session.cheats;
    if (!api || !isHeroesLore3Binary(api)) return;
    const read = (address: number, width: number) => api.read(address, width, false) >>> 0;
    if (read(HL3.MODE, 4) !== 4) return;
    const table = read(MONSTERS, 4), count = signed16(read(MONSTER_COUNT, 2));
    if (!heap(table) || count < 0 || count > MAX_MONSTERS) {
      this.table = this.count = 0;
      return;
    }
    const baseline = table !== this.table || count !== this.count;
    if (baseline) this.rewarded.clear();
    this.table = table;
    this.count = count;
    for (let i = 0; i < count; i++) {
      const record = table + i * STRIDE;
      const entity = read(record, 4), hp = read(record + HP, 2);
      const defeated = !baseline && entity === this.entities[i] && this.hp[i] > 0 && hp === 0;
      this.hp[i] = hp;
      this.entities[i] = entity;
      if (!defeated || this.rewarded.has(i)) continue;
      const story = read(record + ROUTINE, 4) === BOSS_ROUTINE || STORY_ENEMIES.has(signed16(read(record + ENEMY, 2)));
      if (!story) continue;
      this.rewarded.add(i);
      this.pending += 1;
    }
    if (this.pending > 0 && !this.waiting) this.wait(0);
  }

  /** The game's functions run only between its callbacks. */
  private wait(tries: number): void {
    const guest = this.session.guest;
    if (!guest || tries > 600) {
      this.pending = 0;
      return;
    }
    this.waiting = true;
    this.later(() => {
      this.waiting = false;
      if (!guest.idle()) {
        this.wait(tries + 1);
        return;
      }
      const rewards = this.pending;
      this.pending = 0;
      for (let i = 0; i < rewards; i++) this.give(guest);
    });
  }

  private give(guest: GuestApi): void {
    const api = this.session.cheats;
    if (!api) return;
    try {
      this.fill(api, guest);
    } catch {
      // The game left the field meanwhile: nothing to give into.
    }
  }

  private fill(api: CheatApi, guest: GuestApi): void {
    const read = (address: number, width: number) => api.read(address, width, false) >>> 0;
    // The same code the item is made with, or nothing is touched.
    if (read(ADD_ITEM_START, 2) !== 0xb5f0) return;
    const base = bagBase(api);
    const bags = Math.max(1, Math.min(HL3.MAX_BAGS, read(base - HL3.BAG_OFFSET + HL3.BAG_COUNT_OFFSET, 1)));
    const slots = Array.from({ length: bags * HL3.BAG_SLOTS }, (_, slot) => recordAddress(base, slot));
    const free = () => slots.filter(address => read(address + EXISTS, 1) === 0);
    const items = bossReward(read, read(HL3.LEVEL, 2));
    let given = 0;
    for (const item of items) {
      const before = free();
      // Only into free room: the game's own "bag full" notice is left to the game.
      if (before.length === 0) break;
      let made = 0;
      for (let attempt = 0; attempt < TRIES; attempt++) {
        if (guest.call(ADD_ITEM, [item.category, item.index, 0xff, 1]) !== 1) break;
        made = before.find(address => read(address + EXISTS, 1) === 1) ?? 0;
        if (!made || read(made + REFINE, 1) === BEST_REFINE || attempt === TRIES - 1) break;
        // A +0 roll: given back, and made again.
        api.writeBytes(made, EMPTY);
        made = 0;
      }
      if (!made) break;
      api.write(made + ORB_SLOTS, 1, false, BEST_ORB_SLOTS);
      given += 1;
    }
    if (items.length === 0) return;
    this.notify(given === items.length
      ? `보스 보상: 장비 ${given}개를 가방에 넣었습니다.`
      : `보스 보상: 가방이 가득 차서 장비 ${items.length}개 중 ${given}개만 넣었습니다.`);
  }
}
