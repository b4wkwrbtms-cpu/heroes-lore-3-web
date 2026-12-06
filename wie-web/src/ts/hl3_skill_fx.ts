import type { CheatApi } from "./backend";
import { HL3 } from "./hl3";
import type { pixelPen } from "./pixel_fx";
import { type Rgb, tierColours } from "./hl3_refine_glow";

/**
 * 영웅서기3: the soulmaster's 암흑 (dark stone) and 파동 (holy stone) get more to them, drawn on the game's own pixel
 * grid over the game's own effect, in the colour of the stone's refinement.
 *
 * A skill's record is 8 bytes (level, then 1 while it is being used, …): a class's first weapon's nine from
 * state + 0x180, its second weapon's nine from state + 0x1c8 (the weapons' categories at HL3.WEAPON_A and WEAPON_B). A
 * soulmaster's weapons are the dark stone (category 9) and holy stone (10), whose second skills are 암흑 and 파동. The
 * hero is the sprite the camera follows (state + 0x9ba8; 0x16280), at its map position (s16 at sprite + 0x10/0x12).
 *
 * 암흑, "the darkness inside the enemy explodes": darkness gathers into the hero's hands; on each enemy it hits, a rift
 * tears open down the middle of it, the dark is drawn in and bursts out in jagged shards with a ring of darkness, and
 * the screen dims for a moment. 파동, "a flow of light concentrated on the enemy": light flows into the hero's hands;
 * on each enemy, streams of light converge on it, then a flash crosses it and waves of light and sparks spread out.
 */
const STATE = 0x01503ab0;
const FOLLOWED = STATE + 0x9ba8;
const SKILLS = STATE + 0x180;
const SECOND_SKILLS = STATE + 0x1c8;
const IN_USE = 1;
const SOUL_DARK = 9;
const SOUL_HOLY = 10;
const REFINE = 0x31;
const CATEGORY = 0x22;
const heap = (p: number): boolean => p >= HL3.HEAP_LO && p < HL3.HEAP_HI;
const signed16 = (n: number): number => (n << 16) >> 16;

export type SkillKind = "dark" | "wave";
export type Pen = ReturnType<typeof pixelPen>;

/** How long, in ms, a cast and an impact are drawn, and how long after a cast hits count as its. */
export const CAST_MS = 420;
export const IMPACT_MS = 640;
export const HITS_MS = 1600;

export interface SkillCast {
  kind: SkillKind;
  x: number;
  y: number;
  refine: number;
}

/** Notices the soulmaster starting 암흑 or 파동. */
export class Hl3SkillWatch {
  private readonly using: Record<SkillKind, boolean> = { dark: false, wave: false };

  sample(api: Pick<CheatApi, "read">): SkillCast[] {
    const read = (address: number, width = 4) => api.read(address, width, false);
    // A soulmaster's two weapons are the dark and holy stones, in either order: each weapon's skills are in its block.
    const first = read(HL3.WEAPON_A, 1), second = read(HL3.WEAPON_B, 1);
    const block = (category: number) => first === category ? SKILLS : second === category ? SECOND_SKILLS : 0;
    const dark = block(SOUL_DARK), holy = block(SOUL_HOLY);
    if (!dark && !holy) return [];
    const casts: SkillCast[] = [];
    for (const [kind, skills, category] of [["dark", dark, SOUL_DARK], ["wave", holy, SOUL_HOLY]] as const) {
      if (!skills) continue;
      const record = skills + 8;
      const using = read(record + IN_USE, 1) === 1;
      if (using && !this.using[kind]) {
        const hero = read(FOLLOWED);
        if (heap(hero)) casts.push({ kind, x: signed16(read(hero + 0x10, 2)), y: signed16(read(hero + 0x12, 2)), refine: refineOf(read, category) });
      }
      this.using[kind] = using;
    }
    return casts;
  }
}

const refineOf = (read: (address: number, width?: number) => number, category: number): number => {
  for (const slot of [0, 6]) {
    const record = HL3.EQUIP + HL3.RECORD * slot;
    if (read(record + CATEGORY, 2) === category) {
      const refine = read(record + REFINE, 1);
      return refine === 0xff ? 0 : Math.min(99, refine);
    }
  }
  return 0;
};

const css = ([r, g, b]: Rgb): string => `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** A skill's three colours: core, middle and rim, from the stone's refinement or the skill's own. */
export const skillColours = (kind: SkillKind, refine: number): { core: string; mid: string; rim: string } => {
  const tier = tierColours(refine);
  if (kind === "dark") {
    const rim: Rgb = tier ? tier.light : [214, 128, 255];
    const mid: Rgb = tier ? mix(tier.dark, [0, 0, 0], 0.45) : [86, 26, 138];
    return { core: "rgb(8,3,14)", mid: css(mid), rim: css(rim) };
  }
  const mid: Rgb = tier ? mix(tier.light, [255, 255, 255], 0.2) : [160, 238, 255];
  const rim: Rgb = tier ? tier.dark : [54, 168, 255];
  return { core: "rgb(255,255,255)", mid: css(mid), rim: css(rim) };
};

/** A small deterministic noise in [-1, 1). */
const noise = (n: number): number => ((Math.imul(n | 0, 2654435761) >>> 16) % 2000) / 1000 - 1;
const clamp01 = (t: number): number => Math.max(0, Math.min(1, t));
const easeOut = (t: number): number => 1 - (1 - clamp01(t)) ** 3;
/** Alpha in steps, so faded pixels stay crisp like the game's own. */
const step = (alpha: number): number => Math.ceil(clamp01(alpha) * 4) / 4;

/** A filled ellipse of game pixels; `dither` leaves every other pixel out, like the game's shadows. */
const disc = (pen: Pen, x: number, y: number, rx: number, ry: number, dither = false): void => {
  const cx = Math.round(x), cy = Math.round(y);
  for (let dy = -Math.ceil(ry); dy <= Math.ceil(ry); dy++) {
    const half = Math.floor(rx * Math.sqrt(Math.max(0, 1 - (dy / Math.max(ry, 0.5)) ** 2)));
    for (let dx = -half; dx <= half; dx++) if (!dither || (cx + dx + cy + dy) % 2 === 0) pen.dot(cx + dx, cy + dy, 1);
  }
};

/** A stroke from (x0, y0) to (x1, y1) tapering from `from` to `to` pixels thick. */
const taper = (pen: Pen, x0: number, y0: number, x1: number, y1: number, from: number, to: number): void => {
  const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
  for (let i = 0; i <= steps; i++) {
    const k = i / steps;
    pen.dot(x0 + (x1 - x0) * k, y0 + (y1 - y0) * k, Math.max(1, Math.round(from + (to - from) * k)));
  }
};

/** Into the hero's hands (about 14 pixels above its feet): `t` from 0 to 1 over CAST_MS. */
export const drawCast = (ctx: CanvasRenderingContext2D, pen: Pen, cast: SkillCast, t: number, seed: number): void => {
  const { core, mid, rim } = skillColours(cast.kind, cast.refine);
  const x = cast.x, y = cast.y - 14;
  const dark = cast.kind === "dark";
  const fade = step(1 - t * t);
  // Darkness rising from the ground like flames, or light rising like motes, around the hero.
  ctx.globalCompositeOperation = dark ? "source-over" : "lighter";
  for (let i = 0; i < 16; i++) {
    const k = (t * 1.6 + i / 16) % 1;
    const angle = seed + i * 2.399963;
    const r = 10 + 6 * Math.abs(noise(seed + i));
    const px = cast.x + Math.cos(angle) * r * (1 - 0.6 * k), py = cast.y + Math.sin(angle) * r * 0.45 - 30 * k;
    ctx.globalAlpha = step(fade * (1 - k));
    ctx.fillStyle = i % 4 === 0 ? rim : dark ? (i % 2 ? core : mid) : (i % 2 ? core : mid);
    pen.dot(px, py, k < 0.4 ? 2 : 1);
  }
  // Streams spiralling into the hands.
  for (let i = 0; i < 10; i++) {
    const k = clamp01((t - (i % 5) * 0.06) / 0.65);
    if (k <= 0 || k >= 1) continue;
    const angle = seed + i * 0.628 + k * (dark ? 2.6 : -2.6);
    const r = 34 * (1 - easeOut(k)) + 3;
    const px = x + Math.cos(angle) * r, py = y + Math.sin(angle) * r * 0.7;
    const back = angle - (dark ? 0.35 : -0.35);
    ctx.globalAlpha = fade;
    ctx.fillStyle = i % 2 ? rim : mid;
    taper(pen, x + Math.cos(back) * (r + 6), y + Math.sin(back) * (r + 6) * 0.7, px, py, 1, 2);
    ctx.fillStyle = dark ? core : "rgb(255,255,255)";
    pen.dot(px, py, 2);
  }
  // A sphere of the skill's power growing in the hands, and a flash when it is full.
  const grow = easeOut(t / 0.75) * (1 - clamp01((t - 0.85) / 0.15));
  if (grow > 0.05) {
    ctx.globalAlpha = 1;
    ctx.fillStyle = rim;
    disc(pen, x, y, 2 + 4 * grow, 2 + 4 * grow);
    ctx.fillStyle = dark ? core : mid;
    disc(pen, x, y, 1 + 3 * grow, 1 + 3 * grow);
    ctx.fillStyle = dark ? mid : "rgb(255,255,255)";
    pen.dot(x - 1, y - 1, Math.max(1, Math.round(2 * grow)));
  }
  if (t > 0.72) {
    const k = (t - 0.72) / 0.28;
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = step(1 - k);
    ctx.fillStyle = rim;
    pen.star(x, y, 4 + 12 * k, 2);
    pen.ring(x, y, 3 + 14 * k, (3 + 14 * k) * 0.6);
  }
  ctx.globalAlpha = 1;
};

/** On an enemy hit at (x, y), its middle: `t` from 0 to 1 over IMPACT_MS. */
export const drawImpact = (ctx: CanvasRenderingContext2D, pen: Pen, kind: SkillKind, refine: number, x: number, y: number, t: number, seed: number): void => {
  if (kind === "dark") drawDarkImpact(ctx, pen, refine, x, y, t, seed);
  else drawWaveImpact(ctx, pen, refine, x, y, t, seed);
};

/** How dark 암흑 makes the screen `ms` after its hit: deepest as it bursts. */
export const darkDim = (ms: number): number => Math.max(0, 1 - Math.abs(ms - 200) / 150);

const drawDarkImpact = (ctx: CanvasRenderingContext2D, pen: Pen, refine: number, x: number, y: number, t: number, seed: number): void => {
  const { core, mid, rim } = skillColours("dark", refine);
  const ms = t * IMPACT_MS;
  ctx.globalCompositeOperation = "source-over";
  // 0-260 ms: a rift tears open through the enemy, top to bottom, glowing at its edges, then closes.
  if (ms < 260) {
    const open = easeOut(ms / 100), close = 1 - clamp01((ms - 160) / 100);
    const half = 30 * open;
    for (let k = -half; k <= half; k++) {
      const jag = Math.round(noise(seed * 31 + Math.round(k / 3)) * 2.5);
      const edge = 1 - Math.abs(k) / Math.max(half, 1);
      const width = Math.max(1, Math.round((1 + 5 * edge) * close));
      const left = x + jag - width / 2;
      ctx.globalAlpha = 1;
      ctx.fillStyle = rim;
      pen.dot(left - 1, y + k, 1);
      pen.dot(left + width, y + k, 1);
      ctx.fillStyle = core;
      for (let w = 0; w < width; w++) pen.dot(left + w, y + k, 1);
      if (edge > 0.5 && width > 2) {
        ctx.fillStyle = mid;
        pen.dot(left + Math.floor(width / 2), y + k, 1);
      }
    }
    // Splinters of light thrown off the tear.
    ctx.globalCompositeOperation = "lighter";
    for (let i = 0; i < 6; i++) {
      const side = i % 2 ? 1 : -1, d = 4 + 16 * easeOut(ms / 260);
      ctx.globalAlpha = step(close);
      ctx.fillStyle = rim;
      pen.dot(x + side * d * (0.6 + 0.4 * Math.abs(noise(seed + i))), y + noise(seed * 7 + i) * 24, 1);
    }
    ctx.globalCompositeOperation = "source-over";
  }
  // 50-200 ms: the darkness around is sucked into the rift.
  if (ms > 50 && ms < 200) {
    const k = (ms - 50) / 150;
    for (let i = 0; i < 22; i++) {
      const angle = seed + i * 0.2856;
      const r = (24 + 16 * Math.abs(noise(seed + i))) * (1 - easeOut(k));
      const px = x + Math.cos(angle) * r, py = y + Math.sin(angle) * r * 0.75;
      ctx.globalAlpha = 1;
      ctx.fillStyle = i % 3 === 0 ? rim : i % 2 ? core : mid;
      taper(pen, px + Math.cos(angle) * 5, py + Math.sin(angle) * 4, px, py, 1, 2);
    }
  }
  if (ms < 190) return;
  // From 190 ms: the darkness bursts out of the enemy.
  const k = (ms - 190) / (IMPACT_MS - 190);
  const out = easeOut(k * 1.3);
  const fade = step(1 - k);
  // A sphere of darkness swelling and breaking up, rimmed in the stone's colour.
  const r = 6 + 26 * out;
  ctx.globalAlpha = fade;
  ctx.fillStyle = core;
  disc(pen, x, y, r * (1 - k * 0.5), r * 0.62 * (1 - k * 0.5), k > 0.35);
  ctx.fillStyle = mid;
  pen.ring(x, y, r, r * 0.62);
  ctx.fillStyle = rim;
  pen.ring(x, y, r + 1, r * 0.62 + 1);
  if (k < 0.6) pen.ring(x, y, r + 3, r * 0.62 + 2);
  // Thick jagged shards, black with rims and sharp bright tips.
  for (let i = 0; i < 7; i++) {
    const angle = seed * 0.7 + i * 0.8976 + noise(seed + i * 7) * 0.3;
    const length = (22 + 14 * Math.abs(noise(seed * 3 + i))) * out;
    const bend = noise(seed + i * 13) * 0.3;
    const mx = x + Math.cos(angle + bend) * length * 0.55, my = y + Math.sin(angle + bend) * length * 0.55 * 0.7;
    const ex = x + Math.cos(angle) * length, ey = y + Math.sin(angle) * length * 0.7;
    ctx.globalAlpha = fade;
    ctx.fillStyle = rim;
    taper(pen, x, y, mx, my, 6, 4);
    taper(pen, mx, my, ex, ey, 4, 1);
    ctx.fillStyle = core;
    taper(pen, x, y, mx, my, 4, 2);
    taper(pen, mx, my, ex, ey, 2, 1);
    if (k < 0.55) {
      ctx.fillStyle = "rgb(255,255,255)";
      pen.dot(ex, ey, 1);
    }
  }
  // The first instant: a burst of the stone's light from the middle.
  if (k < 0.22) {
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = step(1 - k / 0.22);
    ctx.fillStyle = rim;
    pen.star(x, y, 10 + 30 * k, 3);
    disc(pen, x, y, 4 * (1 - k / 0.22), 3 * (1 - k / 0.22));
    ctx.globalCompositeOperation = "source-over";
  }
  // Embers of darkness drifting up.
  for (let i = 0; i < 12; i++) {
    const angle = seed + i * 0.5236;
    const r2 = 10 + 22 * out * (0.6 + 0.4 * Math.abs(noise(seed * 9 + i)));
    ctx.globalAlpha = step((1 - k) * 0.95);
    ctx.fillStyle = i % 3 === 0 ? rim : i % 2 ? mid : core;
    pen.dot(x + Math.cos(angle) * r2, y + Math.sin(angle) * r2 * 0.6 - 18 * k * k, i % 3 === 0 ? 1 : 2);
  }
  ctx.globalAlpha = 1;
};

/** How bright 파동 makes the screen `ms` after its hit: a flash as the light bursts. */
export const waveFlash = (ms: number): number => Math.max(0, 1 - Math.abs(ms - 200) / 110);

const drawWaveImpact = (ctx: CanvasRenderingContext2D, pen: Pen, refine: number, x: number, y: number, t: number, seed: number): void => {
  const { core, mid, rim } = skillColours("wave", refine);
  const ms = t * IMPACT_MS;
  ctx.globalCompositeOperation = "lighter";
  // 0-200 ms: the flow of light. Thick streams wind in onto the enemy from all round, and a ring of light closes on it.
  if (ms < 210) {
    const k = ms / 200;
    for (let i = 0; i < 8; i++) {
      const angle = seed + i * 0.7854 + (1 - k) * 1.2;
      const head = 46 * (1 - easeOut(k)) + 2;
      const back = angle + 0.45;
      const tx = x + Math.cos(back) * (head + 18), ty = y + Math.sin(back) * (head + 18) * 0.7;
      const hx = x + Math.cos(angle) * head, hy = y + Math.sin(angle) * head * 0.7;
      ctx.globalAlpha = 1;
      ctx.fillStyle = rim;
      taper(pen, tx, ty, hx, hy, 1, 5);
      ctx.fillStyle = mid;
      taper(pen, (tx + hx * 2) / 3, (ty + hy * 2) / 3, hx, hy, 1, 3);
      ctx.fillStyle = core;
      pen.dot(hx, hy, 3);
    }
    const closing = 40 * (1 - easeOut(k)) + 4;
    ctx.fillStyle = rim;
    pen.ring(x, y, closing + 1, (closing + 1) * 0.6);
    ctx.fillStyle = mid;
    pen.ring(x, y, closing, closing * 0.6);
    // The light gathering in the middle into a ball.
    ctx.fillStyle = rim;
    disc(pen, x, y, 2 + 6 * k, 2 + 5 * k);
    ctx.fillStyle = mid;
    disc(pen, x, y, 1 + 4 * k, 1 + 3 * k);
    ctx.fillStyle = core;
    disc(pen, x, y, 1 + 2 * k, 1 + 2 * k);
  }
  if (ms < 190) return;
  // From 190 ms: the gathered light bursts out of the enemy.
  const k = (ms - 190) / (IMPACT_MS - 190);
  const out = easeOut(k * 1.3);
  const fade = step(1 - k);
  // A sphere of light swelling and thinning out, white at its heart, rimmed in the stone's colour.
  const r = 7 + 22 * out;
  ctx.globalAlpha = fade;
  ctx.fillStyle = rim;
  disc(pen, x, y, r, r * 0.62, k > 0.15);
  ctx.fillStyle = mid;
  disc(pen, x, y, r * 0.7 * (1 - k * 0.6), r * 0.43 * (1 - k * 0.6), k > 0.3);
  ctx.fillStyle = core;
  if (k < 0.55) disc(pen, x, y, r * 0.4 * (1 - k / 0.55), r * 0.25 * (1 - k / 0.55));
  ctx.fillStyle = core;
  pen.ring(x, y, r + 1, r * 0.62 + 1);
  if (k < 0.6) {
    ctx.fillStyle = rim;
    pen.ring(x, y, r + 3, r * 0.62 + 2);
  }
  // Thick rays of light, long and short by turns, white down their middles, sharp tips.
  for (let i = 0; i < 8; i++) {
    const angle = seed * 0.5 + i * 0.7854;
    const length = (i % 2 ? 20 : 34) * out * (1 - 0.35 * k);
    const ex = x + Math.cos(angle) * length, ey = y + Math.sin(angle) * length * 0.7;
    ctx.globalAlpha = fade;
    ctx.fillStyle = rim;
    taper(pen, x, y, ex, ey, i % 2 ? 4 : 6, 1);
    ctx.fillStyle = mid;
    taper(pen, x, y, ex, ey, i % 2 ? 2 : 4, 1);
    ctx.fillStyle = core;
    taper(pen, x, y, (x + ex) / 2, (y + ey) / 2, 2, 1);
    if (k < 0.5) pen.dot(ex, ey, 1);
  }
  // The first instant: a long cross of light through the enemy.
  if (k < 0.3) {
    const c = 1 - k / 0.3;
    ctx.globalAlpha = step(c);
    ctx.fillStyle = core;
    taper(pen, x - 44 * c, y, x, y, 1, 4);
    taper(pen, x + 44 * c, y, x, y, 1, 4);
    taper(pen, x, y - 34 * c, x, y, 1, 4);
    taper(pen, x, y + 24 * c, x, y, 1, 4);
  }
  // Two waves of light spreading out behind the burst, two pixels thick.
  for (let w = 0; w < 2; w++) {
    const kk = (k - 0.1 - w * 0.15) / (0.9 - w * 0.15);
    if (kk <= 0 || kk >= 1) continue;
    const rr = 10 + 36 * easeOut(kk);
    ctx.globalAlpha = step((1 - kk) * (1 - w * 0.2));
    ctx.fillStyle = w ? rim : mid;
    pen.ring(x, y, rr, rr * 0.6);
    pen.ring(x, y, rr - 1.5, (rr - 1.5) * 0.6);
  }
  // Sparks thrown up and out, twinkling, some as small crosses.
  for (let i = 0; i < 16; i++) {
    const angle = seed + i * 0.3927;
    const speed = 20 + 18 * Math.abs(noise(seed * 5 + i));
    const d = speed * easeOut(k);
    const px = x + Math.cos(angle) * d, py = y + Math.sin(angle) * d * 0.6 - 16 * k + 14 * k * k;
    if ((Math.floor(ms / 50) + i) % 4 === 0) continue;
    ctx.globalAlpha = step(1 - k);
    ctx.fillStyle = i % 3 ? mid : core;
    if (i % 4 === 1 && k < 0.6) pen.star(px, py, 2, 1);
    else pen.dot(px, py, 1);
  }
  ctx.globalAlpha = 1;
};
