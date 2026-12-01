/**
 * Pointer motion for browser adapters: how the mouse travels to its next
 * target. A browser driver teleports the pointer, which a recorded video shows
 * as clicks appearing from nowhere; "human" motion instead travels the way a
 * hand does — it accelerates, cruises, decelerates and settles on the target.
 *
 * The engine decides the motion (see FlowAdapterContext.pointer); adapters own
 * the page, so they replay the samples with their own mouse.
 */

export interface PointerPoint {
  x: number;
  y: number;
}

/** A point the pointer should be at, `atMs` after the move began. */
export interface PointerSample extends PointerPoint {
  atMs: number;
}

/** `instant`: jump to the target (fast runs). `human`: travel like a hand (recordings). */
export type PointerMotion = "instant" | "human";

export const POINTER_MOTIONS: readonly PointerMotion[] = ["instant", "human"];

/** How long a hand takes to reach a target `distance` px away — Fitts' law with a
 * ~40 px target, clamped so a long move stays watchable and a short one visible. */
export function pointerTravelMs(distance: number): number {
  const ms = 280 + 130 * Math.log2(distance / 40 + 1);
  return Math.round(Math.min(1_100, Math.max(280, ms)));
}

/** Share of the travel time spent speeding up, and again slowing down. */
const RAMP = 0.3;

/**
 * Fraction of the distance covered at time fraction `t`: speed rises smoothly
 * from zero over the first 30 %, holds steady, and falls smoothly back to zero
 * over the last 30 % — accelerate, cruise, slow down, arrive. The speed profile
 * is a cosine-ramped trapezoid, so it starts and ends without a jerk.
 */
export function travelProgress(t: number): number {
  const u = Math.min(1, Math.max(0, t));
  const vmax = 1 / (1 - RAMP);
  const ramp = (x: number) => vmax * (x / 2 - (RAMP / (2 * Math.PI)) * Math.sin((Math.PI * x) / RAMP));
  if (u <= RAMP) return ramp(u);
  if (u >= 1 - RAMP) return 1 - ramp(1 - u);
  return vmax * (RAMP / 2 + (u - RAMP));
}

/**
 * The samples of a hand-like move from `from` to `to`, one per `stepMs`
 * (60 fps by default), ending exactly on `to`. The path bows slightly to one
 * side, as a wrist pivoting does; the bow depends only on the two points, so a
 * re-run records the same video.
 */
export function humanPointerPath(from: PointerPoint, to: PointerPoint, stepMs = 16): PointerSample[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 2) return [{ ...to, atMs: 0 }];
  const duration = pointerTravelMs(distance);
  // Control point of a quadratic curve: off the straight line by up to 8 % of
  // the distance, on the side the point coordinates pick.
  const side = (Math.round(from.x + from.y + to.x + to.y) & 1) === 0 ? 1 : -1;
  const bow = Math.min(60, distance * 0.08) * side;
  const cx = from.x + dx / 2 - (dy / distance) * bow;
  const cy = from.y + dy / 2 + (dx / distance) * bow;
  const steps = Math.max(2, Math.round(duration / stepMs));
  const samples: PointerSample[] = [];
  for (let i = 1; i <= steps; i++) {
    const s = travelProgress(i / steps);
    const a = (1 - s) * (1 - s);
    const b = 2 * (1 - s) * s;
    const c = s * s;
    samples.push({
      x: i === steps ? to.x : a * from.x + b * cx + c * to.x,
      y: i === steps ? to.y : a * from.y + b * cy + c * to.y,
      atMs: Math.round((i * duration) / steps),
    });
  }
  return samples;
}

/** The samples for `motion`: a single jump, or a hand-like path. */
export function pointerPath(motion: PointerMotion, from: PointerPoint, to: PointerPoint): PointerSample[] {
  return motion === "human" ? humanPointerPath(from, to) : [{ ...to, atMs: 0 }];
}

/**
 * Browser-side source of `(x, y, pressed) => void` that draws a visible cursor
 * at page coordinates. Screencasts and recordVideo never show the OS cursor, so
 * without it a human move is invisible except for hover effects. Evaluate it in
 * the top frame on each sample: it creates its element on first use and after
 * a navigation, and sits above iframes because page coordinates span them.
 */
export const CURSOR_OVERLAY_SCRIPT = `(([x, y, pressed]) => {
  const id = "__axn-dev-cursor";
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement("div");
    el.id = id;
    el.setAttribute("aria-hidden", "true");
    el.style.cssText = "position:fixed;left:0;top:0;width:22px;height:22px;z-index:2147483647;" +
      "pointer-events:none;transition:transform 90ms ease-out;transform-origin:2px 2px;";
    el.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M2 2 L2 18 L6.5 13.8 L9.6 20.5 ' +
      'L12.4 19.2 L9.4 12.6 L15.5 12.4 Z" fill="#111" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    (document.body || document.documentElement).appendChild(el);
  }
  el.style.left = x + "px";
  el.style.top = y + "px";
  el.style.transform = pressed ? "scale(0.82)" : "scale(1)";
})`;
