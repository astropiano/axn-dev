import { FLOW_RESERVED_STEP_NAMES, flowAdapterSpecs, type FlowAdapterContext, type FlowAdapterStep } from "./flow-adapter.js";

/**
 * Step extensions: plugins that act on child elements of flow steps. A plugin
 * claims a tag prefix (`recast` → `<recast-narrate>`, `<recast-settings>`);
 * the engine hands every element with that prefix to the extension and never
 * to the adapter. Design: docs/flow-step-extensions.adoc.
 */

/** A child element of a step or container, as written in the flow. */
export interface FlowStepElement {
  tag: string;
  /** XML attributes are strings. */
  attrs: Record<string, string>;
  /** The element's own text, trimmed; absent when empty. */
  text?: string;
  /** The element's inner XML as written, when it has element children;
   * runs of whitespace collapse to one space. */
  markup?: string;
  childArgs?: FlowStepElement[];
}

/** Where an element or setting sits: `flow`, a container (`video`, `repeat`, …) or `step`. */
export type FlowScopeKind = "flow" | "container" | "step";

export interface StepOutcome {
  output?: string;
  error?: unknown;
  startMs: number;
  endMs: number;
}

/** One verdict of a `check` extension; reported like an assertion. */
export interface StepCheckResult {
  passed: boolean;
  message: string;
  actual?: string;
}

export interface StepExtensionEvidence {
  kind: "picture" | "video" | "trace" | "captions" | "file";
  name: string;
  path: string;
}

export interface StepExtensionResult {
  checks?: StepCheckResult[];
  evidence?: StepExtensionEvidence[];
}

/** What a container element's extension sees when its recording stops. */
export interface FlowRecordingResult {
  name: string;
  video?: string;
  trace?: string;
  captions?: string;
  /** Set when a step inside the recording failed or threw. */
  failed?: true;
}

export interface PreflightIssue {
  severity: "error" | "warning" | "info";
  /** e.g. `flow 'x' > video "flip-image" > step 4 "clickAction"` */
  where: string;
  message: string;
  hint?: string;
}

/** One claimed element, with its place in the flow, for preflight. */
export interface PreflightElement {
  element: FlowStepElement;
  scope: FlowScopeKind;
  where: string;
  /** This extension's settings, resolved at the element's place. */
  settings: Record<string, unknown>;
}

export interface StepExtensionPreflightInput {
  flowName: string;
  elements: PreflightElement[];
  /** Names of the environment variables that are set — never their values. */
  envNames: string[];
}

/** A settings key a plugin accepts: its type and the scopes it may be set in. */
export interface SettingSchema {
  type?: "string" | "number" | "boolean";
  enum?: readonly string[];
  scopes?: readonly FlowScopeKind[];
}

export interface StepExtension {
  /** `check` may fail the step, like an assert; an `observe` extension never changes the result. */
  kind: "check" | "observe";
  /** Settings keys (dotted paths) this extension accepts; core validates them in preflight. */
  settings?: Record<string, SettingSchema>;
  /** Runs before the step; its return value is handed to `after`. */
  before?(el: FlowStepElement, step: FlowAdapterStep, ctx: FlowAdapterContext): unknown;
  after?(el: FlowStepElement, step: FlowAdapterStep, outcome: StepOutcome, state: unknown, ctx: FlowAdapterContext):
    StepExtensionResult | void | Promise<StepExtensionResult | void>;
  /** For elements in a `<video>`: once its recording has stopped. */
  recordingStop?(el: FlowStepElement, rec: FlowRecordingResult, ctx: FlowAdapterContext):
    StepExtensionResult | void | Promise<StepExtensionResult | void>;
  preflight?(input: StepExtensionPreflightInput): PreflightIssue[] | Promise<PreflightIssue[]>;
}

export interface StepExtensionSpec {
  name: string;
  /** Tag prefix: elements `<prefix>-<name>` belong to this extension. */
  prefix: string;
  load(): Promise<StepExtension>;
}

/** Child-element names the engine owns: none of them reaches an adapter or a plugin. */
export const FLOW_RESERVED_CHILD_TAGS: ReadonlySet<string> = new Set([
  ...FLOW_RESERVED_STEP_NAMES,
  // held for future per-step engine features
  "desc", "arg", "args", "param", "expect", "retry", "timeout", "wait", "when", "if",
  "skip", "on-error", "finally", "cleanup", "before", "after", "note", "highlight",
  "narrate", "caption", "zoom", "cut", "speed",
]);

/** Suffix of a settings element: `<prefix>-settings`. */
export const SETTINGS_SUFFIX = "-settings";

const PREFIX_RE = /^[a-z][a-z0-9]*$/;

const extensionSpecs = new Map<string, StepExtensionSpec>();
const extensionInstances = new Map<string, Promise<StepExtension>>();

/** Register a step extension. The first registration of a prefix wins; a
 * prefix that is reserved, malformed or an adapter's name is refused. */
export function registerStepExtension(spec: StepExtensionSpec): void {
  const refuse = (why: string) =>
    console.warn(`Warning: step extension '${spec.name}' is not loaded — ${why}`);
  if (!PREFIX_RE.test(spec.prefix)) return refuse(`prefix '${spec.prefix}' must be lowercase letters and digits`);
  if (FLOW_RESERVED_CHILD_TAGS.has(spec.prefix)) return refuse(`prefix '${spec.prefix}' is a reserved flow name`);
  if (flowAdapterSpecs().some((a) => a.name === spec.prefix)) {
    return refuse(`prefix '${spec.prefix}' is the name of a flow adapter`);
  }
  const holder = extensionSpecs.get(spec.prefix);
  if (holder) {
    if (holder.name !== spec.name) refuse(`prefix '${spec.prefix}' is already claimed by '${holder.name}'`);
    return;
  }
  extensionSpecs.set(spec.prefix, spec);
}

/** The prefix of `tag` when a registered extension claims it, else undefined. */
export function stepExtensionPrefixOf(tag: string): string | undefined {
  const dash = tag.indexOf("-");
  if (dash <= 0) return undefined;
  const prefix = tag.slice(0, dash);
  return extensionSpecs.has(prefix) ? prefix : undefined;
}

export function stepExtensionSpecs(): StepExtensionSpec[] {
  return [...extensionSpecs.values()];
}

export async function stepExtension(prefix: string): Promise<StepExtension> {
  let instance = extensionInstances.get(prefix);
  if (!instance) {
    const spec = extensionSpecs.get(prefix);
    if (!spec) throw new Error(`No step extension claims the prefix '${prefix}'`);
    instance = spec.load();
    extensionInstances.set(prefix, instance);
  }
  return instance;
}

/** Forget every registration (tests). */
export function clearStepExtensions(): void {
  extensionSpecs.clear();
  extensionInstances.clear();
}

/** The settings section a `<x-settings>` tag addresses, or undefined. */
export function settingsSectionOf(tag: string): string | undefined {
  if (!tag.endsWith(SETTINGS_SUFFIX)) return undefined;
  const section = tag.slice(0, -SETTINGS_SUFFIX.length);
  return PREFIX_RE.test(section) ? section : undefined;
}

// ── Settings ─────────────────────────────────────────────────────────────

type Tree = Record<string, unknown>;

function isTree(v: unknown): v is Tree {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `{ "voiceover.voice": "onyx" }` → `{ voiceover: { voice: "onyx" } }`. */
export function dottedToTree(flat: Record<string, unknown>): Tree {
  const out: Tree = {};
  for (const [path, value] of Object.entries(flat)) {
    const keys = path.split(".").filter(Boolean);
    if (keys.length === 0) continue;
    let node = out;
    for (const k of keys.slice(0, -1)) {
      if (!isTree(node[k])) node[k] = {};
      node = node[k] as Tree;
    }
    node[keys[keys.length - 1]] = value;
  }
  return out;
}

function deepMerge(base: Tree, over: Tree): Tree {
  const out: Tree = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isTree(v) && isTree(out[k]) ? deepMerge(out[k] as Tree, v) : v;
  }
  return out;
}

/** Leaf paths of a tree: `{ a: { b: 1 } }` → `["a.b"]`. */
export function leafPaths(tree: Tree, prefix = ""): string[] {
  return Object.entries(tree).flatMap(([k, v]) =>
    isTree(v) ? leafPaths(v, `${prefix}${k}.`) : [`${prefix}${k}`],
  );
}

/** The variable prefix for a section: `recast` → `AXN_RECAST__`. */
export function settingsEnvPrefix(section: string): string {
  return `AXN_${section.toUpperCase().replace(/-/g, "_")}__`;
}

/** Settings of `section` from `AXN_<SECTION>__<KEY>[__<KEY>…]` variables.
 * Keys match the spelling of a known path case-insensitively, else lowercase. */
export function settingsFromEnv(section: string, env: Record<string, string | undefined>, knownPaths: string[]): Tree {
  const prefix = settingsEnvPrefix(section);
  const byLower = new Map(knownPaths.map((p) => [p.toLowerCase().replace(/-/g, "_"), p]));
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith(prefix) || value === undefined) continue;
    const lower = name.slice(prefix.length).split("__").join(".").toLowerCase();
    flat[byLower.get(lower) ?? lower] = value;
  }
  return dottedToTree(flat);
}

/** Parses `--set section.key.path=value` into per-section trees. */
export function parseSetFlags(values: string[]): Record<string, Tree> {
  const out: Record<string, Tree> = {};
  for (const raw of values) {
    const eq = raw.indexOf("=");
    const path = eq > 0 ? raw.slice(0, eq).trim() : "";
    const dot = path.indexOf(".");
    if (eq <= 0 || dot <= 0 || dot === path.length - 1) {
      throw new Error(`--set expects <section>.<key>=<value>, got '${raw}'`);
    }
    const section = path.slice(0, dot);
    out[section] = deepMerge(out[section] ?? {}, dottedToTree({ [path.slice(dot + 1)]: raw.slice(eq + 1) }));
  }
  return out;
}

export interface SettingsLayers {
  /** Plugin defaults (lowest). */
  defaults?: Tree;
  /** The section from config.yaml, repo file over global file already merged. */
  config?: Tree;
  /** Settings elements' attributes, outermost scope first (flow, containers, step). */
  scopes?: Record<string, string>[];
  /** From `AXN_<SECTION>__…`. */
  env?: Tree;
  /** From `--set` (highest). */
  cli?: Tree;
}

/** Merges a section's settings: what is set for the run beats what is written
 * down, and among written things the nearest scope wins. */
export function resolveSettings(layers: SettingsLayers): Tree {
  let out: Tree = {};
  for (const layer of [layers.defaults, layers.config]) if (layer) out = deepMerge(out, layer);
  for (const attrs of layers.scopes ?? []) out = deepMerge(out, dottedToTree(attrs));
  for (const layer of [layers.env, layers.cli]) if (layer) out = deepMerge(out, layer);
  return out;
}

/** Leaf value at a dotted path. */
export function settingAt(tree: Tree, path: string): unknown {
  let node: unknown = tree;
  for (const k of path.split(".")) {
    if (!isTree(node)) return undefined;
    node = node[k];
  }
  return node;
}

/** Levenshtein distance, for "did you mean" hints. */
export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}

/** The schema entry for a dotted path: the exact key, else a key whose `*`
 * segments each stand for exactly one segment (`narrators.*.voice`). */
export function schemaFor(schema: Record<string, SettingSchema>, path: string): SettingSchema | undefined {
  if (schema[path]) return schema[path];
  const segs = path.split(".");
  for (const [key, s] of Object.entries(schema)) {
    const ks = key.split(".");
    if (ks.length === segs.length && ks.every((k, i) => k === "*" || k === segs[i])) return s;
  }
  return undefined;
}

/** Checks one scope's written settings against a schema: unknown keys, types, enums, scopes. */
export function checkSettings(
  attrs: Record<string, string>,
  schema: Record<string, SettingSchema>,
  scope: FlowScopeKind,
  where: string,
  section: string,
): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  const known = Object.keys(schema);
  for (const [path, value] of Object.entries(attrs)) {
    const s = schemaFor(schema, path);
    if (!s) {
      const near = known.find((k) => k.toLowerCase() === path.toLowerCase() || k.endsWith(`.${path}`));
      issues.push({
        severity: "error",
        where,
        message: `<${section}${SETTINGS_SUFFIX}>: unknown setting '${path}'`,
        hint: near ? `did you mean '${near}'?` : `known: ${known.join(", ") || "(none)"}`,
      });
      continue;
    }
    if (s.scopes && !s.scopes.includes(scope)) {
      issues.push({
        severity: "error",
        where,
        message: `<${section}${SETTINGS_SUFFIX}>: '${path}' cannot be set on a ${scope}`,
        hint: `allowed on: ${s.scopes.join(", ")}`,
      });
    }
    if (/\$\{[^}]+\}/.test(value)) continue; // resolved at run time
    if (s.enum && !s.enum.includes(value)) {
      issues.push({ severity: "error", where, message: `<${section}${SETTINGS_SUFFIX}>: '${path}' must be one of ${s.enum.join(", ")}, got '${value}'` });
    } else if (s.type === "number" && !Number.isFinite(Number(value))) {
      issues.push({ severity: "error", where, message: `<${section}${SETTINGS_SUFFIX}>: '${path}' must be a number, got '${value}'` });
    } else if (s.type === "boolean" && value !== "true" && value !== "false") {
      issues.push({ severity: "error", where, message: `<${section}${SETTINGS_SUFFIX}>: '${path}' must be true or false, got '${value}'` });
    }
  }
  return issues;
}
