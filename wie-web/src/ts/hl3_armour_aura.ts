import type { pixelPen } from "./pixel_fx";
import { type ArmourPieces, type Rgb, tierColours } from "./hl3_refine_glow";

/**
 * 영웅서기3: each refined armour piece lights its own part of the hero, drawn on the game's own pixel grid in the colour
 * of that piece's refinement (the colours of a refined weapon, hl3_refine_glow.ts), and nothing on the ground, where a
 * soulmaster's own circle is.
 *
 * - Headgear: a crown of light floating over the head; from +18 a halo turns about it, from +42 sparks rise from it.
 * - Body armour: an aura like a flame around the body, wavering upward, taller with the refinement.
 * - Gloves: an orb of light in each hand with sparks circling it, from +18 trailing.
 * - Shoes: streaks of light along the ground and motes kicked up at the feet, streaming out while the hero walks.
 * - Shield: now and then a barrier shimmers around the whole hero, from +30 in a double shell.
 * With three or more pieces refined to +30 or more they resonate: every few seconds a wave of light runs up the hero
 * from the feet to the crown, brightening each piece as it passes.
 *
 * The hero is drawn at its map position, which is where its feet are; its head is about HEAD pixels above.
 */
type Pen = ReturnType<typeof pixelPen>;

/** The hero's feet, and whether it is walking. */
export interface HeroSpot {
  x: number;
  y: number;
  walking: boolean;
}

/** From these refinements a piece's look grows: none, +1, +6, +18, +30, +42, +54. */
const LEVELS = [1, 6, 18, 30, 42, 54];
const levelOf = (refine: number): number => LEVELS.filter(from => refine >= from).length;
/** True when any worn piece is refined. */
export const hasAura = (pieces: ArmourPieces): boolean => Object.values(pieces).some(refine => refine > 0);

const HEAD = 37;
const HANDS = 14;
const RESONANCE_MS = 3200;
const RISE_MS = 520;

const css = ([r, g, b]: Rgb): string => `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
/** Alpha in quarter steps, so faded pixels stay crisp like the game's own. */
const step = (alpha: number): number => Math.ceil(Math.max(0, Math.min(1, alpha)) * 4) / 4;
const noise = (n: number): number => ((Math.imul(n | 0, 2654435761) >>> 16) % 2000) / 1000 - 1;

interface Paint {
  level: number;
  deep: string;
  bright: string;
  white: string;
}

const paintOf = (refine: number): Paint | undefined => {
  const colours = tierColours(refine);
  if (!colours) return undefined;
  return {
    level: levelOf(refine),
    deep: css(colours.dark),
    bright: css(colours.light),
    white: css(mix(colours.light, [255, 255, 255], 0.6)),
  };
};

/** All the pieces' lights around the hero, `ms` into their endless cycle. */
export const drawArmour = (ctx: CanvasRenderingContext2D, pen: Pen, hero: HeroSpot, pieces: ArmourPieces, ms: number): void => {
  ctx.globalCompositeOperation = "lighter";
  // The resonance: how far up the hero (0 feet, 1 crown) its wave is, and how much it brightens a piece there.
  const strong = Object.values(pieces).filter(refine => refine >= 30).length >= 3;
  const wave = strong && ms % RESONANCE_MS < RISE_MS ? (ms % RESONANCE_MS) / RISE_MS : -1;
  const lift = (at: number): number => (wave < 0 ? 0 : Math.max(0, 1 - Math.abs(wave - at) / 0.22));
  const shield = paintOf(pieces.shield), body = paintOf(pieces.body), feet = paintOf(pieces.feet);
  const hands = paintOf(pieces.hands), head = paintOf(pieces.head);
  if (shield) drawShield(ctx, pen, hero, shield, ms);
  if (body) drawBody(ctx, pen, hero, body, ms, lift(0.5));
  if (feet) drawFeet(ctx, pen, hero, feet, ms, lift(0));
  if (hands) drawHands(ctx, pen, hero, hands, ms, lift(0.6));
  if (head) drawHead(ctx, pen, hero, head, ms, lift(1));
  const lead = body ?? head ?? hands ?? feet ?? shield;
  if (wave >= 0 && lead) drawWave(ctx, pen, hero, wave, lead);
  ctx.globalAlpha = 1;
};

/**
 * An aura like a flame around the hero's body: its edge (one pixel, bright) wavers row by row and runs upward, a
 * dithered glow lies inside the edge, and tongues break off the top. Taller and wider with the refinement.
 */
const drawBody = (ctx: CanvasRenderingContext2D, pen: Pen, { x, y }: HeroSpot, paint: Paint, ms: number, lift: number): void => {
  const height = 30 + paint.level;
  const strength = (0.4 + 0.08 * paint.level) * (1 + 0.5 * lift);
  const flow = ms / 70;
  for (let dy = 0; dy < height; dy++) {
    const k = dy / height;
    // The flame's half width: widest at the waist, narrowing at the top, wavering as the flicker runs up it.
    const shape = 10 + 2 * Math.sin(Math.PI * Math.min(1, k * 1.3)) - 5 * Math.max(0, k - 0.8) / 0.2;
    for (const side of [-1, 1]) {
      const waver = Math.round(1.4 * Math.sin((dy - flow) * 0.55 + side) + 0.8 * noise(Math.floor(dy - flow) * 13 + side));
      const edge = Math.round(shape) + waver;
      const fade = k < 0.7 ? 1 : 1 - (k - 0.7) / 0.3;
      const spark = (Math.floor(dy - flow) & 7) === 0;
      ctx.globalAlpha = step(strength * fade * (spark ? 1.3 : 1));
      ctx.fillStyle = spark ? paint.white : paint.bright;
      pen.dot(x + side * edge, y - dy, 1);
      ctx.globalAlpha = step(strength * fade * 0.45);
      ctx.fillStyle = paint.deep;
      for (let w = edge - 1; w >= edge - 3; w--) if ((x + side * w + y - dy) % 2 === 0) pen.dot(x + side * w, y - dy, 1);
    }
  }
  // Tongues breaking off the top and rising.
  const tongues = 1 + paint.level;
  for (let i = 0; i < tongues; i++) {
    const period = 600 + 250 * Math.abs(noise(i * 11 + 5));
    const k = ((ms + i * period / tongues) % period) / period;
    const round = Math.floor((ms + i * period / tongues) / period);
    const px = x + Math.round(noise(i * 7 + round * 3) * 8), py = y - height * 0.8 - 10 * k;
    ctx.globalAlpha = step((1 - k) * strength);
    ctx.fillStyle = k < 0.4 ? paint.bright : paint.deep;
    pen.dot(px, py, 1);
    pen.dot(px, py + 1, 1);
  }
};

/** An orb of light in each hand with sparks circling it, from +18 trailing. */
const drawHands = (ctx: CanvasRenderingContext2D, pen: Pen, { x, y }: HeroSpot, paint: Paint, ms: number, lift: number): void => {
  const sparks = paint.level >= 4 ? 3 : 2;
  const trail = paint.level >= 5 ? 4 : paint.level >= 3 ? 2 : 0;
  const pulse = 0.5 + 0.5 * Math.sin(ms / 160);
  for (const side of [-1, 1]) {
    const cx = x + side * 8, cy = y - HANDS;
    // The orb: a 2 × 2 core and a ring of deep colour, breathing.
    ctx.globalAlpha = step(0.55 + 0.25 * pulse + 0.2 * lift);
    ctx.fillStyle = paint.deep;
    for (const [dx, dy] of [[-1, -1], [2, -1], [-1, 2], [2, 2], [0, -2], [1, -2], [0, 3], [1, 3], [-2, 0], [-2, 1], [3, 0], [3, 1]]) {
      if (paint.level >= 2 || Math.abs(dx) + Math.abs(dy) < 3) pen.dot(cx + dx, cy + dy, 1);
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = paint.bright;
    pen.dot(cx + 0.5, cy + 0.5, 2);
    ctx.fillStyle = paint.white;
    pen.dot(cx, cy, 1);
    for (let i = 0; i < sparks; i++) {
      for (let t = trail; t >= 0; t--) {
        const angle = (ms - t * 40) / 220 * side + i * 2 * Math.PI / sparks;
        ctx.globalAlpha = step(t ? 0.7 - 0.15 * t : 1);
        ctx.fillStyle = t ? paint.bright : paint.white;
        pen.dot(cx + 0.5 + Math.cos(angle) * 5, cy + 0.5 + Math.sin(angle) * 2.5, 1);
      }
    }
  }
};

/** A crown of light floating over the head; from +18 a halo turns about it, from +42 sparks rise from it. */
const drawHead = (ctx: CanvasRenderingContext2D, pen: Pen, { x, y }: HeroSpot, paint: Paint, ms: number, lift: number): void => {
  const top = y - HEAD - 3 + Math.round(Math.sin(ms / 400));
  const twinkle = Math.floor(ms / 140) % 5;
  // A band with points (five from +30), the middle one the tallest; a tip glints in turn.
  const spikes = paint.level >= 4 ? [[-4, 2], [-2, 3], [0, 4], [2, 3], [4, 2]] : paint.level >= 2 ? [[-3, 2], [0, 3], [3, 2]] : [[-2, 1], [0, 2], [2, 1]];
  ctx.globalAlpha = step(0.75 + 0.25 * lift);
  ctx.fillStyle = paint.deep;
  pen.line(x - 4, top + 1, x + 4, top + 1, 1);
  if (paint.level >= 2) pen.line(x - 3, top, x + 3, top, 1);
  spikes.forEach(([dx, tall], i) => {
    for (let h = 1; h <= tall; h++) {
      ctx.globalAlpha = step(h === tall ? 1 : 0.75);
      ctx.fillStyle = h === tall && (i === twinkle % spikes.length || lift > 0) ? paint.white : paint.bright;
      pen.dot(x + dx, top + 1 - h, 1);
    }
  });
  if (paint.level >= 3) {
    const dots = 20;
    for (let i = 0; i < dots; i++) {
      const angle = (i / dots) * Math.PI * 2;
      const dash = ((i + Math.floor(ms / 100)) % 5 + 5) % 5;
      ctx.globalAlpha = step(dash < 2 ? 1 : 0.5);
      ctx.fillStyle = dash < 2 ? paint.bright : paint.deep;
      pen.dot(x + Math.cos(angle) * 9, top + 1 + Math.sin(angle) * 2.5, 1);
    }
  }
  if (paint.level >= 5) {
    for (let i = 0; i < 2; i++) {
      const k = ((ms + i * 450) % 900) / 900, round = Math.floor((ms + i * 450) / 900);
      ctx.globalAlpha = step(1 - k);
      ctx.fillStyle = paint.white;
      pen.dot(x + Math.round(noise(round * 7 + i) * 4) * 2, top - 5 - 10 * k, 1);
    }
  }
};

/** Light at the feet: flickers along the ground either side and motes kicked up, streaming out while walking. */
const drawFeet = (ctx: CanvasRenderingContext2D, pen: Pen, { x, y, walking }: HeroSpot, paint: Paint, ms: number, lift: number): void => {
  // Streaks of light running out along the ground from each foot.
  const streaks = 1 + Math.min(3, paint.level >> 1) + (walking ? 1 : 0);
  for (let i = 0; i < streaks * 2; i++) {
    const side = i % 2 ? 1 : -1;
    const period = walking ? 320 : 700;
    const k = ((ms + (i >> 1) * period / streaks) % period) / period;
    const from = 3 + (walking ? 10 : 7) * k;
    ctx.globalAlpha = step((1 - k) * (0.9 + 0.1 * lift));
    ctx.fillStyle = k < 0.25 ? paint.white : paint.bright;
    pen.line(x + side * from, y - (i >> 1) % 2, x + side * (from + 2 + 2 * (1 - k)), y - (i >> 1) % 2, 1);
  }
  const motes = [2, 3, 4, 5, 6, 8][paint.level - 1] * (walking ? 2 : 1);
  const period = walking ? 420 : 900;
  for (let i = 0; i < motes; i++) {
    const k = ((ms + i * period / motes) % period) / period;
    const round = Math.floor((ms + i * period / motes) / period);
    const side = i % 2 ? 1 : -1;
    const px = x + side * (3 + 6 * Math.abs(noise(i * 3 + round))), py = y - 1 - (walking ? 5 : 9) * k;
    ctx.globalAlpha = step((1 - k) * (0.8 + 0.2 * lift));
    ctx.fillStyle = k < 0.3 ? paint.white : paint.bright;
    pen.dot(px, py, 1);
  }
  ctx.globalAlpha = step(0.6 + 0.4 * lift);
  ctx.fillStyle = paint.deep;
  for (const side of [-1, 1]) pen.line(x + side * 2, y + 1, x + side * 5, y + 1, 1);
};

/** A barrier shimmering around the hero now and then: dots of a shell flashing as a sweep runs up it. */
const drawShield = (ctx: CanvasRenderingContext2D, pen: Pen, { x, y }: HeroSpot, paint: Paint, ms: number): void => {
  const every = 2600 - 200 * paint.level, k = (ms % every) / 600;
  if (k >= 1) return;
  const shells = paint.level >= 4 ? [12, 15] : [12];
  shells.forEach((rx, s) => {
    const ry = 20 + 2 * s, cy = y - 15;
    const dots = 36;
    for (let i = 0; i < dots; i++) {
      const angle = (i / dots) * Math.PI * 2;
      const height = 0.5 - Math.sin(angle) / 2;
      const glow = Math.max(0, 1 - Math.abs(k * 1.3 - height - 0.15 * s) / 0.25);
      if (glow <= 0) continue;
      ctx.globalAlpha = step(glow * (s ? 0.75 : 1));
      ctx.fillStyle = glow > 0.7 ? paint.white : paint.bright;
      pen.dot(x + Math.cos(angle) * rx, cy + Math.sin(angle) * ry, 1);
    }
  });
};

/** The resonance's wave: a band of light rising up the hero. */
const drawWave = (ctx: CanvasRenderingContext2D, pen: Pen, { x, y }: HeroSpot, wave: number, paint: Paint): void => {
  const py = y - wave * (HEAD + 2);
  ctx.globalAlpha = step(1 - Math.abs(wave - 0.5));
  ctx.fillStyle = paint.white;
  for (const side of [-1, 1]) {
    pen.line(x + side * 8, py, x + side * 10, py - 1, 1);
    pen.dot(x + side * 11, py - 3, 1);
  }
};
