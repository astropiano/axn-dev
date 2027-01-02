import { describe, expect, it } from "vitest";
import { recastSettings, voiceKey, voiceoverOf } from "./settings.js";

describe("settings", () => {
  it("defaults: manual render, no voiceover, 1080p mp4", () => {
    const s = recastSettings({});
    expect(s.render).toBe("manual");
    expect(s.voiceover.provider).toBe("none");
    expect(s.resolution).toBe("1080p");
    expect(s.format).toBe("mp4");
    expect(s.embedSubtitles).toBe(true);
    expect(s.speedIdle).toBe(1);
  });

  it("resolves nested dotted keys into typed values", () => {
    const s = recastSettings({
      render: "after-flow",
      output: "dist/{flow}/{video}.mp4",
      voiceover: { provider: "openai", voice: "nova", speed: 1.1, normalize: false },
      speed: { idle: 3 },
      "render-options": { resolution: "720p", burnSubtitles: true },
      urlBar: true,
    });
    expect(s.render).toBe("after-flow");
    expect(s.voiceover).toMatchObject({ provider: "openai", voice: "nova", speed: 1.1, normalize: false });
    expect(s.speedIdle).toBe(3);
    expect(s.resolution).toBe("720p");
    expect(s.burnSubtitles).toBe(true);
    expect(s.urlBar).toBe(true);
  });

  it("voiceoverOf reads only the voiceover subtree", () => {
    const v = voiceoverOf({ voiceover: { provider: "elevenlabs", voice: "alice" }, render: "after-flow" });
    expect(v.provider).toBe("elevenlabs");
    expect(v.voice).toBe("alice");
  });

  it("voiceKey groups by the speaker's identity", () => {
    const a = voiceoverOf({ voiceover: { provider: "openai", voice: "nova" } });
    const b = voiceoverOf({ voiceover: { provider: "openai", voice: "nova" } });
    const c = voiceoverOf({ voiceover: { provider: "openai", voice: "onyx" } });
    expect(voiceKey(a)).toBe(voiceKey(b));
    expect(voiceKey(a)).not.toBe(voiceKey(c));
  });
});
