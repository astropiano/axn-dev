import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandOutputTemplate, stageDirFor, videosInDir } from "./render.js";

describe("videosInDir", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "recast-test-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("pairs name.zip with name.webm and name.srt", () => {
    writeFileSync(join(dir, "demo.zip"), "z");
    writeFileSync(join(dir, "demo.webm"), "v");
    writeFileSync(join(dir, "demo.srt"), "1\n00:00:00,000 --> 00:00:01,000\nhi\n");
    writeFileSync(join(dir, "lonely.zip"), "z"); // no .webm → not a video
    writeFileSync(join(dir, "other.webm"), "v"); // no .zip → ignored
    const jobs = videosInDir(dir);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ name: "demo", video: join(dir, "demo.webm"), captions: join(dir, "demo.srt") });
  });
});

describe("stageDirFor", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "recast-test-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("stages trace.zip + video.webm names recast's parser expects", () => {
    const trace = join(dir, "walk.zip");
    const video = join(dir, "walk.webm");
    writeFileSync(trace, "z");
    writeFileSync(video, "v");
    const { dir: stage, cleanup } = stageDirFor({ name: "walk", trace, video, narrate: [] });
    try {
      expect(existsSync(join(stage, "trace.zip"))).toBe(true);
      expect(readFileSync(join(stage, "video.webm"), "utf8")).toBe("v");
    } finally {
      cleanup();
    }
    expect(existsSync(stage)).toBe(false);
  });
});

describe("expandOutputTemplate", () => {
  it("fills {flow} {video} {scenario} {date}", () => {
    const out = expandOutputTemplate("dist/{flow}/{video}-{scenario}.mp4", {
      name: "walk",
      trace: "/x/walk.zip",
      narrate: [],
      flowName: "demo",
      scenario: "local",
    });
    expect(out).toMatch(/dist\/demo\/walk-local\.mp4$/);
  });

  it("falls back to defaults for unset placeholders", () => {
    const out = expandOutputTemplate("{flow}/{video}.mp4", { name: "w", trace: "/x/w.zip", narrate: [] });
    expect(out).toMatch(/flow\/w\.mp4$/);
  });
});
