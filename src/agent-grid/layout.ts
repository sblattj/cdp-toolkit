/**
 * Tile layout for the agent grid. Pure math, unit-tested in test/agent-grid.test.ts.
 *
 * The rule, from the issue (#26): the grid is anchored to the TOP-LEFT of the screen's visible
 * area. One tile may be up to half the screen wide. As more tiles appear they shrink to fit,
 * and the whole grid never grows past half the screen width or the full visible height.
 *
 * Coordinates are points with a top-left origin relative to the visible frame; the Swift
 * helper converts to AppKit's bottom-left space.
 */

export interface Screen {
  w: number;
  h: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayoutOptions {
  /** Tile width / image height. Browser viewports are wide; 16:10 is the default. */
  aspect?: number;
  /** Gap between tiles and from the screen edge, in points. */
  gap?: number;
  /** Caption strip height inside each tile, in points (counted in the tile's height). */
  caption?: number;
  /** Fraction of the screen width the grid may use. 0.5 per the issue. */
  maxWidthFraction?: number;
}

export const DEFAULTS = { aspect: 16 / 10, gap: 8, caption: 18, maxWidthFraction: 0.5 } as const;

/**
 * Lay out `n` tiles. Tries every column count from 1 to n and keeps the one whose tiles are
 * widest while the grid fits inside (maxWidthFraction x screen width) by (screen height).
 * Ties go to fewer columns (taller grid, closer to the left edge).
 */
export function layoutTiles(n: number, screen: Screen, opts: LayoutOptions = {}): Rect[] {
  if (!Number.isInteger(n) || n <= 0) return [];
  const aspect = opts.aspect ?? DEFAULTS.aspect;
  const gap = opts.gap ?? DEFAULTS.gap;
  const caption = opts.caption ?? DEFAULTS.caption;
  const frac = opts.maxWidthFraction ?? DEFAULTS.maxWidthFraction;
  const availW = Math.max(0, screen.w * frac - gap * 2);
  const availH = Math.max(0, screen.h - gap * 2);

  let best: { cols: number; rows: number; w: number } | undefined;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const wByWidth = (availW - gap * (cols - 1)) / cols;
    // tile height = w / aspect + caption, and rows of them plus gaps must fit availH
    const wByHeight = ((availH - gap * (rows - 1)) / rows - caption) * aspect;
    const w = Math.floor(Math.min(wByWidth, wByHeight));
    if (w <= 0) continue;
    if (!best || w > best.w) best = { cols, rows, w };
  }
  if (!best) return [];
  const h = Math.floor(best.w / aspect + caption);
  const out: Rect[] = [];
  for (let i = 0; i < n; i++) {
    const col = i % best.cols;
    const row = Math.floor(i / best.cols);
    out.push({ x: gap + col * (best.w + gap), y: gap + row * (h + gap), w: best.w, h });
  }
  return out;
}
