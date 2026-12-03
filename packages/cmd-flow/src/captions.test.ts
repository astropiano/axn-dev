import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CaptionTrack, toSrt, writeCaptions } from "./captions.js";

describe("captions", () => {
  it("formats SubRip cues with hours and comma milliseconds, one line each", () => {
    expect(
      toSrt([
        { startMs: 0, endMs: 1_250, text: "Log in" },
        { startMs: 3_723_004, endMs: 3_725_000, text: "two\nlines" },
      ]),
    ).toBe("1\n00:00:00,000 --> 00:00:01,250\nLog in\n\n2\n01:02:03,004 --> 01:02:05,000\ntwo lines\n");
  });

  it("times each step from the track's start, skips steps without text, and keeps a failing step's cue", async () => {
    let now = 1_000;
    const track = new CaptionTrack(() => now);
    await track.time("first", async () => { now += 500; });
    await track.time("  ", async () => { now += 100; });
    await expect(track.time("fails", async () => { now += 200; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(track.cues).toEqual([
      { startMs: 0, endMs: 500, text: "first" },
      { startMs: 600, endMs: 800, text: "fails" },
    ]);
  });

  it("writes the .srt beside the video, and nothing without cues", () => {
    const dir = mkdtempSync(join(tmpdir(), "axn-captions-"));
    const video = join(dir, "flip-image.webm");
    expect(writeCaptions(video, [])).toBeUndefined();
    expect(existsSync(join(dir, "flip-image.srt"))).toBe(false);
    const srt = writeCaptions(video, [{ startMs: 0, endMs: 10, text: "Flip it" }]);
    expect(srt).toBe(join(dir, "flip-image.srt"));
    expect(readFileSync(srt!, "utf-8")).toContain("Flip it");
  });
});
