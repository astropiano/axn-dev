import {
  FLOW_RESERVED_CHILD_TAGS,
  SETTINGS_SUFFIX,
  flowAdapterSpecs,
  checkSettings,
  flowAdapter,
  hasFlowAdapter,
  leafPaths,
  resolveSettings,
  schemaFor,
  editDistance,
  settingsFromEnv,
  stepExtension,
  stepExtensionPrefixOf,
  stepExtensionSpecs,
  type FlowAdapterContext,
  type FlowAdapterPreflightStep,
  type FlowAdapterStep,
  type FlowRecordingResult,
  type FlowScopeKind,
  type FlowStepElement,
  type PreflightElement,
  type PreflightIssue,
  type SettingSchema,
  type StepExtension,
  type StepExtensionEvidence,
  type StepExtensionResult,
} from "@axn-dev/core";
import type { AssertionResult, ParsedFlow, ParsedStep } from "@axn-dev/flow-format";
import { expandStepArgs } from "./env-expand.js";

/**
 * Engine side of step extensions (docs/flow-step-extensions.adoc): which child
 * elements go where, scoped settings, the calls around a step, and preflight.
 */

/** `<section-settings>` of one scope: section → dotted key → value. */
export type ScopeSettings = Record<string, Record<string, string>>;

export interface ClaimedElement {
  prefix: string;
  el: FlowStepElement;
}

export interface SplitElements {
  claimed: ClaimedElement[];
  /** Names the engine holds for itself; never reach a plugin or adapter. */
  reserved: FlowStepElement[];
  /** Everything else is the adapter's to read. */
  childArgs: FlowStepElement[];
}

export function splitElements(elements: FlowStepElement[] | undefined): SplitElements {
  const out: SplitElements = { claimed: [], reserved: [], childArgs: [] };
  for (const el of elements ?? []) {
    const prefix = stepExtensionPrefixOf(el.tag);
    if (prefix) out.claimed.push({ prefix, el });
    else if (FLOW_RESERVED_CHILD_TAGS.has(el.tag)) out.reserved.push(el);
    else out.childArgs.push(el);
  }
  return out;
}

/** A container's claimed elements for `recordingStop`: its own, then the first
 * element of every other extension used on a step inside it (depth-first),
 * so each extension hears of the recording once. */
export function claimedWithin(step: ParsedStep): ClaimedElement[] {
  const out = [...splitElements(step.elements).claimed];
  const seen = new Set(out.map((c) => c.prefix));
  const walk = (steps: ParsedStep[] | undefined) => {
    for (const child of steps ?? []) {
      for (const c of splitElements(child.elements).claimed) {
        if (!seen.has(c.prefix)) {
          seen.add(c.prefix);
          out.push(c);
        }
      }
      walk(child.children);
    }
  };
  walk(step.children);
  return out;
}

/** The step as an adapter sees it: its own child elements, without what extensions claimed. */
export function adapterView(step: ParsedStep): FlowAdapterStep {
  const { elements, settings: _settings, ...rest } = step;
  const { childArgs } = splitElements(elements);
  return { ...rest, ...(childArgs.length ? { childArgs } : {}) } as FlowAdapterStep;
}

/**
 * Resolves a settings section for the place a step runs. Precedence, lowest
 * first: config.yaml, flow, containers, step, `AXN_<SECTION>__…`, `--set`.
 * Plugin defaults sit below all of them and stay with the plugin.
 */
export class SettingsResolver {
  /** Schemas of loaded extensions, by section; filled by preflight. */
  readonly schemas = new Map<string, Record<string, SettingSchema>>();

  constructor(
    private readonly config: (section: string) => Record<string, unknown> | undefined,
    private readonly cli: Record<string, Record<string, unknown>> = {},
  ) {}

  resolve(section: string, scopes: (ScopeSettings | undefined)[], env: Record<string, string>): Record<string, unknown> {
    const config = this.config(section);
    const schema = this.schemas.get(section) ?? {};
    const attrs = scopes.flatMap((s) => (s?.[section] ? [expandStepArgs(s[section], env)] : []));
    const known = [...new Set([...Object.keys(schema).filter((k) => !k.split(".").includes("*")), ...leafPaths(config ?? {}), ...attrs.flatMap(Object.keys)])];
    const tree = resolveSettings({
      config,
      scopes: attrs,
      env: settingsFromEnv(section, env, known),
      cli: this.cli[section],
    });
    return coerce(tree, schema);
  }
}

function coerce(tree: Record<string, unknown>, schema: Record<string, SettingSchema>, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = coerce(v as Record<string, unknown>, schema, path);
      continue;
    }
    const type = schemaFor(schema, path)?.type;
    if (typeof v === "string" && type === "number" && Number.isFinite(Number(v))) out[k] = Number(v);
    else if (typeof v === "string" && type === "boolean" && (v === "true" || v === "false")) out[k] = v === "true";
    else out[k] = v;
  }
  return out;
}

export interface ExtendedRun {
  output: string;
  checks: AssertionResult[];
  evidence: StepExtensionEvidence[];
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

type Collected = Omit<ExtendedRun, "output">;

function collect(c: ClaimedElement, ext: StepExtension, r: StepExtensionResult | void, into: Collected, warn: (msg: string) => void): void {
  into.evidence.push(...(r?.evidence ?? []));
  if (ext.kind === "check") {
    for (const k of r?.checks ?? []) {
      into.checks.push({ that: c.el.tag, value: k.message, passed: k.passed, ...(k.actual !== undefined ? { actual: k.actual } : {}) });
    }
  } else if (r?.checks?.length) {
    warn(`<${c.el.tag}>: an observe extension returned checks; they are ignored`);
  }
}

function failed(c: ClaimedElement, ext: StepExtension, err: unknown, into: Collected, warn: (msg: string) => void): void {
  if (ext.kind === "check") into.checks.push({ that: c.el.tag, value: "", passed: false, actual: message(err) });
  else warn(`<${c.el.tag}>: ${message(err)}`);
}

/**
 * Runs `run` with the step's claimed elements around it. An `observe`
 * extension that throws only warns; a `check` extension that throws fails as
 * a check. The step's own error is rethrown once every `after` has run.
 */
export async function runWithExtensions(
  claimed: ClaimedElement[],
  step: FlowAdapterStep,
  ctx: FlowAdapterContext,
  run: () => Promise<string>,
  warn: (msg: string) => void,
): Promise<ExtendedRun> {
  const result: ExtendedRun = { output: "", checks: [], evidence: [] };
  const active: { c: ClaimedElement; ext: StepExtension; state: unknown }[] = [];
  for (const c of claimed) {
    const ext = await stepExtension(c.prefix);
    try {
      active.push({ c, ext, state: await ext.before?.(c.el, step, ctx) });
    } catch (err) {
      failed(c, ext, err, result, warn);
    }
  }
  const startMs = Date.now();
  let error: unknown;
  try {
    result.output = await run();
  } catch (err) {
    error = err;
  }
  const outcome = { output: result.output, error, startMs, endMs: Date.now() };
  for (const { c, ext, state } of active) {
    try {
      collect(c, ext, await ext.after?.(c.el, step, outcome, state, ctx), result, warn);
    } catch (err) {
      failed(c, ext, err, result, warn);
    }
  }
  if (error !== undefined) throw error;
  return result;
}

/** Hands a finished recording to the extensions claiming elements on its `<video>`. */
export async function runRecordingStop(
  claimed: ClaimedElement[],
  rec: FlowRecordingResult,
  ctx: FlowAdapterContext,
  warn: (msg: string) => void,
): Promise<Collected> {
  const result: Collected = { checks: [], evidence: [] };
  for (const c of claimed) {
    const ext = await stepExtension(c.prefix);
    try {
      collect(c, ext, await ext.recordingStop?.(c.el, rec, ctx), result, warn);
    } catch (err) {
      failed(c, ext, err, result, warn);
    }
  }
  return result;
}

/** Step types the engine runs itself; any other tag needs an adapter serving it. */
const ENGINE_STEP_TYPES: ReadonlySet<string> = new Set([
  "script", "message", "assertions", "picture", "video", "repeat", "metric", "extract",
]);

function unknownStepTag(tag: string, adapter: string | null, prefixes: Set<string>): Omit<PreflightIssue, "severity" | "where"> | undefined {
  if (adapter && hasFlowAdapter(adapter)) return undefined;
  if (adapter) return { message: `<${tag}>: adapter '${adapter}' is not installed`, hint: "install the plugin providing it, or fix adapter=" };
  const message = `unknown step <${tag}>: no installed adapter serves it`;
  if (tag.endsWith(SETTINGS_SUFFIX)) {
    return { message, hint: `<${tag}> is not a step: put it directly in <flow>, in a <video>/<repeat>/<metric>, or inside a <step>` };
  }
  const prefix = tag.split("-")[0];
  if (tag.includes("-") && prefixes.has(prefix)) {
    return { message, hint: `<${tag}> belongs to the '${prefix}' extension and goes inside a step: <step …><${tag}>…</${tag}></step>` };
  }
  const known = [...ENGINE_STEP_TYPES, "step", "usermessage", ...flowAdapterSpecs().flatMap((s) => s.tags)];
  const near = known.find((k) => editDistance(k, tag) <= 2);
  return { message, hint: near ? `did you mean <${near}>?` : `set adapter="…" on it, or install the plugin whose adapter declares the tag` };
}

export interface PreflightOptions {
  /** How the flow runs: extensions act only in adapter flows for now. */
  runs: "adapter" | "browser" | "message";
  adapterFor: (step: ParsedStep) => string | null;
  /** The script file a non-plugin `adapter=` resolves to, and where it was looked for. */
  externalAdapter?: (step: ParsedStep) => { path: string | null; searched: string[] };
  env: Record<string, string>;
  resolver: SettingsResolver;
}

interface Place {
  where: string;
  scope: FlowScopeKind;
  scopes: (ScopeSettings | undefined)[];
}

/**
 * Checks a flow before anything starts: settings against each extension's
 * schema, elements no plugin claims, then each extension's and adapter's own
 * preflight. Loads every extension the flow names.
 */
export async function preflightFlow(flow: ParsedFlow, opts: PreflightOptions): Promise<PreflightIssue[]> {
  const issues: PreflightIssue[] = [];
  const root = `flow '${flow.name}'`;
  const prefixes = new Set(stepExtensionSpecs().map((s) => s.prefix));
  const extensions = new Map<string, StepExtension>();
  const load = async (prefix: string) => {
    if (!extensions.has(prefix)) {
      const ext = await stepExtension(prefix);
      extensions.set(prefix, ext);
      if (ext.settings) opts.resolver.schemas.set(prefix, ext.settings);
    }
    return extensions.get(prefix)!;
  };
  for (const prefix of prefixes) await load(prefix);

  for (const attr of flow.unknownAttributes ?? []) {
    const prefix = attr.split("-")[0];
    issues.push(prefixes.has(prefix)
      ? { severity: "error", where: root, message: `unknown attribute '${attr}' on <flow>`, hint: `settings go in <${prefix}-settings ${attr.slice(prefix.length + 1)}="…"/>` }
      : { severity: "warning", where: root, message: `unknown attribute '${attr}' on <flow> is ignored` });
  }

  const elementsBy = new Map<string, PreflightElement[]>();
  const adapterSteps = new Map<string, FlowAdapterPreflightStep[]>();
  let usesExtensions = false;

  const checkPlace = (settings: ScopeSettings | undefined, elements: FlowStepElement[] | undefined, place: Place) => {
    for (const [section, attrs] of Object.entries(settings ?? {})) {
      if (!prefixes.has(section)) {
        issues.push({ severity: "warning", where: place.where, message: `<${section}-settings>: no installed plugin claims '${section}'`, hint: "an adapter may still read it; otherwise check the plugin is installed" });
        continue;
      }
      usesExtensions = true;
      const schema = extensions.get(section)?.settings;
      if (schema) issues.push(...checkSettings(attrs, schema, place.scope, place.where, section));
    }
    const split = splitElements(elements);
    for (const el of split.reserved) {
      issues.push({ severity: "warning", where: place.where, message: `<${el.tag}> is reserved for the engine and ignored` });
    }
    for (const el of split.childArgs) {
      const dash = el.tag.indexOf("-");
      if (dash > 0) {
        issues.push({ severity: "warning", where: place.where, message: `<${el.tag}>: no installed plugin claims '${el.tag.slice(0, dash)}'; the adapter gets it as a child element` });
      }
    }
    for (const { prefix, el } of split.claimed) {
      usesExtensions = true;
      const list = elementsBy.get(prefix) ?? [];
      list.push({ element: el, scope: place.scope, where: place.where, settings: opts.resolver.resolve(prefix, place.scopes, opts.env) });
      elementsBy.set(prefix, list);
    }
  };

  checkPlace(flow.settings, undefined, { where: root, scope: "flow", scopes: [flow.settings] });

  const walk = (steps: ParsedStep[], parent: string, scopes: (ScopeSettings | undefined)[]) => {
    steps.forEach((step, i) => {
      const label = step.name ?? step.description ?? step.args?.action ?? step.src ?? "";
      const container = step.type === "video" || step.type === "repeat" || step.type === "metric";
      const where = container
        ? `${parent} > ${step.type}${label ? ` "${label}"` : ""}`
        : `${parent} > step ${i + 1}${label ? ` "${label}"` : ""}`;
      const own = [...scopes, step.settings];
      checkPlace(step.settings, step.elements, { where, scope: container ? "container" : "step", scopes: own });
      if (container) {
        if (step.type !== "video" && splitElements(step.elements).claimed.length) {
          issues.push({ severity: "warning", where, message: `extension elements on <${step.type}> are ignored; only <video> and steps run them` });
        }
        walk(step.children ?? [], where, own);
        return;
      }
      const adapter = opts.adapterFor(step);
      if (!ENGINE_STEP_TYPES.has(step.type)) {
        const issue = unknownStepTag(step.type, adapter, prefixes);
        if (issue) issues.push({ severity: "error", where, ...issue });
      } else if (step.type === "script" && step.adapter && step.adapter !== "tsAdapter" && !hasFlowAdapter(step.adapter) && opts.externalAdapter) {
        const file = opts.externalAdapter(step);
        if (!file.path) {
          issues.push({
            severity: "error",
            where,
            message: `adapter '${step.adapter}' is neither an installed plugin nor a script file`,
            hint: `looked for: ${file.searched.join(", ")}`,
          });
        }
      }
      if (adapter) {
        const list = adapterSteps.get(adapter) ?? [];
        list.push({ step: adapterView(step), where });
        adapterSteps.set(adapter, list);
      }
    });
  };
  walk(flow.steps, root, [flow.settings]);

  if (usesExtensions && opts.runs !== "adapter") {
    issues.push({ severity: "warning", where: root, message: `step extensions run only in adapter flows; this ${opts.runs} flow ignores them` });
  }

  const envNames = Object.keys(opts.env).filter((k) => opts.env[k] !== undefined && opts.env[k] !== "");
  for (const [prefix, elements] of elementsBy) {
    const ext = extensions.get(prefix)!;
    try {
      issues.push(...((await ext.preflight?.({ flowName: flow.name, elements, envNames })) ?? []));
    } catch (err) {
      issues.push({ severity: "error", where: root, message: `step extension '${prefix}' preflight failed: ${message(err)}` });
    }
  }
  for (const [name, steps] of adapterSteps) {
    if (!hasFlowAdapter(name)) continue;
    try {
      const adapter = await flowAdapter(name);
      issues.push(...((await adapter.preflight?.(steps)) ?? []));
    } catch (err) {
      issues.push({ severity: "error", where: root, message: `adapter '${name}' preflight failed: ${message(err)}` });
    }
  }
  return issues;
}

const MARK = { error: "\x1b[31m✗ error\x1b[0m", warning: "\x1b[33m! warning\x1b[0m", info: "\x1b[36mi info\x1b[0m" } as const;

export function formatIssue(issue: PreflightIssue): string {
  return `${MARK[issue.severity]}  ${issue.where}: ${issue.message}${issue.hint ? `\n           ${issue.hint}` : ""}`;
}

/** Whether the issues stop the run: errors always, warnings under --strict. */
export function preflightBlocks(issues: PreflightIssue[], strict: boolean): boolean {
  return issues.some((i) => i.severity === "error" || (strict && i.severity === "warning"));
}
