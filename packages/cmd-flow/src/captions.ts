import { writeFileSync } from "node:fs";

/**
 * Captions of a `<video>`: one cue per step, with the step's description,
 * timed from when the recording started. Written as SubRip (.srt) next to the
 * video, so a player, ffmpeg or a post-production tool can lay the talk track
 * over the recording without knowing anything about flows.
 */

export interface CaptionCue {
  startMs: number;
  endMs: number;
  text: string;
}

/** Collects one cue per step while a recording runs. */
export class CaptionTrack {
  readonly cues: CaptionCue[] = [];
  private readonly t0: number;

  constructor(private readonly now: () => number = Date.now) {
    this.t0 = now();
  }

  /** Runs `step` and records its time as a cue; a step without text gets none. */
  async time<T>(text: string | undefined, step: () => Promise<T>): Promise<T> {
    const startMs = this.now() - this.t0;
    try {
      return await step();
    } finally {
      const label = text?.trim();
      if (label) this.cues.push({ startMs, endMs: Math.max(startMs + 1, this.now() - this.t0), text: label });
    }
  }
}

function srtTime(ms: number): string {
  const t = Math.max(0, Math.round(ms));
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(Math.floor(t / 3_600_000))}:${pad(Math.floor(t / 60_000) % 60)}:${pad(Math.floor(t / 1000) % 60)},${pad(t % 1000, 3)}`;
}

export function toSrt(cues: CaptionCue[]): string {
  return cues
    .map((c, i) => `${i + 1}\n${srtTime(c.startMs)} --> ${srtTime(c.endMs)}\n${c.text.replace(/\s*\n\s*/g, " ")}\n`)
    .join("\n");
}

/** The .srt beside `videoPath`; undefined when there is nothing to caption. */
export function writeCaptions(videoPath: string, cues: CaptionCue[]): string | undefined {
  if (cues.length === 0) return undefined;
  const target = videoPath.replace(/\.[^./\\]+$/, "") + ".srt";
  writeFileSync(target, toSrt(cues));
  return target;
}
