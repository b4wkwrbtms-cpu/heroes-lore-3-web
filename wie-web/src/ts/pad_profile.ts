import type { CheatApi, LibraryApp } from "./backend";
import { HL3, isHeroesLore3 } from "./hl3";
import { ZERO_SAVE_KEY, inZeroWindow, isZero as isZeroPid } from "./zero";

export type Direction = "UP" | "DOWN" | "LEFT" | "RIGHT";

/** How the on-screen controller talks to one game: which keys the joystick sends and what the pad buttons press. */
export interface PadProfile {
  /** Profile name, set on the player view as `data-pad-profile` (absent for the default pad). */
  name?: string;
  /** Key sent for each joystick direction. */
  directions: Record<Direction, string>;
  /** Keys pressed as another key (keyboard and pad), e.g. a game that confirms and attacks with 5 instead of OK. */
  keys?: Record<string, string>;
  /** Pad buttons, keyed by their default `data-key`: the key they press instead and their label. */
  buttons: Record<string, { key: string; title: string; caption: string }>;
  /** Full-keypad sheet buttons, keyed by their default `data-key`: the key they press instead and their label. */
  sheet?: Record<string, { key: string; label: string }>;
  /**
   * Pad arrangement, set on the player view as `data-pad-layout`. `keypad`: the phone's own d-pad (arrows and OK) on
   * top, and the keys around attack laid out like the phone's keypad (1 3 / 5 / 7 CLR 9 / * 0 #).
   */
  layout?: "keypad";
  /**
   * `fixed`: the stick stays where it rests and steers from its own centre wherever the thumb lands in its zone.
   * Without it the stick comes to the thumb.
   */
  stick?: "fixed";
  /**
   * The game walks diagonally while two directions are held, so the stick has eight sectors and holds both keys of a
   * diagonal. Without it the stick has four sectors and holds one key at a time.
   */
  diagonals?: boolean;
  /**
   * With `diagonals`: the angle from the horizontal, in degrees, of the way the game walks with two keys held (45
   * when it moves as far across as up; a quarter-view game walks its slanted paths 2:1, about 26.6). The stick's
   * diagonal sectors are centred there.
   */
  diagonalAngle?: number;
  /**
   * With `diagonals`: whether the game shows a cursor window (menu, shop, a conversation's choices) instead of the
   * field. There the stick takes one straight direction at a time and repeats it while held, as such windows move
   * their cursor once per press.
   */
  windowed?: (api: CheatApi | undefined) => boolean;
  /** Keyboard keys this game adds (`KeyboardEvent.code` → key), so that every pad button has one. */
  keyboard?: Record<string, string>;
  /**
   * The game has a layout for a computer (a mouse and no touch): the screen in the middle at full height with the pad
   * on both sides for the mouse, every pad button's keyboard key shown on it, and a fullscreen button.
   */
  computer?: boolean;
  /**
   * The game lays itself out on a wider screen than its own (see sessionGameArchive), so on a computer it gets one as
   * wide as the monitor instead of the pad on both sides.
   */
  wideScreen?: boolean;
  /**
   * On a computer: while attack is held in the field (`inField`), a fresh attack press every this many milliseconds.
   * In menus and conversations a held key stays one press.
   */
  holdRepeat?: number;
  inField?: (api: CheatApi | undefined) => boolean;
}

const DEFAULT_PROFILE: PadProfile = {
  directions: { UP: "UP", DOWN: "DOWN", LEFT: "LEFT", RIGHT: "RIGHT" },
  buttons: {},
};

const inHl3Field = (api: CheatApi | undefined): boolean => {
  try {
    return api?.read(HL3.MODE, 4, false) === 4;
  } catch {
    return false;
  }
};

/**
 * 영웅서기3: the default keys; the name only selects its own pad sizes (bigger quick slots and stick). The hero walks
 * diagonally with two arrows held, two steps across for one up or down like the field's slanted paths, so the stick
 * has eight directions there with its diagonals along those paths; off
 * the field (menus, the title) it is a d-pad. On a computer V is 퀵세이브, the only pad button without a key of its
 * own, the game fills a wide screen and a held attack keeps attacking.
 */
const HEROES_LORE_3_PROFILE: PadProfile = {
  ...DEFAULT_PROFILE, name: "hl3", keyboard: { KeyV: "CALL" }, computer: true, wideScreen: true, holdRepeat: 140,
  diagonals: true,
  diagonalAngle: (Math.atan(0.5) * 180) / Math.PI,
  windowed: api => !inHl3Field(api),
  inField: inHl3Field,
};

/**
 * 이노티아 연대기 (Com2uS, 2007): every screen (title menus, pop-ups, dialogs with 승낙/거절, the field and its menus)
 * moves with 2/4/6/8 and confirms, talks and attacks with 5; OK is ignored in quest windows. The phone's own arrow
 * keys scroll long descriptions and set up the party, and on the field they are shortcuts (↑ skills, ↓ map). Quick
 * slots are 1·7·*·3·9·#, CLR opens the menu and goes back.
 */
const INOTIA_PROFILE: PadProfile = {
  name: "inotia",
  layout: "keypad",
  stick: "fixed",
  directions: { UP: "2", DOWN: "8", LEFT: "4", RIGHT: "6" },
  keys: { OK: "5" },
  buttons: {
    "*": { key: "DOWN", title: "지도", caption: "" },
    CALL: { key: "UP", title: "스킬창", caption: "" },
    "1": { key: "1", title: "1", caption: "단축" },
    "3": { key: "3", title: "3", caption: "단축" },
    "7": { key: "7", title: "7", caption: "단축" },
    "9": { key: "9", title: "9", caption: "단축" },
    "0": { key: "0", title: "0", caption: "" },
    "#": { key: "#", title: "#", caption: "스킵" },
    OK: { key: "5", title: "공격", caption: "확인 · 대화 (5)" },
    CLR: { key: "CLR", title: "메뉴", caption: "CLR · 뒤로" },
  },
  // The game ignores the right soft key; its cancel/back key is CLR.
  sheet: { SOFT2: { key: "CLR", label: "취소 (CLR)" } },
};

/**
 * 영웅서기 제로 (Hands-On Mobile, 2007): the arrows move everywhere and walk diagonally when two are held, while in
 * its menus the number keys pick entries directly, so the stick sends arrows only. Skills are 1·3·7·9 (the four
 * keys nearest attack), recovery items 0 and # (# also skips scenes). The top bar's save key saves through the
 * game's own menu.
 */
const ZERO_PROFILE: PadProfile = {
  name: "zero",
  diagonals: true,
  windowed: inZeroWindow,
  directions: { UP: "UP", DOWN: "DOWN", LEFT: "LEFT", RIGHT: "RIGHT" },
  buttons: {
    "7": { key: "7", title: "7", caption: "스킬" },
    "1": { key: "1", title: "1", caption: "스킬" },
    "3": { key: "3", title: "3", caption: "스킬" },
    "9": { key: "9", title: "9", caption: "스킬" },
    "0": { key: "0", title: "0", caption: "회복" },
    "#": { key: "#", title: "#", caption: "회복" },
    OK: { key: "OK", title: "공격", caption: "확인 · 대화" },
    CALL: { key: ZERO_SAVE_KEY, title: "저장", caption: "" },
  },
};

/** Page action of 영웅서기4's 회피 key: one arrow tapped twice. Never sent to the game as a key itself. */
export const HL4_DODGE_KEY = "HL4_DODGE";

/**
 * 영웅서기4 - 환영의 가면 (EA Mobile Korea, 2010, LGT): the arrows walk one way at a time (two held arrows do not walk
 * diagonally), so the stick keeps four sectors. Tapping one arrow twice quickly rolls (휴먼) or teleports (네베드);
 * the 회피 key next to attack does that toward the way the hero last walked. OK attacks and talks, 1·3·7·9·0 are the
 * quick slots of the game's slot bar, # swaps the slot belt and skips scenes, and the top bar keeps the minimap (*),
 * quick save (call key) and menu (CLR) as in 영웅서기3.
 */
const HEROES_LORE_4_PROFILE: PadProfile = {
  name: "hl4",
  directions: { UP: "UP", DOWN: "DOWN", LEFT: "LEFT", RIGHT: "RIGHT" },
  buttons: {
    "7": { key: "7", title: "7", caption: "단축" },
    "#": { key: "#", title: "#", caption: "벨트" },
  },
};

/** PID from the KTF __adf__ or LGT app_info; a renamed archive must not select another game's controls. */
export const isInotia = (app: Pick<LibraryApp, "id">): boolean => app.id === "PD005362";
export const isZero = (app: Pick<LibraryApp, "id">): boolean => isZeroPid(app.id);
export const isHeroesLore4 = (app: Pick<LibraryApp, "id">): boolean => app.id === "PD140249";

export const padProfileFor = (app: Pick<LibraryApp, "id">): PadProfile =>
  isInotia(app) ? INOTIA_PROFILE : isZero(app) ? ZERO_PROFILE : isHeroesLore4(app) ? HEROES_LORE_4_PROFILE
    : isHeroesLore3(app.id) ? HEROES_LORE_3_PROFILE : DEFAULT_PROFILE;

/**
 * Points the pad buttons at the profile's keys and labels. The markup's own key and labels are kept in data
 * attributes so switching back to another game restores them.
 */
export const applyPadProfile = (buttons: Iterable<HTMLButtonElement>, profile: PadProfile) => {
  for (const button of buttons) {
    if (button.closest(".keypad-sheet")) {
      button.dataset.defaultKey ??= button.dataset.key ?? "";
      button.dataset.defaultText ??= button.textContent ?? "";
      const override = profile.sheet?.[button.dataset.defaultKey];
      button.dataset.key = override?.key ?? button.dataset.defaultKey;
      button.textContent = override?.label ?? button.dataset.defaultText;
      continue;
    }
    if (!button.closest(".pad")) continue;
    button.dataset.defaultKey ??= button.dataset.key ?? "";
    // Raw keys (the d-pad, the keypad layout's own * and CLR) always press what they show.
    if (button.dataset.raw !== undefined) continue;
    const title = button.querySelector("b") ?? button.querySelector("span");
    const caption = button.querySelector("b") ? button.querySelector("span") : null;
    if (title) title.dataset.defaultText ??= title.textContent ?? "";
    if (caption) caption.dataset.defaultText ??= caption.textContent ?? "";
    const override = profile.buttons[button.dataset.defaultKey];
    button.dataset.key = override?.key ?? button.dataset.defaultKey;
    if (title) title.textContent = override?.title ?? title.dataset.defaultText ?? "";
    if (caption) caption.textContent = override ? override.caption : (caption.dataset.defaultText ?? "");
  }
};

/** A computer: a mouse and no touch screen (see PadProfile.computer). */
export const onComputer = (): boolean => matchMedia("(pointer: fine)").matches && !matchMedia("(any-pointer: coarse)").matches;

/** Key a keyboard key mapped to `key` presses in this game. */
export const remapKey = (profile: PadProfile, key: string): string => profile.keys?.[key] ?? key;
