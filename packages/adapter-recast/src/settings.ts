import type { SettingSchema } from "@axn-dev/core";

/** The settings section this plugin reads: `recast:` in config.yaml,
 *  `<recast-settings>` elements, `AXN_RECAST__*` env vars, `--set recast.*`. */
export const SECTION = "recast";

const ALL = ["flow", "container", "step"] as const;
const VIDEO = ["flow", "container"] as const;

/**
 * Declared settings keys — core validates written settings against this in
 * preflight (typos, wrong types, wrong scopes) and coerces number/boolean.
 * Dotted attribute names address nested keys: `voiceover.voice="nova"`.
 */
export const SETTINGS_SCHEMA: Record<string, SettingSchema> = {
  // When to render: 'manual' (only `axn-dev recast`) or 'after-flow'.
  render: { enum: ["manual", "after-flow"], scopes: VIDEO },
  // Optional stable copy target; placeholders {flow} {video} {scenario} {date}.
  output: { type: "string", scopes: VIDEO },
  // Voiceover — resolvable per step, so a video may change narrator.
  "voiceover.provider": { enum: ["openai", "elevenlabs", "polly", "none"], scopes: ALL },
  "voiceover.voice": { type: "string", scopes: ALL },
  "voiceover.model": { type: "string", scopes: ALL },
  "voiceover.speed": { type: "number", scopes: ALL },
  "voiceover.instructions": { type: "string", scopes: ALL },
  "voiceover.language": { type: "string", scopes: ALL },
  "voiceover.normalize": { type: "boolean", scopes: ALL },
  "voiceover.cache": { type: "boolean", scopes: VIDEO },
  // Speed: idle stretches play at `speed.idle`x, user actions at 1x.
  "speed.idle": { type: "number", scopes: VIDEO },
  // Render options (recast RenderConfig).
  "render-options.format": { enum: ["mp4", "webm"], scopes: VIDEO },
  "render-options.resolution": { enum: ["720p", "1080p", "1440p", "4k"], scopes: VIDEO },
  "render-options.embedSubtitles": { type: "boolean", scopes: VIDEO },
  "render-options.burnSubtitles": { type: "boolean", scopes: VIDEO },
  // Drawn-overlays — off by default: the human pointer already draws a cursor.
  cursorOverlay: { type: "boolean", scopes: VIDEO },
  clickEffect: { type: "boolean", scopes: VIDEO },
  urlBar: { type: "boolean", scopes: VIDEO },
};

export interface VoiceoverSettings {
  provider: "openai" | "elevenlabs" | "polly" | "none";
  voice?: string;
  model?: string;
  speed?: number;
  instructions?: string;
  language?: string;
  normalize: boolean;
  cache: boolean;
}

export interface RecastSettings {
  render: "manual" | "after-flow";
  output?: string;
  voiceover: VoiceoverSettings;
  speedIdle: number;
  format: "mp4" | "webm";
  resolution: "720p" | "1080p" | "1440p" | "4k";
  embedSubtitles: boolean;
  burnSubtitles: boolean;
  cursorOverlay: boolean;
  clickEffect: boolean;
  urlBar: boolean;
}

const DEFAULTS: RecastSettings = {
  render: "manual",
  voiceover: {
    provider: "none",
    normalize: true,
    cache: true,
  },
  speedIdle: 1,
  format: "mp4",
  resolution: "1080p",
  embedSubtitles: true,
  burnSubtitles: false,
  cursorOverlay: false,
  clickEffect: false,
  urlBar: false,
};

type Tree = Record<string, unknown>;
const isTree = (v: unknown): v is Tree => typeof v === "object" && v !== null && !Array.isArray(v);
const at = (tree: Tree, path: string): unknown =>
  path.split(".").reduce<unknown>((n, k) => (isTree(n) ? n[k] : undefined), tree);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const bool = (v: unknown, dflt: boolean): boolean => (typeof v === "boolean" ? v : dflt);

/** What just the voiceover part of `tree` resolves to — also the identity a
 *  narrate line's speaker is grouped by (`voiceKey`). */
export function voiceoverOf(tree: Tree): VoiceoverSettings {
  const d = DEFAULTS.voiceover;
  return {
    provider: (str(at(tree, "voiceover.provider")) as VoiceoverSettings["provider"]) ?? d.provider,
    voice: str(at(tree, "voiceover.voice")),
    model: str(at(tree, "voiceover.model")),
    speed: num(at(tree, "voiceover.speed")),
    instructions: str(at(tree, "voiceover.instructions")),
    language: str(at(tree, "voiceover.language")),
    normalize: bool(at(tree, "voiceover.normalize"), d.normalize),
    cache: bool(at(tree, "voiceover.cache"), d.cache),
  };
}

/** Key that groups narrate lines sharing one underlying TTS provider. */
export function voiceKey(v: VoiceoverSettings): string {
  return [v.provider, v.voice, v.model, v.speed, v.instructions, v.language, v.cache].join("|");
}

/** The full resolved settings for one video, over the plugin defaults. */
export function recastSettings(tree: Tree): RecastSettings {
  const d = DEFAULTS;
  return {
    render: (str(at(tree, "render")) as RecastSettings["render"]) ?? d.render,
    output: str(at(tree, "output")),
    voiceover: voiceoverOf(tree),
    speedIdle: num(at(tree, "speed.idle")) ?? d.speedIdle,
    format: (str(at(tree, "render-options.format")) as RecastSettings["format"]) ?? d.format,
    resolution: (str(at(tree, "render-options.resolution")) as RecastSettings["resolution"]) ?? d.resolution,
    embedSubtitles: bool(at(tree, "render-options.embedSubtitles"), d.embedSubtitles),
    burnSubtitles: bool(at(tree, "render-options.burnSubtitles"), d.burnSubtitles),
    cursorOverlay: bool(at(tree, "cursorOverlay"), d.cursorOverlay),
    clickEffect: bool(at(tree, "clickEffect"), d.clickEffect),
    urlBar: bool(at(tree, "urlBar"), d.urlBar),
  };
}

/** The TTS cache dir `voiceover.cache` maps to. */
export function ttsCacheDir(home: string): string {
  return `${home}/.axn-dev/cache/recast-tts`;
}
