import { execFileSync } from "node:child_process";
import { basename, dirname } from "node:path";
import type {
  FlowAdapterContext,
  FlowAdapterStep,
  FlowRecordingResult,
  FlowStepElement,
  PreflightIssue,
  StepExtension,
  StepExtensionPreflightInput,
  StepExtensionResult,
} from "@axn-dev/core";
import { recastSettings, SETTINGS_SCHEMA, voiceKey, voiceoverOf, SECTION, type VoiceoverSettings } from "./settings.js";
import { renderVideo, sidecarPathFor, writeSidecar } from "./render.js";
import { PROVIDER_ENV, type VoiceLine } from "./voiceover.js";

/** Trace-marker titles recast's parser reads back out of the zip. */
const NARRATE = "__recast_narrate__: ";
const NARRATE_HIDDEN = "__recast_narrate_hidden__: ";
const WAIT_FOR_NARRATION = "__recast_wait_for_narration__";
const HIGHLIGHT = "__recast_highlight__: ";
const SHOW_URL = "__recast_url__: ";

interface NarrateLine extends VoiceLine {
  text: string;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function ffmpegHasAssFilter(): boolean {
  try {
    return /\bass\b/.test(execFileSync("ffmpeg", ["-hide_banner", "-filters"], { encoding: "utf8" }));
  } catch {
    return false;
  }
}

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** `<recast-highlight box="x,y,w,h" [text=] [color=] [opacity=] [duration=] [swipe=]/>` */
function highlightPayload(attrs: Record<string, string>): string {
  const nums = (attrs.box ?? "").split(",").map((s) => Number(s.trim()));
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
    throw new Error(`<recast-highlight>: box="x,y,w,h" (viewport pixels) is required, got '${attrs.box ?? ""}'`);
  }
  const [x, y, width, height] = nums as [number, number, number, number];
  const payload: Record<string, unknown> = { x, y, width, height };
  if (attrs.color) payload.color = attrs.color;
  if (attrs.opacity !== undefined) payload.opacity = Number(attrs.opacity);
  if (attrs.duration) payload.duration = attrs.duration === "narration" ? "narration" : Number(attrs.duration);
  if (attrs.swipe !== undefined) payload.swipeDuration = Number(attrs.swipe);
  return JSON.stringify(payload);
}

/**
 * The `recast` step extension: `<recast-*>…` elements on steps inside a
 * `<video trace>` write recast markers into the trace; `<recast-settings>`
 * configures it; at `recordingStop` the resolved settings + narrate lines land
 * in a `<name>.recast.json` sidecar for `axn-dev recast`, or — with
 * `render="after-flow"` — the video renders right away. `observe` kind: a
 * render failure is a warning and never fails the flow.
 */
export function recastExtension(): StepExtension {
  /** Narrate lines per open recording name, in document order. */
  const narrate = new Map<string, NarrateLine[]>();
  const warned = new Set<string>();
  const warnOnce = (key: string, msg: string) => {
    if (warned.has(key)) return;
    warned.add(key);
    throw new Error(msg);
  };

  const mark = async (ctx: FlowAdapterContext, title: string, what: string): Promise<void> => {
    const rec = ctx.recording;
    if (!rec?.mark) {
      warnOnce(`mark:${rec?.name}`, `<${what}> needs a recording that writes trace markers — use <video trace="true"> with an adapter implementing mark()`);
      return;
    }
    await rec.mark(title);
  };

  return {
    kind: "observe",
    settings: SETTINGS_SCHEMA,

    async before(el: FlowStepElement, _step: FlowAdapterStep, ctx: FlowAdapterContext): Promise<unknown> {
      switch (el.tag) {
        case "recast-narrate": {
          const text = el.text?.trim() ?? "";
          const hidden = el.attrs.hidden === "true";
          if (ctx.recording) {
            const lines = narrate.get(ctx.recording.name) ?? narrate.set(ctx.recording.name, []).get(ctx.recording.name)!;
            if (text) lines.push({ text, voiceover: voiceoverOf(ctx.settings?.(SECTION) ?? {}) });
          }
          if (text) await mark(ctx, `${hidden ? NARRATE_HIDDEN : NARRATE}${text}`, "recast-narrate");
          return undefined;
        }
        case "recast-wait-for-narration":
          await mark(ctx, WAIT_FOR_NARRATION, "recast-wait-for-narration");
          return undefined;
        case "recast-highlight":
          if (el.attrs.target) {
            warnOnce("hl-target", "<recast-highlight target=…> needs an adapter-side boxOf() that is not supported yet — use box=\"x,y,w,h\"");
            return undefined;
          }
          await mark(ctx, HIGHLIGHT + highlightPayload(el.attrs), "recast-highlight");
          return undefined;
        case "recast-show-url": {
          const payload: Record<string, unknown> = {};
          if (el.attrs.url) payload.url = el.attrs.url;
          if (el.attrs.duration !== undefined) payload.durationMs = Number(el.attrs.duration);
          await mark(ctx, SHOW_URL + JSON.stringify(payload), "recast-show-url");
          return undefined;
        }
        default:
          // recast-settings and unknown recast-* children: the settings
          // resolver already consumed them; nothing to do at run time.
          return undefined;
      }
    },

    async recordingStop(_el: FlowStepElement, rec: FlowRecordingResult, ctx: FlowAdapterContext): Promise<StepExtensionResult | void> {
      const settings = recastSettings(ctx.settings?.(SECTION) ?? {});
      const lines = narrate.get(rec.name) ?? [];
      narrate.delete(rec.name);
      if (!rec.trace) {
        if (lines.length || settings.render === "after-flow") {
          throw new Error(`<video name="${rec.name}">: recast needs a trace — set trace="true" on the video`);
        }
        return undefined;
      }
      const raw = ctx.settings?.(SECTION) ?? {};
      const sidecarPath = sidecarPathFor(rec.trace);
      writeSidecar(sidecarPath, {
        version: 1,
        ...(rec.video ? { video: rec.video } : {}),
        trace: rec.trace,
        ...(rec.captions ? { captions: rec.captions } : {}),
        flow: ctx.flowName,
        ...(ctx.flow.scenario ? { scenario: String(ctx.flow.scenario) } : {}),
        settings: raw,
        ...(lines.length ? { narrate: lines.map((l) => ({ text: l.text, voiceover: l.voiceover as unknown as Record<string, unknown> })) } : {}),
      });
      const evidence: StepExtensionResult["evidence"] = [{ kind: "file", name: basename(sidecarPath), path: sidecarPath }];
      if (settings.render !== "after-flow") return { evidence };

      const job = {
        name: basename(rec.trace, ".zip"),
        trace: rec.trace,
        video: rec.video,
        captions: rec.captions,
        narrate: lines,
        settings,
        flowName: ctx.flowName,
      };
      const result = await renderVideo(job, { cwd: dirname(rec.trace), log: (m) => ctx.log(m) });
      evidence.push({ kind: "video", name: `${rec.name} (narrated)`, path: result.output });
      if (result.copiedTo) evidence.push({ kind: "file", name: basename(result.copiedTo), path: result.copiedTo });
      return { evidence };
    },

    preflight(input: StepExtensionPreflightInput): PreflightIssue[] {
      const issues: PreflightIssue[] = [];
      const narrators = new Map<string, Set<string>>();

      for (const { element: el, scope, where, settings } of input.elements) {
        if (el.tag === "recast-highlight" && el.attrs.target) {
          issues.push({ severity: "warning", where, message: "<recast-highlight target=…>: boxOf is not supported yet — use box=\"x,y,w,h\"" });
        }
        if (el.tag === "recast-narrate") {
          const v = voiceoverOf(settings);
          const video = where.match(/video "([^"]+)"/)?.[1] ?? where;
          (narrators.get(video) ?? narrators.set(video, new Set()).get(video)!).add(`${v.voice ?? "default"} (${v.provider})`);
        }
        const v = voiceoverOf(settings);
        if (v.provider !== "none") {
          const envName = PROVIDER_ENV[v.provider];
          if (envName && !input.envNames.includes(envName)) {
            issues.push({
              severity: "error",
              where,
              message: `voiceover.provider '${v.provider}' needs ${envName} in the environment`,
              hint: `export ${envName}=…, or set voiceover.provider="none"`,
            });
          }
        }
        const render = settings.render;
        if (render === "after-flow" && scope !== "step" && !hasFfmpeg()) {
          issues.push({ severity: "error", where, message: "recast render=\"after-flow\" needs ffmpeg on PATH" });
        }
        const burn = settings["render-options"] as Record<string, unknown> | undefined;
        if (burn?.burnSubtitles === true && !ffmpegHasAssFilter()) {
          issues.push({ severity: "error", where, message: "render-options.burnSubtitles needs an ffmpeg built with the ass filter" });
        }
      }
      for (const [video, voices] of narrators) {
        issues.push({ severity: "info", where: `video "${video}"`, message: `narrators: ${[...voices].join(", ")}` });
      }
      return issues;
    },
  };
}
