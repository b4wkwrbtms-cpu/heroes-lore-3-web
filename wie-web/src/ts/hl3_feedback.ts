import type { CheatApi } from "./backend";
import { Hl3HitTracker } from "./hl3_hits";
import { loadGamePreference, storeGamePreference } from "./game_preferences";
import { pixelPen } from "./pixel_fx";

const PREF = "wie_hl3_hit_effects";
const LIFETIME = 360;
const MAX_HITS = 12;
/** hd: a hit lasts a little longer, with this many sparks. */
const HD_LIFETIME = 450;
const SPARKS = 14;
/** A hit nudges the picture: SHAKE game pixels at first, gone after SHAKE_MS. */
const SHAKE = 1.5;
const SHAKE_MS = 110;

/**
 * Local, short-lived accents on actual hits, in squares on the game's pixel grid like the 영웅서기5 player's. The
 * original game image and combat timing are untouched. With `hd` (a computer), they are drawn at the screen's own
 * resolution instead: a soft flash of light, a shock ring and tapering sparks.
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
  private enabled = true;
  private disposed = false;
  private frame: number | undefined;
  private cssWidth = 0;
  private cssHeight = 0;
  private scaleX = 1;
  private scaleY = 1;
  private left = 0;
  private top = 0;
  /** CSS pixels per game pixel. */
  private unit = 1;

  constructor(private readonly game: HTMLCanvasElement, appId: string, private readonly hd = false) {
    this.canvas.id = "hit-effects-canvas";
    this.canvas.hidden = true;
    // Drawn on the game's own pixel grid, one canvas pixel to a game pixel, and enlarged like the game (or, hd, at
    // the screen's resolution).
    this.canvas.style.imageRendering = hd ? "auto" : "pixelated";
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
    this.unit = unitX;
    if (this.hd) {
      // At most twice the CSS size, like the upscaled picture.
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      this.canvas.width = Math.max(1, Math.round(this.cssWidth * ratio));
      this.canvas.height = Math.max(1, Math.round(this.cssHeight * ratio));
      this.scaleX = unitX * ratio;
      this.scaleY = unitY * ratio;
      this.left = (this.canvas.width - this.game.width * this.scaleX) / 2;
      this.top = (this.canvas.height - this.game.height * this.scaleY) / 2;
      return;
    }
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
      if (!this.tracker.sample(api, this.addHit)) this.clearEffects();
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
    this.canvas.hidden = false;
    if (this.frame === undefined) this.frame = requestAnimationFrame(this.draw);
  };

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
    ctx.globalCompositeOperation = "lighter";
    const { line, ring, star } = pixelPen(ctx, view.x, view.y);
    let active = false;
    for (const hit of this.hits) {
      if (this.hd) {
        active = this.drawLight(ctx, hit, now, view.x, view.y) || active;
        continue;
      }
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
   * One hit at the screen's resolution (in game pixels, smooth): a flash of light, a slash of light across the
   * target, a shock ring and sparks. True while it lasts.
   */
  private drawLight(ctx: CanvasRenderingContext2D, hit: { x: number; y: number; born: number; angle: number }, now: number,
    offsetX: number, offsetY: number): boolean {
    const t = Math.max(0, (now - hit.born) / HD_LIFETIME);
    if (t >= 1) return false;
    const x = hit.x + offsetX, y = hit.y + offsetY;
    const ease = 1 - (1 - t) ** 3, fade = 1 - t * t, late = (1 - t) ** 2;
    ctx.globalAlpha = 1;
    // A flash of light: white at its heart, warm at its edge.
    const radius = 9 + ease * 20;
    const flash = ctx.createRadialGradient(x, y, 0, x, y, radius);
    flash.addColorStop(0, `rgba(255, 255, 245, ${late})`);
    flash.addColorStop(0.25, `rgba(255, 226, 150, ${0.85 * late})`);
    flash.addColorStop(0.6, `rgba(255, 150, 60, ${0.4 * late})`);
    flash.addColorStop(1, "rgba(255, 110, 30, 0)");
    ctx.fillStyle = flash;
    ctx.beginPath();
    ctx.ellipse(x, y, radius, radius * 0.8, 0, 0, Math.PI * 2);
    ctx.fill();
    // A slash of light across the target, thinning out.
    if (t < 0.55) {
      const k = 1 - t / 0.55, half = 10 + 16 * ease, angle = hit.angle;
      const dx = Math.cos(angle) * half, dy = Math.sin(angle) * half * 0.6;
      const slash = ctx.createLinearGradient(x - dx, y - dy, x + dx, y + dy);
      slash.addColorStop(0, "rgba(255, 210, 140, 0)");
      slash.addColorStop(0.5, `rgba(255, 255, 255, ${k})`);
      slash.addColorStop(1, "rgba(255, 210, 140, 0)");
      ctx.fillStyle = slash;
      ctx.beginPath();
      ctx.ellipse(x, y, half, 0.5 + 1.6 * k, Math.atan2(dy, dx), 0, Math.PI * 2);
      ctx.fill();
    }
    // The ring and sparks glow (the blur is in screen pixels: about three game pixels).
    ctx.shadowColor = `rgba(255, 180, 80, ${0.9 * late})`;
    ctx.shadowBlur = 3 * this.scaleX;
    // A shock ring, flat like the ground, thinning as it spreads.
    const ring = 5 + ease * 22;
    ctx.strokeStyle = `rgba(255, 228, 170, ${0.85 * late})`;
    ctx.lineWidth = 0.4 + 1.8 * (1 - t);
    ctx.beginPath();
    ctx.ellipse(x, y, ring, ring * 0.7, 0, 0, Math.PI * 2);
    ctx.stroke();
    // Sparks: tapering streaks thrown out, falling a little.
    ctx.lineCap = "round";
    for (let i = 0; i < SPARKS; i++) {
      const angle = hit.angle * 1.7 + (i * Math.PI * 2) / SPARKS + (i % 3) * 0.23;
      const reach = 5 + ease * (16 + (i % 3) * 9);
      const tail = Math.max(2, reach - (7 + (i % 2) * 6) * (1 - t * 0.5));
      const drop = t * t * 9;
      const x0 = x + Math.cos(angle) * tail, y0 = y + Math.sin(angle) * tail * 0.75 + drop;
      const x1 = x + Math.cos(angle) * reach, y1 = y + Math.sin(angle) * reach * 0.75 + drop;
      const streak = ctx.createLinearGradient(x0, y0, x1, y1);
      streak.addColorStop(0, "rgba(255, 150, 50, 0)");
      streak.addColorStop(1, `rgba(255, 250, 225, ${fade})`);
      ctx.strokeStyle = streak;
      ctx.lineWidth = 0.6 + 1.1 * (1 - t);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
    ctx.shadowBlur = 0;
    return true;
  }

  /**
   * Moves the whole screen (game, upscaled picture and these effects) back and forth by a pixel or two right after a
   * hit. Only the composited position changes, nothing is drawn again. True while it is still moving.
   */
  private shake(now: number): boolean {
    const screen = this.game.parentElement!;
    const t = (now - this.shakeFrom) / SHAKE_MS;
    if (!(t < 1)) {
      screen.style.translate = "";
      return false;
    }
    const size = SHAKE * this.unit * (1 - t) ** 2;
    const side = Math.floor((now - this.shakeFrom) / 28) % 2 === 0 ? 1 : -1;
    screen.style.translate = `${(side * size).toFixed(2)}px ${(-side * size * 0.5).toFixed(2)}px`;
    return true;
  }

  private clearEffects(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    for (const hit of this.hits) hit.born = -Infinity;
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
