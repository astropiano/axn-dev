import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkSettings,
  clearStepExtensions,
  parseSetFlags,
  registerStepExtension,
  resolveSettings,
  schemaFor,
  settingsFromEnv,
  settingsSectionOf,
  stepExtension,
  stepExtensionPrefixOf,
  type StepExtension,
} from "./step-extension.js";

const ext: StepExtension = { kind: "observe" };
const spec = (name: string, prefix: string) => ({ name, prefix, load: async () => ext });

afterEach(() => {
  clearStepExtensions();
  vi.restoreAllMocks();
});

describe("step extension registry", () => {
  it("routes <prefix>-name to the extension that claims the prefix", async () => {
    registerStepExtension(spec("recast", "recast"));
    expect(stepExtensionPrefixOf("recast-narrate")).toBe("recast");
    expect(stepExtensionPrefixOf("recast")).toBeUndefined();
    expect(stepExtensionPrefixOf("other-narrate")).toBeUndefined();
    expect(await stepExtension("recast")).toBe(ext);
  });

  it.each([
    ["a reserved name", "zoom"],
    ["an engine element", "assert"],
    ["a malformed prefix", "Re-cast"],
  ])("refuses %s as prefix", (_why, prefix) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerStepExtension(spec("x", prefix));
    expect(stepExtensionPrefixOf(`${prefix}-a`)).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("keeps the first claim of a prefix and warns about the second", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerStepExtension(spec("first", "rc"));
    registerStepExtension(spec("second", "rc"));
    expect(warn.mock.calls[0][0]).toContain("already claimed by 'first'");
  });
});

describe("settings", () => {
  it("knows settings elements by their suffix", () => {
    expect(settingsSectionOf("recast-settings")).toBe("recast");
    expect(settingsSectionOf("settings")).toBeUndefined();
    expect(settingsSectionOf("recast-narrate")).toBeUndefined();
  });

  it("resolves --set over env over the nearest scope over config over defaults", () => {
    const resolved = resolveSettings({
      defaults: { voiceover: { voice: "alloy", model: "m0", speed: 1 } },
      config: { voiceover: { voice: "nova", model: "m1" }, output: "cfg.mp4" },
      scopes: [
        { "voiceover.voice": "flow-voice", "speed.idle": "3" }, // flow
        { "voiceover.voice": "video-voice" }, // video
        { "voiceover.voice": "step-voice", "voiceover.speed": "0.9" }, // step
      ],
      env: { voiceover: { model: "env-model" } },
      cli: { output: "cli.mp4" },
    });
    expect(resolved).toEqual({
      voiceover: { voice: "step-voice", model: "env-model", speed: "0.9" },
      speed: { idle: "3" },
      output: "cli.mp4",
    });
  });

  it("reads AXN_<SECTION>__<KEY> with nesting and the known spelling of a key", () => {
    const env = { AXN_RECAST__VOICEOVER__VOICE: "onyx", AXN_RECAST__RENDER__BURNSUBTITLES: "true", AXN_OTHER__X: "1" };
    expect(settingsFromEnv("recast", env, ["render.burnSubtitles"])).toEqual({
      voiceover: { voice: "onyx" },
      render: { burnSubtitles: "true" },
    });
  });

  it("parses --set per section and rejects a value without section and key", () => {
    expect(parseSetFlags(["recast.voiceover.voice=onyx", "recast.output=a=b.mp4"])).toEqual({
      recast: { voiceover: { voice: "onyx" }, output: "a=b.mp4" },
    });
    expect(() => parseSetFlags(["voice=onyx"])).toThrow(/<section>.<key>=<value>/);
  });

  it("reports every typo, wrong type, enum and scope problem of a scope in one pass", () => {
    const issues = checkSettings(
      { "voiceover.voise": "x", "render.resolution": "8k", "voiceover.speed": "fast", output: "a.mp4" },
      {
        "voiceover.voice": { type: "string" },
        "voiceover.speed": { type: "number" },
        "render.resolution": { enum: ["720p", "1080p"], scopes: ["flow", "container"] },
        output: { type: "string", scopes: ["flow", "container"] },
      },
      "step",
      "flow 'f' > step 2",
      "recast",
    );
    expect(issues.map((i) => i.message)).toEqual([
      "<recast-settings>: unknown setting 'voiceover.voise'",
      "<recast-settings>: 'render.resolution' cannot be set on a step",
      "<recast-settings>: 'render.resolution' must be one of 720p, 1080p, got '8k'",
      "<recast-settings>: 'voiceover.speed' must be a number, got 'fast'",
      "<recast-settings>: 'output' cannot be set on a step",
    ]);
    expect(issues.every((i) => i.severity === "error")).toBe(true);
  });

  it("leaves a ${VAR} value to run time", () => {
    expect(checkSettings({ "voiceover.speed": "${SPEED:-1}" }, { "voiceover.speed": { type: "number" } }, "flow", "w", "recast")).toEqual([]);
  });
});

describe("wildcard settings keys", () => {
  const schema = { "narrators.*.speed": { type: "number" as const }, narrator: { type: "string" as const } };

  it("matches one segment per *", () => {
    expect(schemaFor(schema, "narrators.host.speed")?.type).toBe("number");
    expect(schemaFor(schema, "narrators.host.extra.speed")).toBeUndefined();
    expect(schemaFor(schema, "narrator")?.type).toBe("string");
  });

  it("checks types and reports typos under a wildcard", () => {
    expect(checkSettings({ "narrators.host.speed": "fast" }, schema, "flow", "w", "recast")[0].message)
      .toContain("'narrators.host.speed' must be a number");
    expect(checkSettings({ "narrators.host.vioce": "x" }, schema, "flow", "w", "recast")[0].message)
      .toContain("unknown setting 'narrators.host.vioce'");
    expect(checkSettings({ "narrators.host.speed": "1.1" }, schema, "flow", "w", "recast")).toEqual([]);
  });
});
