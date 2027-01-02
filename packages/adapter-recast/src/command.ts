import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  configSection,
  loadAxnDevConfig,
  parseSetFlags,
  resolveSettings,
  schemaFor,
  settingsFromEnv,
  type Command,
  type CommandExecuteOptions,
} from "@axn-dev/core";
import { recastSettings, SETTINGS_SCHEMA, SECTION } from "./settings.js";
import { renderVideo, videosInDir, type RecastSidecar, type RenderJob } from "./render.js";
import type { VoiceoverSettings } from "./settings.js";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Schema-typed coercion, mirroring what `ctx.settings()` does in a flow:
 *  `--set` and `AXN_RECAST__*` values arrive as strings. */
function coerceTree(tree: Record<string, unknown>, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = coerceTree(v as Record<string, unknown>, path);
      continue;
    }
    const type = schemaFor(SETTINGS_SCHEMA, path)?.type;
    if (typeof v === "string" && type === "number" && Number.isFinite(Number(v))) out[k] = Number(v);
    else if (typeof v === "string" && type === "boolean" && (v === "true" || v === "false")) out[k] = v === "true";
    else out[k] = v;
  }
  return out;
}

/** `recast` settings the run resolves: what the flow recorded (its sidecar) or
 *  `recast:` in config.yaml, then `AXN_RECAST__*`, then `--set recast.*`. */
function resolveFor(sidecar: RecastSidecar | undefined, cli: Record<string, unknown> | undefined): Record<string, unknown> {
  const known = Object.keys(SETTINGS_SCHEMA);
  return coerceTree(
    resolveSettings({
      config: sidecar?.settings ?? configSection<Record<string, unknown>>(loadAxnDevConfig(), SECTION),
      env: settingsFromEnv(SECTION, process.env, known),
      cli,
    }),
  );
}

function sidecarOf(tracePath: string): RecastSidecar | undefined {
  const p = tracePath.replace(/\.zip$/, ".recast.json");
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as RecastSidecar;
  } catch {
    return undefined;
  }
}

/** Evidence dirs referenced by a report's trace entries (`{flows:[{evidence}]}`). */
function videosInReport(reportPath: string): string[] {
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
    flows?: { evidence?: { kind?: string; path?: string }[] }[];
    evidence?: { kind?: string; path?: string }[];
  };
  const dirs = new Set<string>();
  const evidence = [...(report.evidence ?? []), ...(report.flows ?? []).flatMap((f) => f.evidence ?? [])];
  for (const e of evidence) if (e.kind === "trace" && e.path) dirs.add(dirname(e.path));
  return [...dirs];
}

export class RecastCommand implements Command {
  readonly name = "recast";
  readonly description = "Render narrated demo videos from <video> evidence (playwright-recast)";

  help(): string {
    return [
      "axn-dev recast <evidence-dir | video.zip | report.json> [options]",
      "",
      "Renders each <video> trace+recording found in the target into a narrated",
      "<name>.recast.<format> beside it. Settings resolve: the video's",
      "<name>.recast.json sidecar (what the flow said) or 'recast:' in",
      "config.yaml, then AXN_RECAST__* env vars, then --set.",
      "",
      "Options:",
      "  --video <name>      render only this video (repeatable)",
      "  --out <path>        also copy the render here; {flow} {video} {scenario} {date}",
      "  --set recast.<key>=<value>   override a setting (repeatable)",
      "  --quiet             progress output off",
      "",
      "Examples:",
      "  axn-dev recast .reports/evidence/flip-2026-03-01 --video flip-image",
      "  axn-dev recast evidence/flip.zip --set recast.voiceover.provider=openai",
    ].join("\n");
  }

  async execute(args: string[], options?: CommandExecuteOptions): Promise<void> {
    const sets: string[] = [];
    const only = new Set<string>();
    let out: string | undefined;
    let target: string | undefined;
    const quiet = options?.quiet ?? false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--set") sets.push(args[++i] ?? missing("--set"));
      else if (a === "--video") only.add(args[++i] ?? missing("--video"));
      else if (a === "--out") out = args[++i] ?? missing("--out");
      else if (a === "--quiet") continue;
      else if (a === "--help" || a === "-h") return void console.log(this.help());
      else if (a.startsWith("--set=")) sets.push(a.slice(6));
      else if (a.startsWith("--video=")) only.add(a.slice(8));
      else if (a.startsWith("--out=")) out = a.slice(6);
      else if (!target) target = a;
      else throw new Error(`Unexpected argument '${a}'`);
    }
    if (!target) throw new Error("Usage: axn-dev recast <evidence-dir | video.zip | report.json>");

    // Resolve the target into render jobs (settings filled per job below).
    const jobs: RenderJob[] = [];
    if (target.endsWith(".zip") && existsSync(target)) {
      const base = basename(target, ".zip");
      const dir = dirname(target);
      const has = (ext: string) => (existsSync(join(dir, base + ext)) ? join(dir, base + ext) : undefined);
      jobs.push({ name: base, trace: target, video: has(".webm"), captions: has(".srt"), narrate: [] });
    } else if (target.endsWith(".json")) {
      for (const dir of videosInReport(target)) jobs.push(...videosInDir(dir));
    } else {
      jobs.push(...videosInDir(target));
    }
    const selected = jobs.filter((j) => only.size === 0 || only.has(j.name));
    if (selected.length === 0) {
      throw new Error(
        jobs.length === 0
          ? `No <video> artifacts (name.zip + name.webm) found in '${target}'`
          : `No video matched --video (${[...only].join(", ")}); found: ${jobs.map((j) => j.name).join(", ")}`,
      );
    }

    const cli = parseSetFlags(sets)[SECTION];
    const log = quiet ? undefined : (m: string) => console.log(m);
    for (const job of selected) {
      const sidecar = sidecarOf(job.trace);
      job.settings = recastSettings(resolveFor(sidecar, cli));
      job.narrate = (sidecar?.narrate ?? []).map((l) => ({ text: l.text, voiceover: l.voiceover as unknown as VoiceoverSettings }));
      job.flowName = sidecar?.flow;
      try {
        const r = await renderVideo(job, { out, log });
        log?.(`recast: ${job.name} → ${r.output}${r.copiedTo ? ` (copied to ${r.copiedTo})` : ""}`);
      } catch (err) {
        console.error(`recast: ${job.name} failed: ${message(err)}`);
        process.exitCode = 1;
      }
    }
  }
}

function missing(flag: string): never {
  throw new Error(`${flag} needs a value`);
}
