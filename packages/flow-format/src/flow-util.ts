import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { XMLParser } from "fast-xml-parser";
import { getWorktreeInfo, getWorktreeInfoAsync, flowDirNames, FLOW_RESERVED_STEP_NAMES, settingsSectionOf, stepExtensionPrefixOf, type FlowStepElement } from "@axn-dev/core";
import type { AxnDevConfig } from "@axn-dev/core";
import { validateFlow } from "./flow-validation.js";
import { loadFlowsFromFeatureFile } from "./flow-gherkin.js";

export interface ParsedModel {
  provider: string;
  name: string;
}

export interface ParsedAssertion {
  that: string;
  value: string;
  /** Optional human-readable description for the assertion (manual flows/reporting) */
  description?: string;
  /** that="llm": judge rubric — defaults to `value` when omitted */
  prompt?: string;
  /** that="llm": judge to evaluate with — "ollama/<model>", "openai/<model>",
   * or an http(s):// binary judge endpoint. Falls back to $AXN_JUDGE. */
  judge?: string;
  /** that="screenshot": CSS selector — capture only this element (omit = whole page) */
  selector?: string;
  /** that="screenshot": page URL, supports ${VAR} expansion (defaults to BASE_URL) */
  url?: string;
  /** that="screenshot": capture the full scrollable page instead of the viewport */
  fullPage?: boolean;
  /** that="screenshot": max fraction of differing pixels (0..1, default 0.01) */
  maxDiff?: number;
  /** that="screenshot": per-pixel color threshold (0..1, default 0.1) */
  threshold?: number;
  /** that="screenshot": browser viewport as "WxH" (default 1280x800) */
  viewport?: string;
  /** that="screenshot": settle wait — ms ("500") or a CSS selector to wait for */
  wait?: string;
  /** evaluate against output produced since the previous assertion only —
   *  the "window" — instead of the full accumulated output */
  fresh?: boolean;
  /** that="script": path to a ts/js assertion script (relative to the flow
   *  file); it gets the output under test as $AXN_OUTPUT, exit 0 = pass */
  src?: string;
  /** that="duration"/"metric": lower bound (ms for duration) */
  min?: number;
  /** that="duration"/"metric": upper bound (defaults to numeric `value`) */
  max?: number;
  /** that="metric": name of the recorded metric to bound */
  name?: string;
}

export function parseAssertAttrs(attrs: Record<string, any>, text?: string): ParsedAssertion {
  const num = (v: any): number | undefined => (v === undefined ? undefined : Number(v));
  return {
    that: String(attrs.that ?? ""),
    value: attrs.value !== undefined ? String(attrs.value) : "",
    description: attrs.description ?? attrs.desc ?? (text || undefined),
    prompt: attrs.prompt !== undefined ? String(attrs.prompt) : undefined,
    judge: attrs.judge !== undefined ? String(attrs.judge) : undefined,
    fresh: attrs.fresh === true || String(attrs.fresh) === "true" || attrs.fresh === "" || undefined,
    src: attrs.src !== undefined ? String(attrs.src) : undefined,
    min: num(attrs.min),
    max: num(attrs.max),
    name: attrs.name !== undefined ? String(attrs.name) : undefined,
    selector: attrs.selector !== undefined ? String(attrs.selector) : undefined,
    url: attrs.url !== undefined ? String(attrs.url) : undefined,
    fullPage: attrs.fullPage === true || String(attrs.fullPage) === "true" || undefined,
    maxDiff: num(attrs.maxDiff),
    threshold: num(attrs.threshold),
    viewport: attrs.viewport !== undefined ? String(attrs.viewport) : undefined,
    wait: attrs.wait !== undefined ? String(attrs.wait) : undefined,
  };
}

export interface ParsedReadiness {
  service?: string;
  path?: string;
  port?: string;
  method?: string;
  expected?: string;
  timeout?: string;
}

export interface ParsedScenario {
  name: string;
  service: string;
  adapter: string;
  project?: string;
  workingDirectory?: string;
  branch?: string;
  /** Base URL of an already-running deployment (any platform — k8s, VM, …).
   * When set, no local scenario is resolved or started; the env gets
   * BASE_URL=<url> and readiness probes address the URL directly. ${VAR}
   * references expand against process + flow env. --base-url overrides it. */
  url?: string;
  readiness: ParsedReadiness[];
  orchestrator?: string;
}

export interface ParsedStep {
  /** Engine tags: "message" (<usermessage>), "script" (<step>/<script>),
   * "assertions", "picture", "video" (evidence steps). Any other value is a
   * custom XML tag routed to the flow adapter that declared it
   * (axn-dev.flowAdapters manifest). */
  type: string;
  /** Optional human-readable description shown in the serve flow view */
  description?: string;
  value?: string;
  src?: string;
  lang?: string;
  runner?: string;
  /** Per-step arguments passed through to the script/orchestrator */
  args?: Record<string, string>;
  /** Override the scenario adapter for this step */
  adapter?: string;
  /** type === "assertions": the block's asserts. On producing steps: nested
   *  <assert>/<assertions> children that evaluate this step's own output
   *  (the step is the explicit subject under test) */
  assertions?: ParsedAssertion[];
  /** picture/video: artifact name (required for evidence steps);
   *  metric/stopwatch: the measurement id */
  name?: string;
  /** picture: CSS selector — clip the screenshot to this element */
  selector?: string;
  /** picture: capture the full scrollable page instead of the viewport */
  fullPage?: boolean;
  /** video: steps recorded by this segment */
  children?: ParsedStep[];
  /** video: trace="true|false" — also write a Playwright trace of the segment.
   *  Absent: --trace / --no-trace, else `flow.trace` in config.yaml, decides. */
  trace?: boolean;
  /** repeat: number of iterations the children run */
  num?: number;
  /** repeat: minimum success rate (0..1) required for the block to pass */
  success?: number;
  /** extract: element attribute to read — "text" (default), "value", "html",
   *  or any attribute name */
  attr?: string;
  /** extract: page URL for standalone (no-orchestrator) reads; ${VAR} allowed,
   *  defaults to BASE_URL */
  url?: string;
  /** metric: metric names to collect over the children (from collect="a,b").
   *  Defaults to ["duration"]; <stopwatch> is sugar for collect="duration". */
  collect?: string[];
  /** Child elements other than asserts and settings, in document order. On a
   *  container only those a step extension claims (the rest are its steps). */
  elements?: FlowStepElement[];
  /** `<section-settings>` written here: section → dotted key → value. */
  settings?: Record<string, Record<string, string>>;
}

export interface ParsedFlow {
  name: string;
  description?: string;
  scenarios: ParsedScenario[];
  orchestrator?: string;
  /** Execution engine: 'axn' (orchestrator/script engine, default) or 'pw'
   * (Playwright Test runner). From <flow runner="pw"> or the file-level
   * <flows runner="pw"> default; --runner / AXN_FLOW_RUNNER override it. */
  runner?: string;
  /** Default step adapter (<flow adapter="x">) — applied to script steps
   * lacking adapter= at parse time. */
  adapter?: string;
  /** Default deployment URL (<flow base-url="https://…">) — scenario-less
   * flows pointing at a deployed target. Scenario url= and --base-url
   * take precedence over it. */
  baseUrl?: string;
  models: ParsedModel[];
  env: Record<string, string>;
  /** Vars removed from the inherited env — `<var name="X" unset/>`, or a
   * `~`/null value in .feature frontmatter env / Examples rows. Applied
   * after env at every merge into the flow's runtime env. */
  envUnset?: string[];
  toolMode?: string;
  useDocker?: boolean;
  userMessage: string;
  steps: ParsedStep[];
  assertions: ParsedAssertion[];
  tags?: string[];
  /** `<section-settings>` written directly in <flow>. */
  settings?: Record<string, Record<string, string>>;
  /** Attributes on <flow> the engine does not know; preflight reports them. */
  unknownAttributes?: string[];
}

export interface AssertionResult {
  that: string;
  value: string;
  passed: boolean;
  actual?: string;
  /** Human-readable description for the assertion (manual flows/reporting) */
  description?: string;
  /** User-supplied notes (manual flows) */
  notes?: string;
  /** that="repeat": per-iteration stats of a repeat block */
  repeat?: {
    runs: number;
    succeeded: number;
    needed: number;
    failures: string[];
  };
}

/** Step-level result for manual flow executions. */
export interface ManualStepResult {
  stepIndex: number;
  stepDescription?: string;
  stepType?: string;
  /** Observed response/output for this step */
  response?: string;
  passed: boolean;
  notes?: string;
}

/** A named measurement recorded by a <metric>/<stopwatch> block or emitted
 * by a step via an `AXN_METRIC` line — one entry per collected metric per
 * block/step execution (a block inside <repeat> yields entries per
 * iteration). */
export interface MetricRecord {
  /** <metric id="..."> / <stopwatch id="...">, or the emitting step's name */
  id: string;
  /** Metric name: "duration" (built-in), a plugin collector name, or the
   * name declared on an AXN_METRIC line */
  name: string;
  value: number;
  /** Unit label ("ms", "s", "mb", …) as declared by the collector/emitter */
  unit?: string;
  /** Per-run samples behind `value` (emitted metrics) — compare reports
   *  medians/spread when present */
  samples?: number[];
  /** Direction hint for comparisons: is a smaller or larger value better? */
  better?: "lower" | "higher" | "none";
  /** Free-form description (emitted metrics) */
  description?: string;
}

/** Line prefix marking an emitted metric in step output. The rest of the
 * line is a JSON object: AXN_METRIC {"name":"x","value":1,"unit":"ms",…}.
 * Works for every adapter kind — plugin adapters also have ctx.emitMetric. */
export const AXN_METRIC_PREFIX = "AXN_METRIC";

/** A metric an adapter/step emits, before the engine wraps it in a
 * MetricRecord. */
export interface EmittedMetric {
  name: string;
  value: number;
  unit?: string;
  samples?: number[];
  better?: "lower" | "higher" | "none";
  description?: string;
}

/** Parse one output line; returns the metric when the line is a valid
 * `AXN_METRIC {json}` line, else null. */
export function parseMetricLine(line: string): EmittedMetric | null {
  const t = line.trim();
  if (!t.startsWith(AXN_METRIC_PREFIX)) return null;
  const rest = t.slice(AXN_METRIC_PREFIX.length).trim();
  if (!rest.startsWith("{")) return null;
  try {
    const m = JSON.parse(rest) as Record<string, unknown>;
    if (typeof m.name !== "string" || !m.name) return null;
    const value = typeof m.value === "number" ? m.value : Number(m.value);
    if (!isFinite(value)) return null;
    const out: EmittedMetric = { name: m.name, value };
    if (typeof m.unit === "string") out.unit = m.unit;
    if (Array.isArray(m.samples) && m.samples.every((s) => typeof s === "number" && isFinite(s))) {
      out.samples = m.samples as number[];
    }
    if (m.better === "lower" || m.better === "higher" || m.better === "none") out.better = m.better;
    if (typeof m.description === "string") out.description = m.description;
    return out;
  } catch {
    return null;
  }
}

/** Lift all `AXN_METRIC` lines out of step output. Returns the output with
 * the lines removed (assertions/`contains` never see them) plus the parsed
 * metrics, deduped by name — the last line for a name wins (steps emitting
 * per iteration carry their series in `samples`). */
export function extractEmittedMetrics(output: string): { output: string; metrics: EmittedMetric[] } {
  if (!output.includes(AXN_METRIC_PREFIX)) return { output, metrics: [] };
  const kept: string[] = [];
  const byName = new Map<string, EmittedMetric>();
  for (const line of output.split("\n")) {
    const m = parseMetricLine(line);
    if (m) byName.set(m.name, m);
    else kept.push(line);
  }
  return { output: kept.join("\n"), metrics: [...byName.values()] };
}

/** A captured evidence artifact: a screenshot, a video segment, the
 * Playwright trace of a segment, or its captions (.srt of step descriptions). */
export interface EvidenceArtifact {
  kind: "picture" | "video" | "trace" | "captions" | "file";
  /** Artifact name from the flow (e.g. "after-login") */
  name: string;
  /** Absolute path of the captured file */
  path: string;
  /** Step the artifact belongs to (manual runs / failure attachments) */
  stepIndex?: number;
}

export interface FlowResult {
  flow: string;
  model: ParsedModel;
  passed: boolean;
  assertions: AssertionResult[];
  response?: string;
  error?: string;
  exitCode?: number;
  /** Wall-clock duration of the run. Omitted for manual executions. */
  durationMs?: number;
  /** Step-level results for manual flow executions */
  manualSteps?: ManualStepResult[];
  /** <metric>/<stopwatch> measurements, in completion order */
  metrics?: MetricRecord[];
  /** Evidence captured during the run (screenshots, video segments) */
  evidence?: EvidenceArtifact[];
  /** --interactive: what happened at each gated top-level step. Present
   * only on interactive runs, so a report shows the run was driven by hand. */
  interactive?: InteractiveStepRecord[];
}

export interface InteractiveStepRecord {
  index: number;
  label: string;
  outcome: "ran" | "skipped";
  /** Failure reason of every attempt that failed before the outcome. */
  failedAttempts: string[];
}

export interface GitInfo {
  /** Current branch, or null on detached HEAD */
  branch: string | null;
  /** HEAD commit hash at report time */
  commit: string;
  /** True when `git status --porcelain` is empty (no tracked or untracked changes) */
  clean: boolean;
}

export interface FlowReport {
  timestamp: string;
  /** Wall-clock duration of the whole run (incl. scenario startup). */
  durationMs?: number;
  /** --label run tag — lets `flow compare`/`history` address stored runs. */
  label?: string;
  /** Git context of the repo the flows live in — omitted outside a work tree. */
  git?: GitInfo;
  flows: FlowResult[];
}

/** Git context for reports — null when `dir` is not inside a git work tree
 * (or git is unavailable), so callers can simply omit the field. */
export function gitInfoFor(dir: string): GitInfo | null {
  const run = (args: string[]): string | null => {
    try {
      return execFileSync("git", ["-C", dir, ...args], {
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      }).trim();
    } catch {
      return null;
    }
  };
  const inside = run(["rev-parse", "--is-inside-work-tree"]);
  const commit = run(["rev-parse", "HEAD"]);
  if (inside !== "true" || !commit) return null;
  const branch = run(["symbolic-ref", "--short", "-q", "HEAD"]);
  const status = run(["status", "--porcelain"]);
  return { branch: branch || null, commit, clean: status === "" };
}

/** Normalize a runner name ('legacy' → 'axn'). Throws on unknown values. */
export function normalizeRunnerName(value?: string | null): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "legacy") return "axn";
  if (value !== "axn" && value !== "pw") {
    throw new Error(`Unknown flow runner '${value}' — expected 'axn' or 'pw'`);
  }
  return value;
}

const flowXmlArrays = new Set([
  "flow", "scenario", "model", "assert", "step", "script",
  "var", "readiness", "tag", "picture", "video", "repeat", "extract", "stopwatch", "metric",
]);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  textNodeName: "#text",
  parseTagValue: true,
  trimValues: true,
  // Bare attributes (<var unset/>) — without this they are dropped silently.
  allowBooleanAttributes: true,
  isArray: (name) => flowXmlArrays.has(name),
});

/**
 * Ordered parser — used to recover the document order of <steps> children
 * (usermessage / step / script / assertions blocks), which the flat parse loses.
 */
const orderParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  textNodeName: "#text",
  preserveOrder: true,
  // Untrimmed and unconverted, so element markup keeps the author's spacing and "6.40" stays "6.40";
  // nodeText and nodeAttrs trim per value, as the trimming parse did.
  trimValues: false,
  parseTagValue: false,
  isArray: (name) => flowXmlArrays.has(name),
});

interface OrderedNode {
  [tag: string]: OrderedNode[] | string | Record<string, string> | undefined;
  ":@"?: Record<string, string>;
}

function nodeAttrs(node: OrderedNode): Record<string, string> {
  const attrs = (node[":@"] as Record<string, string> | undefined) ?? {};
  return Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, String(v).trim()]));
}

function nodeText(node: OrderedNode, tag: string): string {
  const children = node[tag] as OrderedNode[] | undefined;
  if (!children) return "";
  const text = children
    .map((c) => (typeof c === "object" && "#text" in c ? String(c["#text"]).trim() : ""))
    .join("")
    .trim();
  return text;
}

/** The tag name of an ordered-parse element node, or null for
 * text/comment/attribute nodes. */
function elementTag(node: OrderedNode): string | null {
  for (const k of Object.keys(node)) {
    if (k === ":@" || k.startsWith("#") || k.startsWith("?")) continue;
    if (Array.isArray(node[k])) return k;
  }
  return null;
}

const escapeXml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function serializeOrdered(nodes: OrderedNode[]): string {
  const pieces: string[] = [];
  for (const n of nodes) {
    if ("#text" in n) {
      pieces.push(escapeXml(String(n["#text"])));
      continue;
    }
    const t = elementTag(n);
    if (!t) continue;
    const attrs = Object.entries(nodeAttrs(n)).map(([k, v]) => ` ${k}="${escapeXml(v).replace(/"/g, "&quot;")}"`).join("");
    const inner = serializeOrdered(n[t] as OrderedNode[]);
    pieces.push(inner ? `<${t}${attrs}>${inner}</${t}>` : `<${t}${attrs}/>`);
  }
  return pieces.join("").replace(/\s+/g, " ").trim();
}

function toElement(node: OrderedNode, tag: string): FlowStepElement {
  const inner = node[tag] as OrderedNode[];
  const kids = inner.flatMap((c) => {
    const t = elementTag(c);
    return t ? [toElement(c, t)] : [];
  });
  const text = nodeText(node, tag);
  const markup = kids.length ? serializeOrdered(inner) : "";
  return {
    tag,
    attrs: { ...nodeAttrs(node) },
    ...(text ? { text } : {}),
    ...(markup ? { markup } : {}),
    ...(kids.length ? { childArgs: kids } : {}),
  };
}

function addSettings(into: Record<string, Record<string, string>>, section: string, attrs: Record<string, string>): void {
  // An empty element clears what was set before it in the same place
  into[section] = Object.keys(attrs).length === 0 ? {} : { ...(into[section] ?? {}), ...attrs };
}

/** A step's child elements other than its asserts: settings apart, the rest in order. */
function stepChildren(children: OrderedNode[] | undefined): Pick<ParsedStep, "elements" | "settings"> {
  const elements: FlowStepElement[] = [];
  const settings: Record<string, Record<string, string>> = {};
  for (const c of children ?? []) {
    const tag = elementTag(c);
    if (!tag || tag === "assert" || tag === "assertions") continue;
    const section = settingsSectionOf(tag);
    if (section) addSettings(settings, section, nodeAttrs(c));
    else elements.push(toElement(c, tag));
  }
  return {
    ...(elements.length ? { elements } : {}),
    ...(Object.keys(settings).length ? { settings } : {}),
  };
}

/** A container's children: its steps, and the settings and extension elements written among them. */
function containerChildren(children: OrderedNode[]): Pick<ParsedStep, "children" | "elements" | "settings"> {
  const steps: ParsedStep[] = [];
  const elements: FlowStepElement[] = [];
  const settings: Record<string, Record<string, string>> = {};
  for (const c of children) {
    const tag = elementTag(c);
    const section = tag ? settingsSectionOf(tag) : undefined;
    if (tag && section) addSettings(settings, section, nodeAttrs(c));
    else if (tag && stepExtensionPrefixOf(tag)) elements.push(toElement(c, tag));
    else {
      const step = stepNodeToParsedStep(c);
      if (step) steps.push(step);
    }
  }
  return {
    children: steps,
    ...(elements.length ? { elements } : {}),
    ...(Object.keys(settings).length ? { settings } : {}),
  };
}

/** Convert one ordered-parse node inside <steps> to a ParsedStep. Returns
 * null for non-element nodes (text, comments). */
/** Nested <assert>/<assertions> children of a step node — step-scoped
 * asserts that evaluate only that step's own output. */
function nestedAsserts(children: OrderedNode[] | undefined): ParsedAssertion[] {
  const out: ParsedAssertion[] = [];
  for (const c of children ?? []) {
    if (c.assert !== undefined) {
      out.push(parseAssertAttrs(nodeAttrs(c), nodeText(c, "assert") || undefined));
    } else if (c.assertions !== undefined) {
      const blockAttrs = nodeAttrs(c);
      const blockFresh = blockAttrs.fresh === "true" || blockAttrs.fresh === "";
      const blockDesc = blockAttrs.description ?? blockAttrs.desc ?? nodeText(c, "assertions") ?? undefined;
      for (const a of (c.assertions as OrderedNode[]).filter((x) => x.assert !== undefined)) {
        const parsed = parseAssertAttrs(nodeAttrs(a), nodeText(a, "assert") || undefined);
        out.push({
          ...parsed,
          fresh: parsed.fresh ?? (blockFresh || undefined),
          description: parsed.description ?? blockDesc,
        });
      }
    }
  }
  return out;
}

function stepNodeToParsedStep(child: OrderedNode): ParsedStep | null {
  const attrs = nodeAttrs(child);
  const desc = attrs.description ?? attrs.desc;

  if (child.usermessage !== undefined) {
    const text = nodeText(child, "usermessage");
    const value = attrs.value ?? text;
    const description = desc || (attrs.value ? text : undefined);
    const nested = nestedAsserts(child.usermessage as OrderedNode[]);
    return {
      type: "message", value, description, adapter: attrs.adapter, assertions: nested.length ? nested : undefined,
      ...stepChildren(child.usermessage as OrderedNode[]),
    };
  }

  if (child.step !== undefined || child.script !== undefined) {
    const tag = child.step !== undefined ? "step" : "script";
    const text = nodeText(child, tag);
    const src = attrs.src ?? attrs.script;
    const hasSource = !!src || !!attrs.value;
    const stepValue = hasSource ? (attrs.value || undefined) : (text || undefined);
    const stepArgs: Record<string, string> = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (["src", "script", "description", "desc", "lang", "runner", "adapter", "value"].includes(k)) continue;
      stepArgs[k] = v;
    }
    const nested = nestedAsserts(child[tag] as OrderedNode[]);
    return {
      type: "script",
      description: desc || (hasSource ? text || undefined : undefined),
      src,
      lang: attrs.lang,
      runner: attrs.runner,
      args: stepArgs,
      adapter: attrs.adapter,
      value: stepValue,
      assertions: nested.length ? nested : undefined,
      ...stepChildren(child[tag] as OrderedNode[]),
    };
  }

  // A bare <assert> between steps is sugar for a one-assertion block.
  if (child.assert !== undefined) {
    return {
      type: "assertions",
      assertions: [parseAssertAttrs(attrs, nodeText(child, "assert") || undefined)],
    };
  }

  if (child.picture !== undefined) {
    return {
      type: "picture",
      name: attrs.name,
      adapter: attrs.adapter,
      selector: attrs.selector,
      fullPage: attrs.fullPage === "true" || attrs.fullPage === "",
      description: desc || nodeText(child, "picture") || undefined,
    };
  }

  if (child.video !== undefined) {
    const inner = containerChildren(child.video as OrderedNode[]);
    const trace = attrs.trace === undefined ? undefined : String(attrs.trace);
    if (trace !== undefined && trace !== "true" && trace !== "false") {
      throw new Error(`<video name="${attrs.name}">: trace must be "true" or "false", got "${trace}"`);
    }
    return {
      type: "video",
      name: attrs.name,
      ...inner,
      ...(trace !== undefined ? { trace: trace === "true" } : {}),
      description: desc || undefined,
    };
  }

  if (child.extract !== undefined) {
    if (!attrs.selector) {
      throw new Error(`<extract> requires a 'selector' attribute`);
    }
    const nested = nestedAsserts(child.extract as OrderedNode[]);
    return {
      type: "extract",
      name: attrs.name,
      selector: attrs.selector,
      attr: attrs.attr,
      url: attrs.url,
      description: desc || nodeText(child, "extract") || undefined,
      assertions: nested.length ? nested : undefined,
    };
  }

  if (child.repeat !== undefined) {
    const inner = containerChildren(child.repeat as OrderedNode[]);
    return {
      type: "repeat",
      num: parseRepeatNum(attrs.num),
      success: parseRepeatSuccess(attrs.success),
      ...inner,
      description: desc || nodeText(child, "repeat") || undefined,
    };
  }

  // <metric> measures the wrapped steps via named collectors;
  // <stopwatch> is sugar for <metric collect="duration">.
  if (child.metric !== undefined || child.stopwatch !== undefined) {
    const tag = child.metric !== undefined ? "metric" : "stopwatch";
    const inner = containerChildren(child[tag] as OrderedNode[]);
    const collect = (attrs.collect ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      type: "metric",
      name: attrs.id ?? attrs.name,
      collect: collect.length > 0 ? collect : ["duration"],
      ...inner,
      description: desc || undefined,
    };
  }

  if (child.assertions !== undefined) {
    const blockFresh = attrs.fresh === "true" || attrs.fresh === "";
    const blockDesc = desc || nodeText(child, "assertions") || undefined;
    const assertNodes = (child.assertions as OrderedNode[]).filter((a) => a.assert !== undefined);
    return {
      type: "assertions",
      description: blockDesc,
      assertions: assertNodes.map((a) => {
        const parsed = parseAssertAttrs(nodeAttrs(a), nodeText(a, "assert") || undefined);
        return {
          ...parsed,
          fresh: parsed.fresh ?? (blockFresh || undefined),
          description: parsed.description ?? blockDesc,
        };
      }),
    };
  }

  // Custom tag — routed to the flow adapter declaring it. Attributes pass
  // through as step args (minus the adapter/selector keys).
  const tag = elementTag(child);
  if (!tag) return null;
  if (FLOW_RESERVED_STEP_NAMES.has(tag)) {
    throw new Error(
      `<${tag}> is a reserved flow element — it cannot be used as a custom step tag inside <steps>`
    );
  }
  const text = nodeText(child, tag);
  const nested = nestedAsserts((child as Record<string, unknown>)[tag] as OrderedNode[]);
  const stepArgs: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (["src", "script", "description", "desc", "adapter", "value"].includes(k)) continue;
    stepArgs[k] = v;
  }
  return {
    type: tag,
    description: desc || (attrs.value ? text : undefined) || undefined,
    value: attrs.value ?? (text || undefined),
    src: attrs.src ?? attrs.script,
    adapter: attrs.adapter,
    args: stepArgs,
    assertions: nested.length ? nested : undefined,
    ...stepChildren((child as Record<string, unknown>)[tag] as OrderedNode[]),
  };
}

/** <repeat num="N"> — required positive integer iteration count. */
function parseRepeatNum(v: string | undefined): number {
  const n = parseInt(v ?? "", 10);
  if (!v || isNaN(n) || n < 1) {
    throw new Error(`<repeat> requires a positive integer 'num' attribute (got '${v ?? ""}')`);
  }
  return n;
}

/** <repeat success="R"> — minimum success rate. Accepts 0–1 ("0.8") or a
 * percent ("80", "80%"). Defaults to 1 (every iteration must pass). */
function parseRepeatSuccess(v: string | undefined): number {
  if (v === undefined) return 1;
  const n = Number(v.trim().replace(/%$/, ""));
  if (isNaN(n)) {
    throw new Error(`<repeat success="${v}"> must be a rate 0–1 or a percent (e.g. "0.8" or "80%")`);
  }
  const rate = n > 1 ? n / 100 : n;
  if (rate <= 0 || rate > 1) {
    throw new Error(`<repeat success="${v}"> out of range — expected (0,1] or 1–100%`);
  }
  return rate;
}

/**
 * Extract the ordered <steps> children of the i-th <flow> from an ordered
 * (preserveOrder) parse of the same XML document. Returns null if the shapes
 * don't line up — callers fall back to the flat parse.
 */
function orderedStepsForFlow(orderedDoc: OrderedNode[], flowIndex: number): ParsedStep[] | null {
  const stepsChildren = orderedStepsChildren(orderedDoc, flowIndex);
  if (!stepsChildren) return null;

  const steps: ParsedStep[] = [];
  for (const child of stepsChildren) {
    const step = stepNodeToParsedStep(child);
    if (step) steps.push(step);
  }
  return steps;
}

const FLOW_ATTRIBUTES = new Set(["name", "description", "orchestrator", "runner", "adapter", "base-url", "baseUrl", "include"]);

/** `<section-settings>` written directly in the i-th <flow>, and its unknown attributes. */
function orderedFlowExtras(orderedDoc: OrderedNode[], flowIndex: number): Pick<ParsedFlow, "settings" | "unknownAttributes"> {
  const flowsNode = orderedDoc.find((n) => n.flows !== undefined)?.flows as OrderedNode[] | undefined;
  const flowNode = (flowsNode ?? []).filter((n) => n.flow !== undefined)[flowIndex];
  if (!flowNode) return {};
  const settings: Record<string, Record<string, string>> = {};
  for (const c of (flowNode.flow as OrderedNode[]) ?? []) {
    const tag = elementTag(c);
    const section = tag ? settingsSectionOf(tag) : undefined;
    if (section) addSettings(settings, section, nodeAttrs(c));
  }
  const unknown = Object.keys(nodeAttrs(flowNode)).filter((a) => !FLOW_ATTRIBUTES.has(a));
  return {
    ...(Object.keys(settings).length ? { settings } : {}),
    ...(unknown.length ? { unknownAttributes: unknown } : {}),
  };
}

/** The ordered step stream of the i-th <flow>: <steps> children plus
 *  <assertions>/<assert> blocks written directly under <flow>, in document
 *  order. null when the flow can't be found. */
function orderedStepsChildren(orderedDoc: OrderedNode[], flowIndex: number): OrderedNode[] | null {
  const flowsNode = orderedDoc.find((n) => n.flows !== undefined)?.flows as OrderedNode[] | undefined;
  const flowNodes = (flowsNode ?? []).filter((n) => n.flow !== undefined);
  const flowChildren = flowNodes[flowIndex]?.flow as OrderedNode[] | undefined;
  if (!flowChildren) return null;
  // The ordered step stream: <steps> unwraps its children in place;
  // <assertions>/<assert> written directly under <flow> (legacy placement,
  // usually after </steps>) join the stream at their document position —
  // other flow children (scenarios, setup, tags, env, ...) are metadata.
  const out: OrderedNode[] = [];
  for (const child of flowChildren) {
    if (child.steps !== undefined) {
      out.push(...((child.steps as OrderedNode[] | undefined) ?? []));
    } else if (child.assertions !== undefined) {
      out.push(child);
    } else if (child.assert !== undefined) {
      // Bare <assert> — wrap as a one-assertion block so it reuses the
      // <assertions> mapping (and isn't mistaken for a custom step tag).
      out.push({ assertions: [child] });
    }
  }
  return out;
}

// ── Reusable step files ────────────────────────────────────────────────────
//
// A step file is an .xml file containing exactly one step element:
//   steps/login.xml   →   <step src="ft-login.ts"/>
// It is bound from a flow by name (file basename minus .xml) or by path:
//   <step action="login"/>              searches the step dirs for login.xml
//   <step file="steps/login.xml"/>      explicit path, relative to the flow
// Step dirs: the flow's own dir, its steps/ subdir, plus every dir listed in
// an include="dirA,dirB" attribute on <flows>, <flow> or <steps>.

/** Collect include="..." specs from <flows>, <flow> and <steps> (ordered
 * parse first, flat parse as fallback/merge). */
function collectStepIncludes(
  parsed: any,
  rawFlow: any,
  orderedDoc: OrderedNode[] | null,
  flowIndex: number
): string[] {
  const specs: string[] = [];
  const push = (v: unknown) => {
    if (typeof v !== "string") return;
    for (const part of v.split(",")) {
      const t = part.trim();
      if (t) specs.push(t);
    }
  };

  push(parsed?.flows?.include);
  push(rawFlow?.include);
  if (rawFlow?.steps && typeof rawFlow.steps === "object") push(rawFlow.steps.include);

  if (orderedDoc) {
    const flowsNode = orderedDoc.find((n) => n.flows !== undefined);
    const flowNodes = ((flowsNode?.flows as OrderedNode[] | undefined) ?? []).filter(
      (n) => n.flow !== undefined
    );
    const flowNode = flowNodes[flowIndex];
    const stepsNode = ((flowNode?.flow as OrderedNode[] | undefined) ?? []).find(
      (n) => n.steps !== undefined
    );
    push(nodeAttrs(flowsNode ?? {}).include);
    push(nodeAttrs(flowNode ?? {}).include);
    push(nodeAttrs(stepsNode ?? {}).include);
  }

  return specs;
}

/** Absolute search dirs for named step lookup: flow dir, flowDir/steps, then
 * the include dirs (resolved against the flow dir). Include dirs must exist. */
function stepSearchDirs(flowDir: string, includeSpecs: string[]): string[] {
  const dirs: string[] = [resolve(flowDir), resolve(flowDir, "steps")];
  for (const spec of includeSpecs) {
    const dir = resolve(flowDir, spec);
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) {
      throw new Error(`steps include '${spec}' does not resolve to a directory (${dir})`);
    }
    dirs.push(dir);
  }
  return [...new Set(dirs)];
}

function withActionAdapter(steps: ParsedStep[], adapter: string): ParsedStep[] {
  return steps.map((s) => {
    const own =
      s.type === "script" && !s.adapter && !s.src && s.args?.action !== undefined && s.args?.file === undefined
        ? { ...s, adapter }
        : s;
    return own.children ? { ...own, children: withActionAdapter(own.children, adapter) } : own;
  });
}

export type StepRef = { kind: "name"; value: string } | { kind: "file"; value: string };

/** A <step> is a step-file reference when it carries file= (always) or
 * action= without adapter/src — action= is an adapter arg otherwise. */
export function stepRefOf(step: ParsedStep): StepRef | null {
  if (step.type !== "script") return null;
  const file = step.args?.file;
  const action = step.args?.action;
  if (file !== undefined) {
    if (step.adapter) {
      throw new Error(`<step file="${file}"> cannot be combined with adapter="${step.adapter}"`);
    }
    if (step.src) {
      throw new Error(`<step file="${file}"> cannot be combined with src="${step.src}"`);
    }
    if (action !== undefined) {
      throw new Error(`<step file="${file}"> cannot be combined with action="${action}"`);
    }
    return { kind: "file", value: String(file) };
  }
  if (action !== undefined && !step.adapter && !step.src) {
    const refName = String(action).replace(/\.xml$/, "");
    if (FLOW_RESERVED_STEP_NAMES.has(refName)) {
      throw new Error(
        `<step action="${action}"> — '${refName}' is a reserved flow keyword and cannot name a step file`
      );
    }
    return { kind: "name", value: String(action) };
  }
  return null;
}

/** Load a step file: an .xml file with exactly one step element — either a
 * single root element (<step>, <script>, <usermessage>, <assertions>, or a
 * custom adapter tag) or a <steps> wrapper around a single child. */
function loadStepFile(filePath: string): ParsedStep {
  const xml = readFileSync(filePath, "utf-8");
  let doc: OrderedNode[];
  try {
    doc = orderParser.parse(xml) as OrderedNode[];
  } catch (err) {
    throw new Error(
      `Step file ${filePath} is not valid XML: ${err instanceof Error ? err.message : err}`
    );
  }

  const elements = doc.filter((n) => elementTag(n) !== null);
  let stepNode: OrderedNode | undefined;

  if (elements.length === 1 && elementTag(elements[0]) === "steps") {
    const children = ((elements[0].steps as OrderedNode[] | undefined) ?? []).filter(
      (n) => elementTag(n) !== null
    );
    if (children.length !== 1) {
      throw new Error(
        `Step file ${filePath} must contain exactly one step element (found ${children.length})`
      );
    }
    stepNode = children[0];
  } else if (elements.length === 1) {
    const tag = elementTag(elements[0]);
    if (tag === "flows" || tag === "flow") {
      throw new Error(`Step file ${filePath} must contain a single step, not <${tag}>`);
    }
    stepNode = elements[0];
  } else {
    throw new Error(
      `Step file ${filePath} must contain exactly one step element (found ${elements.length})`
    );
  }

  const step = stepNodeToParsedStep(stepNode);
  if (!step) {
    throw new Error(`Step file ${filePath} does not contain a usable step element`);
  }
  return step;
}

/**
 * Resolve <step action="name"/> and <step file="path.xml"/> references in a
 * step list. The bound step's attributes (src, adapter, args, …) are taken
 * from the step file; attributes on the referencing step merge into its args
 * (caller wins) and desc/description override. src paths inside the step file
 * resolve relative to the step file's directory. Refs may nest (a step file
 * can itself hold an action=/file= ref) — cycles are an error.
 */
/** A reference's child elements over its step file's, per tag: the caller's
 * elements replace the file's of that tag, an empty one removes them. */
function mergeElements(file?: FlowStepElement[], caller?: FlowStepElement[]): FlowStepElement[] | undefined {
  if (!caller?.length) return file;
  const callerTags = new Set(caller.map((e) => e.tag));
  const isEmpty = (e: FlowStepElement) => Object.keys(e.attrs).length === 0 && !e.text && !e.childArgs?.length;
  const out = [...(file ?? []).filter((e) => !callerTags.has(e.tag)), ...caller.filter((e) => !isEmpty(e))];
  return out.length ? out : undefined;
}

/** A reference's settings over its step file's, per key; an empty element clears the section. */
function mergeSettings(
  file?: Record<string, Record<string, string>>,
  caller?: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> | undefined {
  if (!caller) return file;
  const out: Record<string, Record<string, string>> = { ...(file ?? {}) };
  for (const [section, attrs] of Object.entries(caller)) {
    if (Object.keys(attrs).length === 0) delete out[section];
    else out[section] = { ...(out[section] ?? {}), ...attrs };
  }
  return Object.keys(out).length ? out : undefined;
}

export function expandStepRefs(
  steps: ParsedStep[],
  flowDir: string,
  includeSpecs: string[] = []
): ParsedStep[] {
  const dirs = stepSearchDirs(flowDir, includeSpecs);

  const expand = (step: ParsedStep, stack: string[]): ParsedStep => {
    // Container units (<video>) hold steps of their own; refs inside them bind like top-level ones.
    if (step.children) {
      return { ...step, children: step.children.map((c) => expand(c, stack)) };
    }
    const ref = stepRefOf(step);
    if (!ref) return step;

    let file: string;
    if (ref.kind === "file") {
      if (!ref.value.endsWith(".xml")) {
        throw new Error(`<step file="${ref.value}"> must point to an .xml step file`);
      }
      file = resolve(flowDir, ref.value);
      if (!existsSync(file)) {
        throw new Error(`Step file not found: ${file} (referenced by <step file="${ref.value}">)`);
      }
    } else {
      const name = ref.value.replace(/\.xml$/, "");
      const candidates = dirs
        .map((d) => join(d, `${name}.xml`))
        .filter((p) => existsSync(p) && lstatSync(p).isFile());
      if (candidates.length === 0) {
        throw new Error(
          `No step file '${name}.xml' found for <step action="${ref.value}">. ` +
            `Searched: ${dirs.join(", ")}`
        );
      }
      if (candidates.length > 1) {
        throw new Error(
          `Step name '${name}' is ambiguous — found in: ${candidates.join(", ")}. ` +
            `Use <step file="path/to/${name}.xml"> to pick one.`
        );
      }
      file = candidates[0];
    }

    if (stack.includes(file)) {
      throw new Error(`Circular step reference: ${[...stack, file].join(" → ")}`);
    }

    const loaded = loadStepFile(file);
    if (loaded.src) {
      loaded.src = relative(flowDir, resolve(dirname(file), loaded.src));
    }

    const { action: _action, file: _file, ...refArgs } = step.args ?? {};
    const mergedArgs = { ...(loaded.args ?? {}), ...refArgs };
    const elements = mergeElements(loaded.elements, step.elements);
    const settings = mergeSettings(loaded.settings, step.settings);
    const assertions = [...(loaded.assertions ?? []), ...(step.assertions ?? [])];
    const merged: ParsedStep = {
      ...loaded,
      description: step.description ?? (step.value || undefined) ?? loaded.description,
      lang: step.lang ?? loaded.lang,
      runner: step.runner ?? loaded.runner,
      args: Object.keys(mergedArgs).length > 0 ? mergedArgs : undefined,
      elements,
      settings,
      assertions: assertions.length ? assertions : undefined,
    };

    return expand(merged, [...stack, file]);
  };

  return steps.map((s) => expand(s, []));
}

/** Flow file extensions accepted by discovery and file guards. */
export function isFlowFileName(name: string): boolean {
  return name.endsWith(".xml") || name.endsWith(".feature");
}

/**
 * Parse a flow file (.xml or .feature) into ParsedFlow[]. Throws on missing
 * file, directories, and files with no flow definitions.
 */
export function loadFlowsFromFile(filePath: string): ParsedFlow[] {
  if (!existsSync(filePath) || lstatSync(filePath).isDirectory()) {
    throw new Error(`The --file path must point to a flow file (.xml or .feature), not a directory: ${filePath}`);
  }

  if (filePath.endsWith(".feature")) {
    return loadFlowsFromFeatureFile(filePath);
  }

  const xml = readFileSync(filePath, "utf-8");
  const parsed = xmlParser.parse(xml);

  const rawFlows = parsed.flows?.flow;
  if (!rawFlows) {
    throw new Error(`No <flow> elements found in ${filePath}`);
  }

  const flowArray = Array.isArray(rawFlows) ? rawFlows : [rawFlows];

  // Second pass with preserveOrder so <steps> children keep document order —
  // <assertions> blocks interleaved between <step>s become numbered
  // verification steps instead of being flattened to the end.
  let orderedDoc: OrderedNode[] | null = null;
  try {
    orderedDoc = orderParser.parse(xml) as OrderedNode[];
  } catch {
    orderedDoc = null;
  }

  const flowDir = dirname(filePath);

  const flows = flowArray.map((f: any, i: number) => {
    const flow = parseFlow(f);
    // File-level default: <flows runner="pw"> applies to flows without their own runner=
    flow.runner ??= normalizeRunnerName(parsed?.flows?.runner);
    const ordered = orderedDoc ? orderedStepsForFlow(orderedDoc, i) : null;
    if (orderedDoc) Object.assign(flow, orderedFlowExtras(orderedDoc, i));
    if (ordered) {
      flow.steps = ordered;
      // Keep flow.assertions as the flattened union (execution semantics:
      // assertions are still evaluated after the script steps run).
      flow.assertions = ordered
        .filter((s) => s.type === "assertions")
        .flatMap((s) => s.assertions ?? []);
    }
    const includeSpecs = collectStepIncludes(parsed, f, orderedDoc, i);
    // Under <flow adapter="x">, action= names the adapter's action, as it does
    // with adapter= on the step; a step file stays reachable through file=.
    if (flow.adapter) flow.steps = withActionAdapter(flow.steps, flow.adapter);
    flow.steps = expandStepRefs(flow.steps, flowDir, includeSpecs);
    // <flow adapter="x"> — default step adapter: adapter-less script steps
    // use it, including those inside <repeat>/<metric>/<video>, which would
    // otherwise have no runner in an adapter flow. Scenario adapters are
    // unaffected — they govern <usermessage> routing and scenario
    // lifecycle, not step dispatch.
    if (flow.adapter) {
      const adapter = flow.adapter;
      const withDefault = (steps: ParsedStep[]): ParsedStep[] =>
        steps.map((s) => {
          const own = s.type === "script" && !s.adapter && !stepRefOf(s) ? { ...s, adapter } : s;
          return own.children ? { ...own, children: withDefault(own.children) } : own;
        });
      flow.steps = withDefault(flow.steps);
    }
    validateFlow(flow);
    return flow;
  });

  const seenNames = new Set<string>();
  for (const f of flows) {
    if (seenNames.has(f.name)) {
      throw new Error(`Duplicate <flow> name '${f.name}' in ${filePath}`);
    }
    seenNames.add(f.name);
  }
  return flows;
}

/**
 * Lenient variant used by `axn-dev serve` for discovery: returns an empty
 * array for missing/unparseable files instead of throwing.
 */
export function loadFlowsFromFileSafe(filePath: string): ParsedFlow[] {
  try {
    return loadFlowsFromFile(filePath);
  } catch {
    return [];
  }
}

/** Flat-parse a <step>/<script> node — fallback used when the ordered
 * (preserveOrder) parse is unavailable; document order is lost. */
function flatScriptStep(s: any): ParsedStep {
  const text = typeof s === "string" ? s : (s?.["#text"] ?? "");
  const src = typeof s === "object" ? (s?.src ?? s?.script) : undefined;
  const valueAttr = typeof s === "object" ? s?.value : undefined;
  const hasSource = !!src || !!valueAttr;
  const stepArgs: Record<string, string> = {};
  if (s && typeof s === "object") {
    for (const [k, v] of Object.entries(s)) {
      if (["#text", "src", "script", "description", "desc", "lang", "runner", "adapter", "value"].includes(k)) continue;
      if (typeof v === "string") stepArgs[k] = v;
    }
  }
  return {
    type: "script",
    description: (typeof s === "object" ? (s?.description ?? s?.desc) : undefined) || (hasSource ? text || undefined : undefined),
    src,
    lang: typeof s === "object" ? s?.lang : undefined,
    runner: typeof s === "object" ? s?.runner : undefined,
    args: stepArgs,
    adapter: typeof s === "object" ? s?.adapter : undefined,
    value: hasSource ? (valueAttr || undefined) : (text || undefined),
  };
}

/** Flat-parse a <picture> evidence node (fallback for the flat parse). */
function flatPictureStep(p: any): ParsedStep {
  return {
    type: "picture",
    name: p?.name,
    selector: p?.selector,
    fullPage: p?.fullPage === "true" || p?.fullPage === "",
    description: p?.description ?? p?.desc ?? (typeof p === "object" ? p?.["#text"] : undefined),
  };
}

export function parseFlow(raw: any): ParsedFlow {
  const name = raw.name;
  if (!name) throw new Error("<flow> is missing the 'name' attribute");

  const scenarios = (raw.scenarios?.scenario || []).map((s: any) => ({
    name: s.name,
    service: s.service,
    adapter: s.adapter,
    project: s.project,
    workingDirectory: s.workingDirectory,
    branch: s.branch,
    url: s.url,
    readiness: parseReadiness(s.readiness),
    orchestrator: s.orchestrator,
  }));

  const models = (raw.setup?.models?.model || []).map((m: any) => ({
    provider: m.provider,
    name: m.name,
  }));

  const toolMode = raw.setup?.["tool-mode"]?.["#text"] || raw.setup?.["tool-mode"];
  const useDocker = (raw.setup?.["use-docker"]?.["#text"] || raw.setup?.["use-docker"]) === "true";

  const rawEnv = raw.setup?.env?.var ?? raw.env?.var;
  const envArray = rawEnv ? (Array.isArray(rawEnv) ? rawEnv : [rawEnv]) : [];
  const env: Record<string, string> = {};
  const envUnset: string[] = [];
  for (const v of envArray) {
    if (!v.name || v.name === true) {
      throw new Error(`<flow name="${name}">: <var> requires a 'name' attribute`);
    }
    // <var name="X" unset/> removes X from the inherited env entirely —
    // ${X:-default} elsewhere resolves to its default. Last <var> wins when
    // the same name is declared twice.
    const unset = v.unset !== undefined && v.unset !== "false" && v.unset !== "0";
    if (unset) {
      if (v.value !== undefined) {
        throw new Error(`<flow name="${name}">: <var name="${v.name}"> cannot combine 'value' and 'unset'`);
      }
      delete env[v.name];
      if (!envUnset.includes(v.name)) envUnset.push(v.name);
    } else {
      // Bare `value` parses as boolean true (allowBooleanAttributes) — same as absent.
      env[v.name] = v.value === undefined || v.value === true ? "" : String(v.value);
      const i = envUnset.indexOf(v.name);
      if (i >= 0) envUnset.splice(i, 1);
    }
  }

  const rawSteps = raw.steps;
  const rawUserMessage = rawSteps?.usermessage;
  let userMessage = "";
  let userMessageDesc: string | undefined;
  let userMessageAdapter: string | undefined;
  if (typeof rawUserMessage === "string") {
    userMessage = rawUserMessage;
  } else if (rawUserMessage && typeof rawUserMessage === "object") {
    const text = rawUserMessage["#text"] ?? "";
    userMessageAdapter = rawUserMessage.adapter;
    userMessage = rawUserMessage.value ?? text;
    userMessageDesc = rawUserMessage.description ?? rawUserMessage.desc ?? (rawUserMessage.value ? text : undefined);
  }

  const rawTags = raw.tags?.tag;
  const tags = rawTags
    ? (Array.isArray(rawTags) ? rawTags : [rawTags]).map((t: any) =>
        typeof t === "string" ? t : t?.["#text"]
      ).filter(Boolean)
    : undefined;

  const steps: ParsedStep[] = [];
  if (userMessage) {
    steps.push({ type: "message", value: userMessage, description: userMessageDesc, adapter: userMessageAdapter });
  }

  const rawStepItems = rawSteps?.step ?? rawSteps?.script;
  const stepArray = rawStepItems ? (Array.isArray(rawStepItems) ? rawStepItems : [rawStepItems]) : [];
  for (const s of stepArray) {
    steps.push(flatScriptStep(s));
  }

  // Evidence steps — document order is lost in the flat parse; they are
  // appended after the script steps (the ordered parse preserves position).
  const rawPictures = rawSteps?.picture
    ? (Array.isArray(rawSteps.picture) ? rawSteps.picture : [rawSteps.picture])
    : [];
  for (const p of rawPictures) {
    steps.push(flatPictureStep(p));
  }

  const rawVideos = rawSteps?.video
    ? (Array.isArray(rawSteps.video) ? rawSteps.video : [rawSteps.video])
    : [];
  for (const v of rawVideos) {
    const children: ParsedStep[] = [];
    const innerScripts = v?.step ?? v?.script;
    const innerArray = innerScripts
      ? (Array.isArray(innerScripts) ? innerScripts : [innerScripts])
      : [];
    for (const s of innerArray) {
      children.push(flatScriptStep(s));
    }
    const innerPictures = v?.picture
      ? (Array.isArray(v.picture) ? v.picture : [v.picture])
      : [];
    for (const p of innerPictures) {
      children.push(flatPictureStep(p));
    }
    steps.push({
      type: "video",
      name: v?.name,
      children,
      description: v?.description ?? v?.desc,
    });
  }

  // Wrapper blocks (<repeat>, <stopwatch>) — flat fallback; child order
  // within a wrapper is best-effort (the ordered parse is authoritative).
  const flatWrapperChildren = (r: any): ParsedStep[] => {
    const children: ParsedStep[] = [];
    const toArr = (v: any) => (v ? (Array.isArray(v) ? v : [v]) : []);
    const innerScripts = r?.step ?? r?.script;
    for (const s of toArr(innerScripts)) children.push(flatScriptStep(s));
    for (const p of toArr(r?.picture)) children.push(flatPictureStep(p));
    for (const x of toArr(r?.extract)) {
      children.push({
        type: "extract",
        name: x?.name,
        selector: x?.selector,
        attr: x?.attr,
        url: x?.url,
        description: x?.description ?? x?.desc,
      });
    }
    for (const m of toArr(r?.usermessage)) {
      children.push({
        type: "message",
        value: typeof m === "object" ? (m?.value ?? m?.["#text"] ?? "") : String(m),
        adapter: typeof m === "object" ? m?.adapter : undefined,
      });
    }
    for (const a of toArr(r?.assertions)) {
      children.push({
        type: "assertions",
        assertions: toArr(a?.assert).map((x: any) =>
          typeof x === "object" && x !== null ? parseAssertAttrs(x, x["#text"]) : parseAssertAttrs({})
        ),
      });
    }
    return children;
  };

  const rawRepeats = rawSteps?.repeat
    ? (Array.isArray(rawSteps.repeat) ? rawSteps.repeat : [rawSteps.repeat])
    : [];
  for (const r of rawRepeats) {
    steps.push({
      type: "repeat",
      num: parseRepeatNum(r?.num !== undefined ? String(r.num) : undefined),
      success: parseRepeatSuccess(r?.success !== undefined ? String(r.success) : undefined),
      children: flatWrapperChildren(r),
      description: r?.description ?? r?.desc,
    });
  }

  const rawMetrics = [
    ...(rawSteps?.metric ? (Array.isArray(rawSteps.metric) ? rawSteps.metric : [rawSteps.metric]) : []),
    ...(rawSteps?.stopwatch ? (Array.isArray(rawSteps.stopwatch) ? rawSteps.stopwatch : [rawSteps.stopwatch]) : []),
  ];
  for (const sw of rawMetrics) {
    const collect = String(sw?.collect ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    steps.push({
      type: "metric",
      name: sw?.id ?? sw?.name,
      collect: collect.length > 0 ? collect : ["duration"],
      children: flatWrapperChildren(sw),
      description: sw?.description ?? sw?.desc,
    });
  }

  // Flat parse can't interleave — but <assertions>/<assert> blocks written
  // directly under <flow> still belong in flow.assertions (the ordered parse
  // puts them in the step stream at their document position instead).
  const flowLevelAsserts = (Array.isArray(raw?.assertions) ? raw.assertions : raw?.assertions ? [raw.assertions] : [])
    .flatMap((b: any) => (Array.isArray(b?.assert) ? b.assert : b?.assert ? [b.assert] : []));
  const flowLevelBareAsserts = Array.isArray(raw?.assert) ? raw.assert : raw?.assert ? [raw.assert] : [];
  const assertions = [
    ...(rawSteps?.assertions?.assert || []),
    ...flowLevelAsserts,
    ...flowLevelBareAsserts,
  ].map((a: any) =>
    typeof a === "object" && a !== null
      ? parseAssertAttrs(a, a["#text"])
      : parseAssertAttrs({})
  );

  return {
    name,
    description: raw.description?.["#text"] || raw.description,
    scenarios,
    orchestrator: raw.orchestrator,
    runner: normalizeRunnerName(raw.runner),
    adapter: raw.adapter,
    baseUrl: raw["base-url"] ?? raw.baseUrl,
    models,
    env,
    envUnset: envUnset.length ? envUnset : undefined,
    toolMode,
    useDocker,
    userMessage,
    steps,
    assertions,
    tags,
  };
}

export function parseReadiness(raw: any): ParsedReadiness[] {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map((r: any) => {
    if (r.port !== undefined && isNaN(Number(r.port))) {
      throw new Error(`<readiness> port must be a number (got '${r.port}')`);
    }
    if (r.timeout !== undefined && isNaN(Number(r.timeout))) {
      throw new Error(`<readiness> timeout must be a number of ms (got '${r.timeout}')`);
    }
    return {
      service: r.service,
      path: r.path,
      port: r.port,
      method: r.method,
      expected: r.expected,
      timeout: r.timeout,
    };
  });
}

// ── Flow discovery (shared by `axn-dev flow` and `axn-dev serve`) ────────────

/** A single <flow> definition discovered in a repo's flows/ dir. */
export interface FlowInfo {
  /** Flow name from <flow name="..."> */
  name: string;
  description?: string;
  /** Absolute path to the .xml file containing this flow */
  file: string;
  /** Basename of the xml file, e.g. product-e2e.xml */
  fileName: string;
  /** Repo root containing the flows/ dir */
  root: string;
  /** Repo name (config key) or basename of the repo dir */
  rootName: string;
  /** "global" = integration repo flows/, "project" = repo-local flows/ */
  scope: "global" | "project";
  adapters: string[];
  models: string[];
  orchestrator?: string;
  /** Tags for grouping/filtering in `axn-dev serve`. */
  tags?: string[];
}

/** A flow report file on disk. */
export interface FlowReportFile {
  /** Absolute path */
  file: string;
  fileName: string;
  root: string;
  timestamp: string;
  /** Total / passed flow entries inside */
  total: number;
  passed: number;
  flowNames: string[];
}

function scanFlowsDir(
  root: string,
  scope: "global" | "project",
  rootName?: string,
  dirNames: string[] = ["flows"],
): FlowInfo[] {
  const flows: FlowInfo[] = [];
  const seenFiles = new Set<string>();

  for (const name of dirNames) {
    const flowsDir = isAbsolute(name) ? name : join(root, name);
    if (!existsSync(flowsDir)) continue;
    // Absolute entries get their parent as the display root.
    const effRoot = isAbsolute(name) ? dirname(resolve(flowsDir)) : root;

    for (const entry of readdirSync(flowsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !isFlowFileName(entry.name)) continue;
      const file = join(flowsDir, entry.name);
      if (seenFiles.has(resolve(file))) continue;
      seenFiles.add(resolve(file));

      for (const f of loadFlowsFromFileSafe(file)) {
        flows.push({
          name: f.name,
          description: f.description,
          file,
          fileName: entry.name,
          root: effRoot,
          rootName: rootName ?? basename(effRoot),
          scope,
          adapters: [...new Set(f.scenarios.map((s) => s.adapter).filter(Boolean))],
          models: f.models.map((m) => [m.provider, m.name].filter(Boolean).join("/")),
          orchestrator: f.orchestrator,
          tags: f.tags,
        });
      }
    }
  }
  return flows;
}

/** Map repo checkout path → config repo name (for nicer rootName display). */
function repoNameByPath(config: AxnDevConfig): Map<string, string> {
  const map = new Map<string, string>();
  for (const [name, repoPath] of Object.entries(config.repos)) {
    for (const wt of getWorktreeInfo(repoPath).worktrees) {
      map.set(resolve(wt.path).replace(/\/+$/, ""), name);
    }
    map.set(resolve(repoPath).replace(/\/+$/, ""), name);
  }
  return map;
}

/** Async variant of repoNameByPath — worktree lookups run in parallel. */
async function repoNameByPathAsync(config: AxnDevConfig): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  await Promise.all(
    Object.entries(config.repos).map(async ([name, repoPath]) => {
      const { worktrees } = await getWorktreeInfoAsync(repoPath);
      for (const wt of worktrees) {
        map.set(resolve(wt.path).replace(/\/+$/, ""), name);
      }
      map.set(resolve(repoPath).replace(/\/+$/, ""), name);
    }),
  );
  return map;
}

/**
 * Global flows: flows/*.xml inside each configured integration repo.
 */
export function discoverFlows(
  integrationRoots: string[],
  nameMap?: Map<string, string>,
  dirNames?: string[],
): FlowInfo[] {
  const names = dirNames ?? flowDirNames();
  const flows = integrationRoots.flatMap((root) =>
    scanFlowsDir(root, "global", nameMap?.get(resolve(root).replace(/\/+$/, "")), names));
  return flows.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Project flows: flows/*.xml inside every worktree of every configured repo
 * (excluding repos that are configured as integration roots — those are global).
 */
export function discoverProjectFlows(config: AxnDevConfig): FlowInfo[] {
  const integrationPaths = new Set(config.integration.map((p) => resolve(p).replace(/\/+$/, "")));
  const dirNames = flowDirNames(config);
  const flows: FlowInfo[] = [];
  const seen = new Set<string>();

  for (const [repoName, repoPath] of Object.entries(config.repos)) {
    const { worktrees } = getWorktreeInfo(repoPath);
    for (const wt of worktrees) {
      const wtPath = resolve(wt.path).replace(/\/+$/, "");
      if (seen.has(wtPath) || integrationPaths.has(wtPath)) continue;
      seen.add(wtPath);
      if (!existsSync(wt.path) || !existsSync(join(wt.path, ".git"))) continue;
      flows.push(...scanFlowsDir(wt.path, "project", repoName, dirNames));
    }
  }

  return flows;
}

/** Async variant of discoverProjectFlows — per-repo git lookups run in parallel. */
export async function discoverProjectFlowsAsync(config: AxnDevConfig): Promise<FlowInfo[]> {
  const integrationPaths = new Set(config.integration.map((p) => resolve(p).replace(/\/+$/, "")));
  const dirNames = flowDirNames(config);
  const seen = new Set<string>();

  const perRepo = await Promise.all(
    Object.entries(config.repos).map(async ([repoName, repoPath]) => {
      const { worktrees } = await getWorktreeInfoAsync(repoPath);
      const flows: FlowInfo[] = [];
      for (const wt of worktrees) {
        const wtPath = resolve(wt.path).replace(/\/+$/, "");
        if (seen.has(wtPath) || integrationPaths.has(wtPath)) continue;
        seen.add(wtPath);
        if (!existsSync(wt.path) || !existsSync(join(wt.path, ".git"))) continue;
        flows.push(...scanFlowsDir(wt.path, "project", repoName, dirNames));
      }
      return flows;
    }),
  );

  return perRepo.flat();
}

/**
 * All flows: global (integration) + project (repo-local), name-sorted.
 */
export function discoverAllFlows(config: AxnDevConfig): FlowInfo[] {
  const nameMap = repoNameByPath(config);
  const dirNames = flowDirNames(config);
  return [...discoverFlows(config.integration, nameMap, dirNames), ...discoverProjectFlows(config)]
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Async variant of discoverAllFlows — used by `axn-dev serve`. */
export async function discoverAllFlowsAsync(config: AxnDevConfig): Promise<FlowInfo[]> {
  const [nameMap, projectFlows] = await Promise.all([
    repoNameByPathAsync(config),
    discoverProjectFlowsAsync(config),
  ]);
  return [...discoverFlows(config.integration, nameMap, flowDirNames(config)), ...projectFlows]
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * All roots allowed to serve as flow sources — used for path validation.
 */
export function flowRoots(config: AxnDevConfig): string[] {
  const roots = new Set<string>(config.integration.map((p) => resolve(p).replace(/\/+$/, "")));
  for (const [, repoPath] of Object.entries(config.repos)) {
    for (const wt of getWorktreeInfo(repoPath).worktrees) {
      if (existsSync(wt.path) && existsSync(join(wt.path, ".git"))) {
        roots.add(resolve(wt.path).replace(/\/+$/, ""));
      }
    }
  }
  return [...roots];
}

/** Async variant of flowRoots — per-repo git lookups run in parallel. */
export async function flowRootsAsync(config: AxnDevConfig): Promise<string[]> {
  const roots = new Set<string>(config.integration.map((p) => resolve(p).replace(/\/+$/, "")));
  await Promise.all(
    Object.values(config.repos).map(async (repoPath) => {
      const { worktrees } = await getWorktreeInfoAsync(repoPath);
      for (const wt of worktrees) {
        if (existsSync(wt.path) && existsSync(join(wt.path, ".git"))) {
          roots.add(resolve(wt.path).replace(/\/+$/, ""));
        }
      }
    }),
  );
  return [...roots];
}

/** Find a single flow by file + name. */
export function findFlow(roots: string[], file: string, name: string, dirNames?: string[]): FlowInfo | null {
  return discoverFlows(roots, undefined, dirNames).find((f) => f.file === file && f.name === name) ?? null;
}

/**
 * List flow report files under <root>/flows/.reports, newest first.
 */
export function listFlowReports(roots: string[]): FlowReportFile[] {
  const reports: FlowReportFile[] = [];

  for (const root of roots) {
    const dir = join(root, "flows", ".reports");
    if (!existsSync(dir)) continue;

    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.startsWith("flow-report-") || !entry.name.endsWith(".json")) continue;
      const file = join(dir, entry.name);
      try {
        const report = JSON.parse(readFileSync(file, "utf-8")) as FlowReport;
        const entries = report.flows ?? [];
        reports.push({
          file,
          fileName: entry.name,
          root,
          timestamp: report.timestamp ?? "",
          total: entries.length,
          passed: entries.filter((e) => e.passed).length,
          flowNames: entries.map((e) => e.flow),
        });
      } catch {
        // skip unreadable reports
      }
    }
  }

  return reports.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

export function loadFlowReport(file: string): FlowReport | null {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as FlowReport;
  } catch {
    return null;
  }
}

/** Concrete flow dirs: <root>/<name> per configured relative name, plus
 * absolute names as standalone dirs. */
function allowedFlowDirs(roots: string[], dirNames: string[]): string[] {
  const dirs = new Set<string>();
  for (const name of dirNames) {
    if (isAbsolute(name)) {
      dirs.add(resolve(name));
    } else {
      for (const root of roots) dirs.add(join(resolve(root), name));
    }
  }
  return [...dirs];
}

/** Guard: report paths must live inside a <flowsDir>/.reports dir of a known root. */
export function isReportPathAllowed(file: string, roots: string[], dirNames?: string[]): boolean {
  const dir = resolve(dirname(file));
  if (basename(dir) !== ".reports") return false;
  return allowedFlowDirs(roots, dirNames ?? flowDirNames()).includes(resolve(dirname(dir)));
}

/** Guard: evidence paths must live under <flowsDir>/.reports/evidence/ of a known root. */
export function isEvidencePathAllowed(file: string, roots: string[], dirNames?: string[]): boolean {
  const resolved = resolve(file);
  for (const dir of allowedFlowDirs(roots, dirNames ?? flowDirNames())) {
    if (resolved.startsWith(join(dir, ".reports", "evidence") + sep)) return true;
  }
  return false;
}

/** Structural check: is this path inside any .reports/evidence/ directory? */
export function isUnderEvidenceDir(file: string): boolean {
  const resolved = resolve(file);
  const marker = join(".reports", "evidence") + sep;
  return resolved.includes(marker);
}

/** Guard: flow file paths must be an .xml or .feature inside a configured flows dir of a known root. */
export function isFlowFileAllowed(file: string, roots: string[], dirNames?: string[]): boolean {
  if (!isFlowFileName(file)) return false;
  const dir = resolve(dirname(file));
  return allowedFlowDirs(roots, dirNames ?? flowDirNames()).includes(dir);
}

/** Write a FlowReport to the .reports directory next to the flow file (flows/.reports). */
export function writeFlowReport(
  filePath: string,
  results: FlowResult[],
  opts?: { durationMs?: number; label?: string },
): string {
  const reportsDir = join(dirname(filePath), ".reports");
  if (!existsSync(reportsDir)) {
    mkdirSync(reportsDir, { recursive: true });
    writeFileSync(join(reportsDir, ".gitignore"), "*\n");
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const git = gitInfoFor(dirname(filePath));
  const label = opts?.label?.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-|-$/g, "");
  const report: FlowReport = {
    timestamp,
    ...(opts?.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
    ...(label ? { label } : {}),
    ...(git ? { git } : {}),
    flows: results,
  };
  const fileName = `flow-report-${label ? `${label}-` : ""}${timestamp}.json`;
  const reportPath = join(reportsDir, fileName);
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  return reportPath;
}

function evidenceSlug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "") || "flow";
}

/**
 * Create (and return) the evidence directory for one flow run:
 * <flowdir>/.reports/evidence/<flow-slug>-<timestamp>/ — under the same
 * gitignored .reports dir as the JSON reports.
 */
export function evidenceDirFor(filePath: string, flowName: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = join(dirname(filePath), ".reports", "evidence", `${evidenceSlug(flowName)}-${timestamp}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
