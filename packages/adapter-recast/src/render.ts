import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Recast } from "playwright-recast";
import { recastSettings, type RecastSettings } from "./settings.js";
import { routingProvider, type VoiceLine } from "./voiceover.js";

/** One video to render: the artifacts a `<video>` recorded plus its settings. */
export interface RenderJob {
  /** Base name shared by the artifacts (`<name>.zip`, `<name>.webm`, …). */
  name: string;
  /** Playwright trace zip — required; the narration markers live inside it. */
  trace: string;
  video?: string;
  captions?: string;
  /** `<recast-narrate>` lines in document order, for per-line voices. */
  narrate: VoiceLine[];
  /** Resolved render settings — falls back to plugin defaults when absent. */
  settings?: RecastSettings;
  flowName?: string;
  scenario?: string;
}

export interface RenderResult {
  /** The rendered file in the evidence dir (`<name>.recast.<format>`). */
  output: string;
  /** The stable copy `output`/`--out` asked for, when written. */
  copiedTo?: string;
}

function findGitRoot(startDir: string): string | undefined {
  let dir = resolve(startDir);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function linkOrCopy(from: string, to: string): void {
  try {
    symlinkSync(from, to);
  } catch {
    copyFileSync(from, to);
  }
}

/**
 * Stage one video in its own folder: a folder source must hold `trace.zip`,
 * and `video.webm` outranks every other `.webm` name — without staging, a
 * shared evidence dir could pair the trace with another video's footage.
 */
export function stageDirFor(job: RenderJob): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "axn-recast-"));
  linkOrCopy(job.trace, join(dir, "trace.zip"));
  if (job.video) linkOrCopy(job.video, join(dir, "video.webm"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The output template's `{flow}` `{video}` `{scenario}` `{date}` placeholders. */
export function expandOutputTemplate(template: string, job: RenderJob, cwd: string = process.cwd()): string {
  const out = template
    .replaceAll("{flow}", job.flowName ?? "flow")
    .replaceAll("{video}", job.name)
    .replaceAll("{scenario}", job.scenario ?? "scenario")
    .replaceAll("{date}", new Date().toISOString().slice(0, 10));
  const base = findGitRoot(cwd) ?? cwd;
  return resolve(base, out);
}

export function sidecarPathFor(tracePath: string): string {
  return tracePath.replace(/\.zip$/, ".recast.json");
}

/** What the extension stores beside the artifacts: the settings the flow
 *  resolved plus its narrate lines — `axn-dev recast` renders with what the
 *  flow said, not with whatever config.yaml says then. */
export interface RecastSidecar {
  version: 1;
  video?: string;
  trace?: string;
  captions?: string;
  flow?: string;
  scenario?: string;
  settings: Record<string, unknown>;
  narrate?: { text: string; voiceover: Record<string, unknown> }[];
}

export function writeSidecar(path: string, sidecar: RecastSidecar): void {
  writeFileSync(path, JSON.stringify(sidecar, null, 2) + "\n");
}

/** Runs the recast pipeline for one staged video and returns the render. */
export async function renderVideo(
  job: RenderJob,
  opts: { out?: string; cwd?: string; log?: (msg: string) => void } = {},
): Promise<RenderResult> {
  const s = job.settings ?? recastSettings({});
  const dir = dirname(job.trace);
  const output = join(dir, `${job.name}.recast.${s.format}`);
  const { dir: stage, cleanup } = stageDirFor(job);
  try {
    let p = Recast.from(stage).parse();
    if (s.speedIdle !== 1) p = p.speedUp({ duringIdle: s.speedIdle });
    // Narration markers drive subtitles when present — the narrate text is
    // both caption and speech; else the step-description captions file; else
    // fromTrace anyway: a trace with markers but no sidecar still narrates.
    const hasNarration = job.narrate.length > 0;
    if (hasNarration || !job.captions) p = p.subtitlesFromTrace();
    else p = p.subtitlesFromSrt(job.captions);
    if (s.voiceover.provider !== "none") {
      p = p.voiceover(routingProvider(job.narrate, s.voiceover), { normalize: s.voiceover.normalize });
    }
    if (s.clickEffect) p = p.clickEffect();
    if (s.urlBar) p = p.urlBar();
    p = p.render({
      format: s.format,
      resolution: s.resolution,
      embedSubtitles: s.embedSubtitles && (hasNarration || Boolean(job.captions)),
      burnSubtitles: s.burnSubtitles,
      cursorOverlay: s.cursorOverlay,
    });
    opts.log?.(`recast: rendering ${job.name} → ${basename(output)}`);
    await p.toFile(output);
  } finally {
    cleanup();
  }
  const result: RenderResult = { output };
  const target = opts.out ?? s.output;
  if (target) {
    const dest = expandOutputTemplate(target, job, opts.cwd ?? process.cwd());
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(output, dest);
    result.copiedTo = dest;
  }
  return result;
}

/** `*.zip` + sibling `.webm`/`.srt`/`.recast.json` pairs in an evidence dir. */
export function videosInDir(dir: string): RenderJob[] {
  if (!existsSync(dir)) return [];
  const names = new Set(readdirSync(dir));
  const jobs: RenderJob[] = [];
  for (const f of names) {
    if (!f.endsWith(".zip")) continue;
    const base = f.slice(0, -4);
    const has = (ext: string) => (names.has(base + ext) ? join(dir, base + ext) : undefined);
    const video = has(".webm");
    if (!video) continue;
    jobs.push({ name: base, trace: join(dir, f), video, captions: has(".srt"), narrate: [] });
  }
  return jobs.sort((a, b) => a.name.localeCompare(b.name));
}
