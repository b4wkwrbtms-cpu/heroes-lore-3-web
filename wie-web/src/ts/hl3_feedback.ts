import type { CheatApi } from "./backend";
import { Hl3HitTracker } from "./hl3_hits";
import { loadGamePreference, storeGamePreference } from "./game_preferences";
import { pixelPen } from "./pixel_fx";
import { drawArmour, hasAura } from "./hl3_armour_aura";
import { type ArmourPieces, armourPieces } from "./hl3_refine_glow";
import { CAST_MS, darkDim, waveFlash, drawCast, drawImpact, HITS_MS, Hl3SkillWatch, IMPACT_MS, type SkillCast, type SkillKind } from "./hl3_skill_fx";

const PREF = "wie_hl3_hit_effects";
/** The sprite the camera follows: the hero (its map position, s16 at +0x10/0x12, is where its feet are). */
const FOLLOWED = 0x01503ab0 + 0x9ba8;
const LIFETIME = 360;
const MAX_HITS = 12;
/** A hit nudges the picture: SHAKE game pixels at first, gone after SHAKE_MS. */
const SHAKE = 1.5;
const SHAKE_MS = 110;
/** A skill's hit shakes harder and longer. */
const SKILL_SHAKE = 3;
const SKILL_SHAKE_MS = 200;
/** How dark the screen gets as 암흑 bursts. */
const DIM = 0.4;
/** How bright the screen gets as 파동 bursts. */
const FLASH = 0.3;

/**
 * Local, short-lived accents on actual hits, in squares on the game's pixel grid like the 영웅서기5 player's. The
 * original game image and combat timing are untouched.
 */
export class Hl3Feedback {
  private readonly tracker = new Hl3HitTracker();
  private readonly canvas = document.createElement("canvas");
  private readonly context: CanvasRenderingContext2D | null;
  private readonly observer: ResizeObserver;
  private readonly abort = new AbortController();
  private readonly reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  private readonly setting = document.getElementById("hit-effects-setting");
  private readonly select = document.getElementById("hit-effects") as HTMLSelectElement | null;
  private readonly hits = Array.from({ length: MAX_HITS }, () => ({ x: 0, y: 0, born: -Infinity, angle: 0 }));
  private next = 0;
  private shakeFrom = -Infinity;
  private shakeSize = SHAKE;
  private shakeMs = SHAKE_MS;
  /** The soulmaster's 암흑 and 파동 (see hl3_skill_fx.ts): casts, hits and the last cast. */
  private readonly skills = new Hl3SkillWatch();
  private casts: { cast: SkillCast; born: number; seed: number }[] = [];
  private impacts: { kind: SkillKind; refine: number; x: number; y: number; born: number; seed: number }[] = [];
  private lastCast: { cast: SkillCast; at: number } | undefined;
  /** The hero's feet and its armour pieces' refinements, for their lights (see hl3_armour_aura.ts). */
  private readonly hero = { x: 0, y: 0, walking: false };
  private armour: ArmourPieces | undefined;
  private seed = 1;
  private enabled = true;
  private disposed = false;
  private frame: number | undefined;
  private cssWidth = 0;
  private cssHeight = 0;
  private scaleX = 1;
  private scaleY = 1;
  private left = 0;
  private top = 0;

  constructor(private readonly game: HTMLCanvasElement, appId: string) {
    this.canvas.id = "hit-effects-canvas";
    this.canvas.hidden = true;
    // Drawn on the game's own pixel grid, one canvas pixel to a game pixel, and enlarged like the game.
    this.canvas.style.imageRendering = "pixelated";
    this.canvas.setAttribute("aria-hidden", "true");
    game.parentElement!.append(this.canvas);
    this.context = this.canvas.getContext("2d");
    this.enabled = loadGamePreference(appId, "hit_effects", "on", PREF) !== "off";
    if (this.setting) this.setting.hidden = false;
    if (this.select) {
      this.select.value = this.enabled ? "on" : "off";
      this.select.addEventListener("change", () => {
        this.enabled = this.select!.value !== "off";
        storeGamePreference(appId, "hit_effects", this.enabled ? "on" : "off");
        this.clear();
      }, { signal: this.abort.signal });
    }
    this.observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        this.cssWidth = entry.contentRect.width;
        this.cssHeight = entry.contentRect.height;
      }
      this.fit();
    });
    this.observer.observe(game.parentElement!);
    document.getElementById("screen-fit")?.addEventListener("change", () => this.fit(), { signal: this.abort.signal });
    document.addEventListener("visibilitychange", () => this.clear(), { signal: this.abort.signal });
    this.reduced.addEventListener("change", () => this.clear(), { signal: this.abort.signal });
  }

  private fit(): void {
    // The effects are squares of whole game pixels, so a canvas with one pixel per game pixel draws them exactly;
    // one at the phone's resolution was ten times the pixels to clear and blend on every frame of a hit.
    const sx = this.cssWidth / this.game.width, sy = this.cssHeight / this.game.height;
    const contain = document.documentElement.dataset.screenFit !== "fill";
    const unitX = Math.max(contain ? Math.min(sx, sy) : sx, 1e-3), unitY = Math.max(contain ? Math.min(sx, sy) : sy, 1e-3);
    this.canvas.width = Math.max(1, Math.round(this.cssWidth / unitX));
    this.canvas.height = Math.max(1, Math.round(this.cssHeight / unitY));
    this.scaleX = 1;
    this.scaleY = 1;
    this.left = Math.round((this.canvas.width - this.game.width) / 2);
    this.top = Math.round((this.canvas.height - this.game.height) / 2);
  }

  sample(api: CheatApi | undefined): void {
    if (this.disposed) return;
    if (!api || !this.context || !this.enabled || this.reduced.matches || document.hidden || document.querySelector("dialog[open]")) {
      this.clear();
      return;
    }
    try {
      if (!this.tracker.sample(api, this.addHit)) {
        this.clearEffects();
        return;
      }
      const read = (address: number, width = 4) => api.read(address, width, false);
      const sprite = read(FOLLOWED);
      this.armour = sprite >= 0x40000000 && sprite < 0x50000000 ? armourPieces(read) : undefined;
      if (this.armour && hasAura(this.armour)) {
        const x = (read(sprite + 0x10, 2) << 16) >> 16, y = (read(sprite + 0x12, 2) << 16) >> 16;
        this.hero.walking = x !== this.hero.x || y !== this.hero.y;
        this.hero.x = x;
        this.hero.y = y;
        this.start();
      }
      for (const cast of this.skills.sample(api)) {
        const now = performance.now();
        this.casts.push({ cast, born: now, seed: this.seed++ });
        this.lastCast = { cast, at: now };
        this.start();
      }
    } catch {
      // A map/load can invalidate pointers. A presentation enhancement must never interrupt the game.
      this.clear();
    }
  }

  private readonly addHit = (x: number, y: number): void => {
    const hit = this.hits[this.next];
    hit.x = x;
    hit.y = y;
    hit.born = performance.now();
    hit.angle = this.next * 2.399963;
    this.next = (this.next + 1) % MAX_HITS;
    this.shakeFrom = hit.born;
    this.shakeSize = SHAKE;
    this.shakeMs = SHAKE_MS;
    // A hit soon after 암흑 or 파동 is the skill's: its impact, once per enemy however many times it hits.
    const last = this.lastCast;
    if (last && hit.born - last.at < HITS_MS
      && !this.impacts.some(impact => impact.kind === last.cast.kind && Math.abs(impact.x - x) < 10 && Math.abs(impact.y - y) < 10)) {
      this.impacts.push({ kind: last.cast.kind, refine: last.cast.refine, x, y, born: hit.born, seed: this.seed++ });
      this.shakeSize = SKILL_SHAKE;
      this.shakeMs = SKILL_SHAKE_MS;
    }
    this.start();
  };

  private start(): void {
    this.canvas.hidden = false;
    if (this.frame === undefined) this.frame = requestAnimationFrame(this.draw);
  }

  private readonly draw = (now: number): void => {
    this.frame = undefined;
    const ctx = this.context;
    if (!ctx || this.disposed) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.save();
    ctx.setTransform(this.scaleX, 0, 0, this.scaleY, this.left, this.top);
    const view = this.tracker.view;
    ctx.beginPath();
    ctx.rect(0, 0, view.width, view.height - 28); // Keep the original quick slots and HP/SP bars clear.
    ctx.clip();
    const pen = pixelPen(ctx, view.x, view.y);
    const { line, ring, star } = pen;
    let active = false;
    // Refined armour's lights about the hero, under everything else.
    if (this.armour && hasAura(this.armour)) {
      drawArmour(ctx, pen, this.hero, this.armour, now);
      active = true;
    }
    // The soulmaster's skills: the screen dims as 암흑 bursts and flashes as 파동 does, then the casts and impacts.
    this.casts = this.casts.filter(({ born }) => now - born < CAST_MS);
    this.impacts = this.impacts.filter(({ born }) => now - born < IMPACT_MS);
    const dim = Math.max(0, ...this.impacts.filter(({ kind }) => kind === "dark")
      .map(({ born }) => darkDim(now - born)));
    if (dim > 0) {
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = Math.ceil(dim * 4) / 4 * DIM;
      ctx.fillStyle = "rgb(6,0,14)";
      ctx.fillRect(0, 0, view.width, view.height);
    }
    const flash = Math.max(0, ...this.impacts.filter(({ kind }) => kind === "wave")
      .map(({ born }) => waveFlash(now - born)));
    if (flash > 0) {
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = Math.ceil(flash * 4) / 4 * FLASH;
      ctx.fillStyle = "rgb(120,150,170)";
      ctx.fillRect(0, 0, view.width, view.height);
    }
    for (const { cast, born, seed } of this.casts) drawCast(ctx, pen, cast, (now - born) / CAST_MS, seed);
    for (const { kind, refine, x, y, born, seed } of this.impacts) drawImpact(ctx, pen, kind, refine, x, y, (now - born) / IMPACT_MS, seed);
    active = active || this.casts.length > 0 || this.impacts.length > 0;
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "lighter";
    for (const hit of this.hits) {
      const t = Math.max(0, (now - hit.born) / LIFETIME);
      if (t >= 1) continue;
      active = true;
      const { x, y } = hit;
      const ease = 1 - (1 - t) ** 3;
      const alpha = (1 - t) ** 2;
      ctx.globalAlpha = alpha * 0.85;
      ctx.fillStyle = "#ffd58b";
      ring(x, y, 3 + ease * 12, 2 + ease * 8);
      ctx.fillStyle = "#fff1cf";
      for (let i = 0; i < 6; i++) {
        const angle = hit.angle + i * Math.PI / 3;
        const distance = 3 + ease * (12 + (i % 2) * 6);
        const tail = distance - 3 * (1 - t);
        line(x + Math.cos(angle) * tail, y + Math.sin(angle) * tail * 0.75 + t * t * 4,
          x + Math.cos(angle) * distance, y + Math.sin(angle) * distance * 0.75 + t * t * 4, 1);
      }
      if (t < 0.32) {
        const flash = 1 - t / 0.32;
        ctx.globalAlpha = flash * 0.9;
        ctx.fillStyle = "#fff9e9";
        star(x, y, 3 + 5 * flash, 0);
      }
    }
    ctx.restore();
    active = this.shake(now) || active;
    // The layer stays on, cleared: showing and hiding a screen-sized layer on every hit costs the phone a new layer.
    if (active) this.frame = requestAnimationFrame(this.draw);
  };

  /**
   * Moves the whole screen (game, upscaled picture and these effects) back and forth by a pixel or two right after a
   * hit. Only the composited position changes, nothing is drawn again. True while it is still moving.
   */
  private shake(now: number): boolean {
    const screen = this.game.parentElement!;
    const t = (now - this.shakeFrom) / this.shakeMs;
    if (!(t < 1)) {
      screen.style.translate = "";
      return false;
    }
    const pixel = this.cssWidth / this.canvas.width;
    const size = this.shakeSize * pixel * (1 - t) ** 2;
    const side = Math.floor((now - this.shakeFrom) / 28) % 2 === 0 ? 1 : -1;
    screen.style.translate = `${(side * size).toFixed(2)}px ${(-side * size * 0.5).toFixed(2)}px`;
    return true;
  }

  private clearEffects(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    for (const hit of this.hits) hit.born = -Infinity;
    this.casts = [];
    this.impacts = [];
    this.lastCast = undefined;
    this.armour = undefined;
    this.shakeFrom = -Infinity;
    this.game.parentElement!.style.translate = "";
    if (!this.canvas.hidden && this.context) {
      this.context.setTransform(1, 0, 0, 1, 0, 0);
      this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this.canvas.hidden = true;
  }

  clear(): void {
    this.tracker.reset();
    this.clearEffects();
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
    this.observer.disconnect();
    this.abort.abort();
    this.canvas.remove();
    if (this.setting) this.setting.hidden = true;
  }
}
