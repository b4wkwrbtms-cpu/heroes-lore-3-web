import type { CheatApi } from "./backend";
import { HL3, isHeroesLore3Binary } from "./hl3";

/**
 * 영웅서기3: the hero's weapon shines more the further it is refined, in the game's own pixels.
 *
 * The hero is drawn from layers of pictures (see hl3_motion.ts); the weapon's are on layer 5 (a soulmaster's holy
 * stone on layer 9, 0x1ba98). A layer is an array of 16-byte entries (u16 width, height, two anchor values, the
 * picture's data and its colours), ended by a zero width; the second anchor value is the number of colours. The data
 * starts with 9 bytes (a byte, the size and anchors), then the colours as RGB565 and the pixels, two to a byte (high
 * nibble first, 0 transparent); the game draws with its own copy of the colours, up to 14 of them, at the entry's last
 * pointer, and reads the pixels when it draws. The attack and skill effects are pictures on layer 4 (8 for the holy
 * stone): they take the refinement's colour too (effectColours).
 *
 * The copy's colours are shifted towards the refinement's colour and brightened, a band of light runs from the dark
 * shades to the light ones and the brightest one glints now and then. From +6 the transparent pixels next to the
 * weapon become an outline of colour 13 and from +42 a few pixels a little further out sparkle in colour 12: two
 * colours past the picture's own, which its pixels never use. The game then draws all of it with the weapon, in every
 * pose, turn and overlap, and the HQ display's glow (bright, coloured light) gives it a halo. Everything is made again
 * from the picture's own colours and pixels (without 12 and 13) each time, so a weapon that is no longer refined is
 * drawn as before.
 */
const STATE = 0x01503ab0;
const LAYERS = STATE + 0x9bdc;
const ENTRY = 16;
const MAX_PICTURES = 32;
const MAX_COLOURS = 14;
const TRANSPARENT = 0xf81f;
/** Equipment slots of the two weapons; the one drawn is the one of the category at HL3.WEAPON_A. */
const WEAPON_SLOTS = [0, 6];
const REFINE = 0x31;
/** A soulmaster's weapons: the dark stone and the holy stone. */
const SOUL_DARK = 9;
const SOUL_HOLY = 10;
const CATEGORY = 0x22;
/** The hero's body, hands and legs, and the armour piece each shines with. */
const ARMOUR_LAYERS: readonly [number, "body" | "hands" | "feet"][] = [[1, "body"], [2, "hands"], [3, "feet"]];

export type Rgb = [number, number, number];

/**
 * From this refinement on: the colour of the dark shades and of the light ones, and how far they are taken. The look
 * is complete at LAST_LOOK; further refinement only raises the weapon's numbers.
 */
const LAST_LOOK = 60;
const TIERS: readonly { from: number; dark: Rgb; light: Rgb; strength: number }[] = [
  { from: 1, dark: [150, 170, 205], light: [240, 248, 255], strength: 0.3 }, // 은빛
  { from: 6, dark: [40, 120, 255], light: [170, 235, 255], strength: 0.6 }, // 푸른빛
  { from: 18, dark: [140, 60, 255], light: [235, 195, 255], strength: 0.66 }, // 보랏빛
  { from: 30, dark: [20, 185, 105], light: [185, 255, 215], strength: 0.72 }, // 에메랄드빛
  { from: 42, dark: [240, 185, 15], light: [255, 248, 170], strength: 0.8 }, // 노란 금빛
  { from: 54, dark: [230, 15, 30], light: [255, 105, 75], strength: 0.9 }, // 진홍빛
];

const heap = (p: number): boolean => p >= HL3.HEAP_LO && p < HL3.HEAP_HI;
const rgb = (c: number): Rgb => [((c >> 11) & 31) * 255 / 31, ((c >> 5) & 63) * 255 / 63, (c & 31) * 255 / 31];
const rgb565 = ([r, g, b]: Rgb): number => {
  const clamp = (v: number) => Math.max(0, Math.min(255, v));
  return (Math.round(clamp(r) * 31 / 255) << 11) | (Math.round(clamp(g) * 63 / 255) << 5) | Math.round(clamp(b) * 31 / 255);
};
const luma = ([r, g, b]: Rgb): number => (0.299 * r + 0.587 * g + 0.114 * b) / 255;
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const smooth = (x: number): number => {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
};

/** The refinement's colours (dark shades, light shades), or undefined below +1. */
export const tierColours = (refine: number): { dark: Rgb; light: Rgb } | undefined => {
  const tier = tierOf(refine);
  return tier < 0 ? undefined : TIERS[tier];
};

/** The refinement of each worn armour piece (0 when not worn). */
export interface ArmourPieces {
  head: number;
  body: number;
  hands: number;
  feet: number;
  shield: number;
}
/** Armour categories: headgear (머리띠, 투구), body armour, gloves (손목보호대), shoes and the shield. */
const PIECES: readonly [keyof ArmourPieces, number][] = [["head", 0], ["body", 1], ["hands", 2], ["feet", 3], ["shield", 11]];

export const armourPieces = (read: (address: number, width?: number) => number): ArmourPieces => {
  const pieces: ArmourPieces = { head: 0, body: 0, hands: 0, feet: 0, shield: 0 };
  for (let slot = 0; slot < HL3.EQUIP_SLOTS; slot++) {
    const record = HL3.EQUIP + HL3.RECORD * slot;
    const piece = PIECES.find(([, category]) => category === read(record + CATEGORY, 2));
    const refine = read(record + REFINE, 1);
    if (piece && refine !== 0xff) pieces[piece[0]] = Math.min(99, refine);
  }
  return pieces;
};

/** Which of TIERS a refinement is in; -1 for none. */
const tierOf = (refine: number): number => TIERS.reduce((found, step, index) => (Math.min(refine, LAST_LOOK) >= step.from ? index : found), -1);
/** From this tier the weapon has an outline, and from this one sparkles. */
const OUTLINE_TIER = 1;
const SPARKLE_TIER = 4;
/** The colours past a picture's own that the outline and the sparkles are drawn in. */
const SPARKLE = 12;
const OUTLINE = 13;

/** The colours of a weapon picture refined `refine` times, `seconds` into the shine's cycle. */
export const refinedColours = (colours: readonly number[], refine: number, seconds: number): number[] => {
  const tier = tierOf(refine);
  if (tier < 0) return [...colours];
  const { from, dark, light } = TIERS[tier];
  const next = TIERS[tier + 1]?.from ?? LAST_LOOK + 1;
  const strength = Math.min(1, TIERS[tier].strength + 0.1 * (Math.min(refine, LAST_LOOK) - from) / (next - from));
  const shades = colours
    .map((colour, index) => ({ index, colour: rgb(colour) }))
    .filter(({ index, colour }) => colours[index] !== TRANSPARENT && luma(colour) > 0.06)
    .sort((a, b) => luma(a.colour) - luma(b.colour));
  const out = [...colours];
  // The band of light takes longer to run over a lower refinement, and a breath of brightness goes with it.
  const period = 2.4 - 0.25 * tier;
  const band = (seconds / period % 1) * (shades.length + 3) - 1.5;
  const breath = 1 + 0.1 * strength * Math.sin(2 * Math.PI * seconds / 1.5);
  shades.forEach(({ index, colour }, rank) => {
    const l = luma(colour);
    const tint = mix(mix(dark, [0, 0, 0], 0.4), mix(dark, light, smooth((l - 0.35) / 0.6)), smooth(l / 0.45));
    const lit = mix(colour, tint, strength).map(v => v * (1 + 0.25 * strength * l) * breath) as Rgb;
    const shine = Math.exp(-((rank - band) ** 2) / 0.7) * (0.3 + 0.4 * strength);
    out[index] = rgb565(mix(lit, [255, 255, 255], shine));
  });
  // A glint on the brightest shade, once a cycle.
  if (shades.length && seconds % 2.6 < 0.12) out[shades[shades.length - 1].index] = 0xffff;
  return out;
};

/**
 * The colours of an attack or skill effect picture for a refinement: each shade moves towards the refinement's colour at
 * the same lightness (dark shades to its deep colour, light ones to its light colour), so the effect keeps its own
 * shading and pixels, and reads in the weapon's colour.
 */
export const effectColours = (colours: readonly number[], refine: number): number[] => {
  const tier = tierOf(refine);
  if (tier < 0) return [...colours];
  const { dark, light } = TIERS[tier];
  const strength = 0.75 + 0.05 * tier;
  return colours.map(colour => {
    const c = rgb(colour), l = luma(c);
    if (colour === TRANSPARENT || l <= 0.06) return colour;
    // The refinement's colour for this lightness, brought to exactly this lightness (what is left over goes to white).
    const hue = mix(dark, light, 0.5 * smooth((l - 0.4) / 0.6));
    const scaled = hue.map(v => v * l / Math.max(luma(hue), 0.01)) as Rgb;
    const over = Math.max(0, Math.max(...scaled) - 255) / 255;
    return rgb565(mix(c, mix(scaled, [255, 255, 255], Math.min(1, over)), strength));
  });
};

/**
 * The colours of the hero's body, hands or legs for the armour piece over them refined `refine` times, `seconds` into the
 * shine's cycle: the clothes keep their own colours, their light shades (the edges the light catches) take the
 * refinement's colour, and a band of light runs over them from the dark shades to the light ones. Skin (warm, light,
 * not much colour) only takes the band.
 */
export const armourColours = (colours: readonly number[], refine: number, seconds: number): number[] => {
  const tier = tierOf(refine);
  if (tier < 0) return [...colours];
  const { dark, light } = TIERS[tier];
  const strength = 0.45 + 0.07 * tier;
  const shades = colours
    .map((colour, index) => ({ index, colour: rgb(colour) }))
    .filter(({ index, colour }) => colours[index] !== TRANSPARENT && luma(colour) > 0.06)
    .sort((a, b) => luma(a.colour) - luma(b.colour));
  const out = [...colours];
  const period = 3 - 0.25 * tier;
  const band = (seconds / period % 1) * (shades.length + 4) - 2;
  shades.forEach(({ index, colour }, rank) => {
    const l = luma(colour), [r, g, b] = colour;
    const skin = r > g && g > b && r - b > 40 && r - b < 150 && l > 0.45;
    // The refinement's colour at this shade's lightness (a little lighter), for the light shades only.
    const hue = mix(dark, light, smooth((l - 0.3) / 0.6));
    const lit = hue.map(v => Math.min(255, v * (l + 0.08) / Math.max(luma(hue), 0.01))) as Rgb;
    const tinted = skin ? colour : mix(colour, lit, strength * smooth((l - 0.4) / 0.35));
    const shine = Math.exp(-((rank - band) ** 2) / 0.8) * (0.25 + 0.2 * tier / (TIERS.length - 1));
    out[index] = rgb565(mix(tinted, [255, 255, 255], shine));
  });
  return out;
};

/** Colours 12 (sparkles) and 13 (outline): the refinement's colour, the outline breathing between dim and bright. */
export const glowColours = (refine: number, seconds: number): [number, number] => {
  const tier = Math.max(0, tierOf(refine));
  const { dark, light } = TIERS[tier];
  const breath = 0.5 + 0.5 * Math.sin(2 * Math.PI * seconds / 1.5);
  // The last tier's outline breathes up to its light colour.
  const bright = mix(dark, light, tier === TIERS.length - 1 ? 0.7 : 0.35);
  return [rgb565(mix(light, [255, 255, 255], 0.5)), rgb565(mix(mix(dark, [0, 0, 0], 0.25), bright, breath))];
};

/**
 * A picture's pixels (`width` × `height`, two to a byte, high nibble first) for a refinement: its own pixels, the
 * transparent ones next to them in OUTLINE and a few others two or three pixels out in SPARKLE, which ones changing
 * with `moment`.
 */
export const glowPixels = (pixels: Uint8Array, width: number, height: number, refine: number, moment: number): Uint8Array => {
  const get = (i: number) => (i & 1 ? pixels[i >> 1] & 15 : pixels[i >> 1] >> 4);
  const size = width * height;
  const value = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const v = get(i);
    value[i] = v === SPARKLE || v === OUTLINE ? 0 : v;
  }
  const tier = tierOf(refine);
  // Distance (in steps of four neighbours, up to 3) from the picture's own pixels.
  const distance = new Uint8Array(size).fill(255);
  let edge: number[] = [];
  for (let i = 0; i < size; i++) if (value[i]) { distance[i] = 0; edge.push(i); }
  for (let step = 1; step <= 3 && edge.length; step++) {
    const next: number[] = [];
    for (const i of edge) {
      const x = i % width, y = (i - x) / width;
      for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
        const n = ny * width + nx;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height || distance[n] !== 255) continue;
        distance[n] = step;
        next.push(n);
      }
    }
    edge = next;
  }
  if (tier >= OUTLINE_TIER) for (let i = 0; i < size; i++) if (distance[i] === 1) value[i] = OUTLINE;
  if (tier >= SPARKLE_TIER) {
    const room = [];
    for (let i = 0; i < size; i++) if (distance[i] === 2 || distance[i] === 3) room.push(i);
    // The brightest refinements sparkle more, in small crosses where there is room for them.
    const brightest = tier > SPARKLE_TIER;
    for (let k = 0; k < (brightest ? 3 : 2) && room.length; k++) {
      // A small hash of the moment and the sparkle picks its place.
      const hash = Math.imul(moment * 4 + k + 1, 2654435761) >>> 0;
      const at = room[(hash >>> 8) % room.length], x = at % width;
      value[at] = SPARKLE;
      if (!brightest || k === 2) continue;
      for (const n of [x + 1 < width ? at + 1 : -1, x > 0 ? at - 1 : -1, at + width, at - width]) {
        if (n >= 0 && n < size && distance[n] >= 2 && !value[n]) value[n] = SPARKLE;
      }
    }
  }
  const out = new Uint8Array(pixels.length);
  for (let i = 0; i < size; i++) out[i >> 1] |= i & 1 ? value[i] : value[i] << 4;
  return out;
};

const littleEndian = (values: readonly number[]): Uint8Array => {
  const bytes = new Uint8Array(2 * values.length);
  values.forEach((value, k) => { bytes[2 * k] = value & 0xff; bytes[2 * k + 1] = value >> 8; });
  return bytes;
};

export class Hl3RefineGlow {
  private supported: boolean | undefined;

  /** After the game's frames. */
  sample(api: CheatApi | undefined, now: number): void {
    if (!api) return;
    this.supported ??= isHeroesLore3Binary(api);
    if (!this.supported) return;
    const read = (address: number, width = 4) => api.read(address, width, false);
    const put = (address: number, bytes: Uint8Array) => {
      const current = api.dump(address, bytes.length);
      if (current.some((byte, k) => byte !== bytes[k])) api.writeBytes(address, bytes);
    };
    const seconds = now / 1000;
    // The first weapon and its effects are on layers 5 and 4. A soulmaster (dark stone, category 9, and holy stone,
    // 10) draws the holy stone and its effects from layers 9 and 8 (animation set 2, 0x1ba98).
    const first = read(HL3.WEAPON_A, 1), second = read(HL3.WEAPON_B, 1);
    const soulmaster = [first, second].includes(SOUL_DARK) && [first, second].includes(SOUL_HOLY);
    const layers: [number, number, number][] = soulmaster ? [[5, 4, first], [9, 8, second]] : [[5, 4, first]];
    // The hero's body, hands and legs (layers 1-3) shine with the body armour, gloves and shoes.
    const armour = armourPieces(read);
    for (const [layer, piece] of ARMOUR_LAYERS) {
      this.pictures(read, layer, (_width, _height, data, copy, count) => {
        const own = Array.from({ length: count }, (_, k) => read(data + 9 + 2 * k, 2));
        put(copy, littleEndian(armourColours(own, armour[piece], seconds)));
      });
    }
    for (const [weapon, effects, category] of layers) {
      const refine = Math.min(99, this.refine(read, category));
      this.pictures(read, weapon, (width, height, data, copy, count) => {
        const own = Array.from({ length: count }, (_, k) => read(data + 9 + 2 * k, 2));
        put(copy, littleEndian(refinedColours(own, refine, seconds)));
        // Only a picture with colours 12 and 13 to spare gets the outline and the sparkles (and only whole bytes a row).
        if (count > SPARKLE || width & 1) return;
        const pixels = data + 9 + 2 * count;
        put(pixels, glowPixels(api.dump(pixels, (width * height + 1) >> 1), width, height, refine, Math.floor(seconds / 0.15)));
        if (tierOf(refine) >= OUTLINE_TIER) put(copy + 2 * SPARKLE, littleEndian(glowColours(refine, seconds)));
      });
      this.pictures(read, effects, (_width, _height, data, copy, count) => {
        const own = Array.from({ length: count }, (_, k) => read(data + 9 + 2 * k, 2));
        put(copy, littleEndian(effectColours(own, refine)));
      });
    }
  }

  /**
   * Each picture of a layer: its size, data, colour copy and colour count (the entry's u16 at +6, which the
   * data repeats at +7; its first byte is not the count).
   */
  private pictures(read: (address: number, width?: number) => number, layer: number,
    each: (width: number, height: number, data: number, copy: number, count: number) => void): void {
    const pictures = read(LAYERS + 4 * layer);
    if (!heap(pictures)) return;
    for (let index = 0; index < MAX_PICTURES; index++) {
      const entry = pictures + ENTRY * index;
      const width = read(entry, 2), height = read(entry + 2, 2);
      if (!width) break;
      const data = read(entry + 8), copy = read(entry + 12), count = read(entry + 6, 2);
      if (heap(data) && heap(copy) && count <= MAX_COLOURS) each(width, height, data, copy, count);
    }
  }

  /** Refinement of the equipped weapon of a category. */
  private refine(read: (address: number, width?: number) => number, category: number): number {
    for (const slot of WEAPON_SLOTS) {
      const record = HL3.EQUIP + HL3.RECORD * slot;
      if (read(record + CATEGORY, 2) === category) {
        const refine = read(record + REFINE, 1);
        return refine === 0xff ? 0 : refine;
      }
    }
    return 0;
  }
}
