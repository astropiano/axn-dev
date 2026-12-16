/**
 * Flow adapters — the third plugin axis.
 *
 * Where scenarioTypes own a scenario's lifecycle, flow adapters own how a
 * flow step is executed. A plugin package declares adapters in its
 * package.json manifest:
 *
 *   "axn-dev": {
 *     "flowAdapters": [
 *       {
 *         "name": "my-adapter",
 *         "entry": "dist/adapter.js",          // optional; default: plugin entry
 *         "tags": ["usermessage"],              // step tags this adapter serves
 *         "extends": "script",                  // optional base adapter name
 *         "wantsScenario": true                 // engine prepares+starts the scenario
 *       }
 *     ]
 *   }
 *
 * Step dispatch in the flow engine:
 *   - <script>/<step> without adapter=  → built-in script runner (tsx subprocess)
 *   - <script adapter="x">              → registered adapter "x", else the
 *                                       file-path adapter fallback
 *                                       (config 'adapters:', src attr,
 *                                       adapters/<name>.ts|.js next to the flow)
 *   - <usermessage adapter="x">         → registered adapter "x" serving the tag
 *   - <custom-tag .../>                 → the adapter declaring that tag
 *
 * The adapter module exports `adapter` (or a default export) that is either a
 * FlowAdapter object or a factory `(base?: FlowAdapter) => FlowAdapter`.
 * The factory receives the resolved base instance when the spec declares
 * `extends` — composition, not subclassing.
 *
 * Modules load lazily on first use; the registry is process-local state —
 * plugins must resolve @axn-dev/core to the CLI's copy (peer dependency)
 * or their registrations land in a second, invisible registry.
 */

import type { PointerMotion, PointerPoint, PointerSample } from "./pointer.js";

export interface FlowAdapterStep {
  /** XML tag that produced this step ("script", "usermessage", or a custom tag). */
  type: string;
  /** Text content or value= attribute. */
  value?: string;
  /** src= attribute — script/file path relative to the flow dir. */
  src?: string;
  description?: string;
  /** adapter= attribute — explicit adapter selection. */
  adapter?: string;
  /** Remaining attributes, passed through as arguments. */
  args?: Record<string, string>;
  /** Child elements no engine feature or step extension claims, in document order. */
  childArgs?: import("./step-extension.js").FlowStepElement[];
}

/** Minimal scenario view handed to adapters. Engine-side fields pass
 * through (service, project, workingDirectory, branch, orchestrator ...). */
export interface FlowAdapterScenario {
  name: string;
  service?: string;
  [key: string]: unknown;
}

export interface FlowAdapterContext {
  /** Fully merged environment: process + repo env + scenario env + flow env. */
  env: Record<string, string>;
  /** Directory containing the flow XML file. */
  flowDir: string;
  cwd: string;
  flowName: string;
  /** The parsed flow record (opaque to core — adapters may read
   * adapter-specific flow attributes off it). */
  flow: { name: string } & Record<string, unknown>;
  /** The parsed scenario this step targets, if the flow declares scenarios. */
  scenario?: FlowAdapterScenario;
  /** Model selected for this run (provider/name) when the flow declares <models>. */
  model?: { provider: string; name: string };
  /** Base URL of the prepared scenario's service — populated when the
   * adapter spec sets wantsScenario and the engine started it. */
  baseUrl?: string;
  /** Run a TS/JS file with the built-in script engine (tsx subprocess). */
  runScript(
    path: string,
    env?: Record<string, string>,
    cwd?: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Record a structured metric into the flow report's metrics[] — the
   * typed in-process equivalent of printing an `AXN_METRIC {json}` line
   * (what subprocess adapters must use instead). */
  emitMetric(metric: FlowEmittedMetric): void;
  log(message: string): void;
  /** How a browser adapter should act for this step: `human` inside a
   * `<video>` (or everywhere with `--pointer human`) — travel the mouse, type
   * at a person's pace, navigate by clicks — else `instant`.
   * Absent on engines older than this field — treat that as `instant`. */
  pointer?: FlowAdapterPointer;
  /** Set inside a `<video>`: what the recording should also capture.
   * Absent outside a recording and on engines older than this field. */
  recording?: FlowAdapterRecording;
  /** A plugin's settings for this step: `--set` > `AXN_<SECTION>__…` > the
   * step's, containers' and flow's `<section-settings>` > config.yaml. Keys
   * nobody set are absent — the plugin applies its own default.
   * Absent on engines older than this field. */
  settings?(section: string): Record<string, unknown>;
}

/** What a `<video>` asks the adapter to capture besides the video. */
export interface FlowAdapterRecording {
  /** Also write a Playwright trace (screenshots on) of the segment, and
   * return its path from videoStop as `{ video, trace }`. */
  trace: boolean;
  /** The `<video name>` being recorded. */
  name: string;
  /** Writes a marker into the trace. Present when the recording adapter
   * implements `mark`. */
  mark?(title: string): Promise<void>;
}

/** What videoStop wrote: the video, and the trace when one was asked for. */
export interface FlowVideoFiles {
  video?: string;
  trace?: string;
}

/** Pointer motion the engine chose for a step; see pointer.ts. */
export interface FlowAdapterPointer {
  motion: PointerMotion;
  /** Samples to replay from `from` to `to` — a single one for `instant`. */
  path(from: PointerPoint, to: PointerPoint): PointerSample[];
  /** Browser source drawing a visible cursor: evaluate as `(script)([x, y, pressed])`.
   * Absent when the run turned the cursor off (AXN_DEV_FLOW_CURSOR=off). */
  cursorScript?: string;
}

/** A metric emitted by an adapter — becomes a MetricRecord in the report. */
export interface FlowEmittedMetric {
  name: string;
  value: number;
  /** Unit label ("ms", "s", "mb", …) — informational only. */
  unit?: string;
  /** Per-run samples behind `value` — compare shows medians/spread. */
  samples?: number[];
  /** Is a smaller or larger value better? (compare verdicts) */
  better?: "lower" | "higher" | "none";
  description?: string;
}

export interface FlowAdapter {
  run(step: FlowAdapterStep, ctx: FlowAdapterContext): Promise<string | void> | string | void;
  /** Called once per flow before its first step, and before the engine
   * starts the flow's scenario (so without baseUrl) — e.g. to open the window
   * the audience watches while the product boots. A throw fails the flow. */
  start?(ctx: FlowAdapterContext): Promise<void> | void;
  /** `<video name>` in an adapter flow: start recording what this adapter
   * shows (ideally in place, so page state carries across the segment) into
   * `dir`. The adapter of the block's steps records it; without these two
   * methods a `<video>` there fails the flow. */
  videoStart?(name: string, dir: string, ctx: FlowAdapterContext): Promise<void> | void;
  /** Write a marker into the running recording's trace, as
   * `context.tracing.group(title)` + `groupEnd()`; a no-op without a trace. */
  mark?(title: string, ctx: FlowAdapterContext): Promise<void> | void;
  /** Stop the recording `videoStart` began; returns the file it wrote, or
   * `{ video, trace }` when `ctx.recording.trace` asked for a trace too. */
  videoStop?(
    name: string,
    ctx: FlowAdapterContext,
  ): Promise<string | FlowVideoFiles | void> | string | FlowVideoFiles | void;
  /** `<picture name adapter="x">` in an adapter flow: capture what this
   * adapter shows — its window, a device screen, a framebuffer — as a PNG
   * into `dir` and return the written file path (a missing return means
   * nothing was recorded). Without this hook a `<picture>` there falls back
   * to a file-path adapter run, else fails the flow; a browser page is the
   * tsAdapter's job instead. */
  picture?(name: string, dir: string, ctx: FlowAdapterContext): Promise<string | void> | string | void;
  /** Releases what run() opened (browsers, sessions, child processes).
   * Called once per flow after its last step — also when a step failed or
   * the run was interrupted — after which the instance is dropped, so an
   * adapter never has to be reusable after teardown. */
  dispose?(ctx: FlowAdapterContext): Promise<void> | void;
  /** Checks this adapter's steps before anything starts (unknown actions,
   * missing arguments). Issues are collected over the whole flow. */
  preflight?(steps: FlowAdapterPreflightStep[]): import("./step-extension.js").PreflightIssue[] | Promise<import("./step-extension.js").PreflightIssue[]>;
}

export interface FlowAdapterPreflightStep {
  step: FlowAdapterStep;
  /** e.g. `flow 'x' > video "flip-image" > step 4 "clickAction"` */
  where: string;
}

export type FlowAdapterFactory = (base?: FlowAdapter) => FlowAdapter | Promise<FlowAdapter>;

/** A registered flow adapter: metadata known statically, module loads lazily. */
export interface FlowAdapterSpec {
  name: string;
  /** Step tags this adapter can serve (e.g. "usermessage"). Adapters without
   * tags are reachable only by explicit adapter="<name>" on script steps. */
  tags: string[];
  /** Base adapter name — its instance is passed to the module's factory. */
  extends?: string;
  /** Engine prepares (starts + readiness + baseUrl) the scenario before run(). */
  wantsScenario?: boolean;
  /** Lazily produces the adapter instance (cached per name). */
  load(base?: FlowAdapter): Promise<FlowAdapter> | FlowAdapter;
}

// ── Reserved flow vocabulary ──────────────────────────────────────────────
//
// Custom step tags and step-file action names are self-declared: adapters
// declare tags in their manifest, step files declare action names via their
// file name. Neither may reuse a name the engine owns — the engine
// interprets it before adapter dispatch or step-file binding ever sees it.

/** Step elements the engine interprets inside <steps> — they can never
 * serve as custom step tags or step-file names. `usermessage` is included:
 * as an element it is always a message step, and adapters serve it in
 * their manifests by design. */
export const FLOW_ENGINE_STEP_TAGS: ReadonlySet<string> = new Set([
  "usermessage", "step", "script", "assert", "assertions",
  "picture", "video", "repeat", "extract", "stopwatch", "metric",
]);

/** Structural elements — meaningful only in their own positions
 * (<flow>, <scenarios>, <env>, …), never as a step tag or step-file name. */
export const FLOW_STRUCTURAL_TAGS: ReadonlySet<string> = new Set([
  "flows", "flow", "steps", "scenarios", "scenario", "setup", "models",
  "model", "env", "var", "readiness", "tags", "tag", "description",
  "tool-mode", "use-docker",
]);

/** Keywords of the reusable-step vocabulary (`file=`, `action=`, `include=`
 * on <step>/<flows>/<flow>/<steps>) plus `src` for script paths. */
export const FLOW_STEP_REF_KEYWORDS: ReadonlySet<string> = new Set([
  "file", "action", "include", "src",
]);

/** All names a flow must not self-declare: custom <steps> tags and <step
 * action="name"> / step-file basenames. */
export const FLOW_RESERVED_STEP_NAMES: ReadonlySet<string> = new Set([
  ...FLOW_ENGINE_STEP_TAGS,
  ...FLOW_STRUCTURAL_TAGS,
  ...FLOW_STEP_REF_KEYWORDS,
]);

/** Manifest tags a plugin adapter must not declare — the engine interprets
 * them before tag dispatch could route a step. `usermessage` is exempt:
 * serving it is how message adapters work. */
export const FLOW_ADAPTER_TAG_BLOCKLIST: ReadonlySet<string> = new Set(
  [...FLOW_RESERVED_STEP_NAMES].filter((t) => t !== "usermessage")
);

const specs = new Map<string, FlowAdapterSpec>();
const instances = new Map<string, Promise<FlowAdapter>>();

/** Register a flow adapter. Later registrations lose name conflicts.
 * Reserved tags (engine elements / step-ref keywords) are dropped with a
 * warning — they could never be dispatched anyway. */
export function registerFlowAdapter(spec: FlowAdapterSpec): void {
  if (specs.has(spec.name)) return;
  const tags = spec.tags.filter((t) => {
    if (FLOW_ADAPTER_TAG_BLOCKLIST.has(t)) {
      console.warn(
        `Warning: flow adapter '${spec.name}' declares reserved flow tag '${t}' — ` +
          `the engine owns that element, so the tag is ignored`
      );
      return false;
    }
    return true;
  });
  specs.set(spec.name, { ...spec, tags });
}

export function hasFlowAdapter(name: string): boolean {
  return specs.has(name);
}

/** All registered adapters, in registration order. */
export function flowAdapterSpecs(): FlowAdapterSpec[] {
  return [...specs.values()];
}

/** Adapters serving a step tag, in registration order. */
export function flowAdaptersForTag(tag: string): FlowAdapterSpec[] {
  return [...specs.values()].filter((s) => s.tags.includes(tag));
}

/** Resolved adapter instance — loads the module and resolves the `extends`
 * chain (base instance is created first and passed to the factory). */
export async function flowAdapter(name: string): Promise<FlowAdapter> {
  let instance = instances.get(name);
  if (!instance) {
    const spec = specs.get(name);
    if (!spec) {
      throw new Error(
        `Unknown flow adapter '${name}'. ` +
          `Registered adapters: ${[...specs.keys()].join(", ") || "(none)"}. ` +
          `Install a plugin package declaring it via axn-dev.flowAdapters, ` +
          `or map a script file via 'adapters:' in .axn-dev/config.yaml.`,
      );
    }
    instance = (async () => {
      const base = spec.extends ? await flowAdapter(spec.extends) : undefined;
      return spec.load(base);
    })();
    instances.set(name, instance);
  }
  return instance;
}

/** Tears down every adapter instance loaded so far and forgets it, so the
 * next flow gets fresh instances. Instances are taken out before any
 * dispose runs, so a second concurrent call (signal + finally) finds none.
 * One failing teardown does not stop the others; their errors are returned. */
export async function disposeFlowAdapters(
  ctx: (name: string) => FlowAdapterContext,
): Promise<Error[]> {
  const loaded = [...instances.entries()];
  instances.clear();
  const errors: Error[] = [];
  for (const [name, pending] of loaded) {
    const adapter = await pending.catch(() => undefined);
    try {
      await adapter?.dispose?.(ctx(name));
    } catch (err) {
      errors.push(new Error(`flow adapter '${name}' teardown failed: ${err instanceof Error ? err.message : err}`));
    }
  }
  return errors;
}
