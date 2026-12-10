import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { writeFileSync, mkdirSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  registerFlowAdapter,
  registerStepExtension,
  type FlowAdapter,
  type FlowStepElement,
  type PreflightIssue,
  type StepExtension,
  type StepExtensionPreflightInput,
} from "@axn-dev/core";
import { loadFlowsFromFile } from "@axn-dev/flow-format";
import { FlowCommand } from "./flow.js";
import { SettingsResolver, preflightFlow } from "./step-extensions.js";

const TMP = join(tmpdir(), "axn-flow-step-extensions-test-" + process.pid);
const events: string[] = [];
const childArgs: (FlowStepElement[] | undefined)[] = [];
const settingsSeen: Record<string, unknown>[] = [];
const preflightInputs: StepExtensionPreflightInput[] = [];
const adapterPreflight: string[] = [];
let checkPasses = true;
let observeThrows = false;
let extraIssues: PreflightIssue[] = [];
const stopFailed: (boolean | undefined)[] = [];

function writeFlow(name: string, inner: string, flowAttrs = "", flowChildren = ""): string {
  const file = join(TMP, name);
  writeFileSync(
    file,
    `<?xml version="1.0"?><flows><flow name="${name.replace(/\.xml$/, "")}"${flowAttrs}>${flowChildren}<steps>${inner}</steps></flow></flows>`,
  );
  return file;
}

function latestFlow(): any {
  const dir = join(TMP, ".reports");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  return JSON.parse(readFileSync(join(dir, files[files.length - 1]), "utf-8")).flows[0];
}

const observe: StepExtension = {
  kind: "observe",
  settings: { voice: { type: "string" }, speed: { type: "number" }, "render.size": { enum: ["720p", "1080p"], scopes: ["flow", "container"] } },
  before: (el) => {
    events.push(`before:${el.tag}:${el.text ?? ""}`);
    if (observeThrows) throw new Error("observer broke");
    return "state";
  },
  after: (el, _step, outcome, state, ctx) => {
    events.push(`after:${el.tag}:${state}:${outcome.output}`);
    settingsSeen.push(ctx.settings?.("demo") ?? {});
  },
  recordingStop: (el, rec) => {
    events.push(`recordingStop:${el.tag}:${rec.name}:${rec.video ? "video" : "-"}`);
    stopFailed.push(rec.failed);
    return { evidence: [{ kind: "video", name: `${rec.name}.edited`, path: `${rec.video}.edited` }] };
  },
  preflight: (input) => {
    preflightInputs.push(input);
    return extraIssues;
  },
};

const check: StepExtension = {
  kind: "check",
  after: (el) => ({ checks: [{ passed: checkPasses, message: `${el.attrs.expect ?? "ok"}`, actual: "seen" }] }),
};

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  registerStepExtension({ name: "demo", prefix: "demo", load: async () => observe });
  registerStepExtension({ name: "gate", prefix: "gate", load: async () => check });
  registerFlowAdapter({
    name: "ext-rec",
    tags: [],
    load: (): FlowAdapter => {
      let target = "";
      return {
        run: async (step, ctx) => {
          if (step.args?.do === "mark") await ctx.recording?.mark?.(`m:${ctx.recording.name}`);
          if (step.args?.do === "throw") throw new Error("step broke");
          events.push(`run:${step.args?.do}`);
          childArgs.push(step.childArgs);
          return `DID ${step.args?.do}`;
        },
        videoStart: (name, dir) => {
          target = join(dir, `${name}.webm`);
        },
        mark: (title) => {
          events.push(`mark:${title}`);
        },
        videoStop: () => {
          writeFileSync(target, "fake video");
          return target;
        },
        preflight: (steps) => {
          adapterPreflight.push(...steps.map((s) => `${s.where}|${s.step.childArgs?.map((c) => c.tag).join(",") ?? ""}`));
          return [];
        },
      };
    },
  });
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
afterEach(() => {
  for (const list of [events, childArgs, settingsSeen, preflightInputs, adapterPreflight, stopFailed]) list.length = 0;
  checkPasses = true;
  observeThrows = false;
  extraIssues = [];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("step extensions in an adapter flow", () => {
  it("calls the extension around the step and gives the adapter only the elements nobody claimed", async () => {
    const file = writeFlow(
      "around.xml",
      `<step adapter="ext-rec" do="a"><demo-narrate>Hello</demo-narrate><field name="x"/></step>`,
    );
    await new FlowCommand().execute(["-f", file]);
    expect(events).toEqual(["before:demo-narrate:Hello", "run:a", "after:demo-narrate:state:DID a"]);
    expect(childArgs).toEqual([[{ tag: "field", attrs: { name: "x" } }]]);
    expect(latestFlow().passed).toBe(true);
  });

  it("reports a check extension's verdict as an assertion and stops the flow when it fails", async () => {
    checkPasses = false;
    const file = writeFlow(
      "check.xml",
      `<step adapter="ext-rec" do="a"><gate-expect expect="title shown"/></step><step adapter="ext-rec" do="never"/>`,
    );
    await expect(new FlowCommand().execute(["-f", file])).rejects.toThrow();
    expect(events).toEqual(["run:a"]);
    const flow = latestFlow();
    expect(flow.passed).toBe(false);
    expect(flow.assertions).toEqual([{ that: "gate-expect", value: "title shown", passed: false, actual: "seen" }]);
  });

  it("turns a broken observe extension into a warning, never a failure", async () => {
    observeThrows = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const file = writeFlow("observe-throws.xml", `<step adapter="ext-rec" do="a"><demo-narrate>x</demo-narrate></step>`);
    await new FlowCommand().execute(["-f", file]);
    expect(events).toEqual(["before:demo-narrate:x", "run:a"]);
    expect(warn.mock.calls.flat().join("\n")).toContain("<demo-narrate>: observer broke");
    expect(latestFlow().passed).toBe(true);
  });

  it("resolves settings nearest-wins: flow < video < step < env < --set", async () => {
    const file = writeFlow(
      "settings.xml",
      `<video name="v"><demo-settings voice="video" render.size="1080p"/>
         <step adapter="ext-rec" do="a"><demo-settings voice="step"/><demo-narrate/></step>
         <step adapter="ext-rec" do="b"><demo-narrate/></step>
       </video>`,
      "",
      `<demo-settings voice="flow" speed="1" render.size="720p"/>`,
    );
    vi.stubEnv("AXN_DEMO__SPEED", "2");
    await new FlowCommand().execute(["-f", file, "--set", "demo.voice=cli"]);
    expect(settingsSeen[0]).toEqual({ voice: "cli", speed: 2, render: { size: "1080p" } });

    await new FlowCommand().execute(["-f", file]);
    expect(settingsSeen.slice(-2).map((s) => s.voice)).toEqual(["step", "video"]);
  });

  it("calls recordingStop once per extension used only on steps inside the video", async () => {
    const file = writeFlow(
      "inside.xml",
      `<video name="clip"><step adapter="ext-rec" do="a"><demo-narrate>x</demo-narrate></step><step adapter="ext-rec" do="b"><demo-narrate>y</demo-narrate></step></video>`,
    );
    await new FlowCommand().execute(["-f", file]);
    expect(events.filter((e) => e.startsWith("recordingStop"))).toEqual(["recordingStop:demo-narrate:clip:video"]);
  });

  it("tells recordingStop whether a step inside the video failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await new FlowCommand().execute(["-f", writeFlow("ok-video.xml", `<video name="clip"><step adapter="ext-rec" do="a"><demo-narrate>x</demo-narrate></step></video>`)]);
    checkPasses = false;
    await new FlowCommand().execute(["-f", writeFlow("check-video.xml", `<video name="clip"><step adapter="ext-rec" do="a"><demo-narrate>x</demo-narrate><gate-expect/></step></video>`)]).catch(() => {});
    checkPasses = true;
    await new FlowCommand().execute(["-f", writeFlow("throw-video.xml", `<video name="clip"><step adapter="ext-rec" do="throw"><demo-narrate>x</demo-narrate></step></video>`)]).catch(() => {});
    expect(stopFailed).toEqual([undefined, true, true]);
  });

  it("hands the adapter's mark and the video name to ctx.recording", async () => {
    const file = writeFlow("mark.xml", `<video name="clip"><step adapter="ext-rec" do="mark"/></video>`);
    await new FlowCommand().execute(["-f", file]);
    expect(events).toEqual(["mark:m:clip", "run:mark"]);
  });

  it("hands a <video>'s elements the finished recording, and keeps what they return as evidence", async () => {
    const file = writeFlow("video.xml", `<video name="clip"><demo-edit/><step adapter="ext-rec" do="a"/></video>`);
    await new FlowCommand().execute(["-f", file]);
    expect(events).toEqual(["run:a", "recordingStop:demo-edit:clip:video"]);
    expect(latestFlow().evidence.map((e: any) => e.name)).toEqual(["clip", "clip.edited"]);
  });
});

describe("preflight", () => {
  it("stops the run before any step when a setting is invalid", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = writeFlow("bad-setting.xml", `<step adapter="ext-rec" do="a"><demo-settings vioce="x"/></step>`);
    await expect(new FlowCommand().execute(["-f", file])).rejects.toThrow(/preflight failed/);
    expect(events).toEqual([]);
    expect(error.mock.calls.flat().join("\n")).toMatch(/unknown setting 'vioce'/);
  });

  it("rejects a setting outside the scopes its schema allows", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const file = writeFlow("bad-scope.xml", `<step adapter="ext-rec" do="a"><demo-settings render.size="720p"/></step>`);
    await expect(new FlowCommand().execute(["-f", file])).rejects.toThrow(/preflight failed/);
    expect(events).toEqual([]);
  });

  it("--check reports and runs nothing; --strict makes a warning fatal", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = writeFlow("unclaimed.xml", `<step adapter="ext-rec" do="a"><nobody-claims/></step>`);
    await new FlowCommand().execute(["-f", file, "--check"]);
    expect(events).toEqual([]);
    expect(error.mock.calls.flat().join("\n")).toContain("no installed plugin claims 'nobody'");
    expect(log.mock.calls.flat().join("\n")).toContain("preflight: 1 flow(s) OK");
    await expect(new FlowCommand().execute(["-f", file, "--strict"])).rejects.toThrow(/preflight failed/);
    expect(events).toEqual([]);
  });

  it("an unknown <flow> attribute with a plugin's prefix is an error pointing at its settings element", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = writeFlow("flow-attr.xml", `<step adapter="ext-rec" do="a"/>`, ` demo-voice="x"`);
    await expect(new FlowCommand().execute(["-f", file])).rejects.toThrow(/preflight failed/);
    expect(error.mock.calls.flat().join("\n")).toContain(`<demo-settings voice="…"/>`);
  });

  it("an extension's own error stops the run; it sees its elements with resolved settings and env names only", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("DEMO_SECRET", "s3cret");
    extraIssues = [{ severity: "error", where: "x", message: "no key" }];
    const file = writeFlow(
      "ext-error.xml",
      `<step adapter="ext-rec" do="a"><demo-narrate>Hi</demo-narrate></step>`,
      "",
      `<demo-settings voice="nova"/>`,
    );
    await expect(new FlowCommand().execute(["-f", file])).rejects.toThrow(/preflight failed/);
    expect(events).toEqual([]);
    const input = preflightInputs[0];
    expect(input.elements).toHaveLength(1);
    expect(input.elements[0]).toMatchObject({ scope: "step", settings: { voice: "nova" }, element: { tag: "demo-narrate", text: "Hi" } });
    expect(input.envNames).toContain("DEMO_SECRET");
    expect(JSON.stringify(input)).not.toContain("s3cret");
  });

  it("asks each adapter to check its steps, as the adapter will see them", async () => {
    const file = writeFlow("adapter-pf.xml", `<step adapter="ext-rec" do="a" description="first"><demo-narrate/><field/></step>`);
    await new FlowCommand().execute(["-f", file, "--check"]);
    expect(adapterPreflight).toEqual([`flow 'adapter-pf' > step 1 "first"|field`]);
  });

  it.each([
    ["settings written as a step", `<demo-settings voice="x"/>`, /not a step: put it directly in <flow>/],
    ["an extension element written as a step", `<demo-narrate>Hi</demo-narrate>`, /goes inside a step: <step …><demo-narrate>/],
    ["a typo of a known tag", `<reapeat num="2"><step adapter="ext-rec" do="a"/></reapeat>`, /did you mean <repeat>\?/],
    ["an adapter that is not installed", `<custom-tag adapter="nowhere"/>`, /adapter 'nowhere' is not installed/],
  ])("an unknown step tag fails before anything runs: %s", async (_case, inner, hint) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = writeFlow("unknown-tag.xml", `<step adapter="ext-rec" do="a"/>${inner}`);
    await expect(new FlowCommand().execute(["-f", file])).rejects.toThrow(/preflight failed/);
    expect(events).toEqual([]);
    const printed = error.mock.calls.flat().join("\n");
    expect(printed).toMatch(/unknown step <|is not installed/);
    expect(printed).toMatch(hint);
  });

  it("a script adapter that is neither a plugin nor a file fails before anything runs, naming where it looked", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = writeFlow("missing-file.xml", `<step adapter="ext-rec" do="a"/><step adapter="local-helper"/>`);
    await expect(new FlowCommand().execute(["-f", file])).rejects.toThrow(/preflight failed/);
    expect(events).toEqual([]);
    const printed = error.mock.calls.flat().join("\n");
    expect(printed).toContain("adapter 'local-helper' is neither an installed plugin nor a script file");
    expect(printed).toContain(join(TMP, "adapters", "local-helper.ts"));
  });

  it("a script adapter found next to the flow passes preflight", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    mkdirSync(join(TMP, "adapters"), { recursive: true });
    writeFileSync(join(TMP, "adapters", "found-helper.ts"), "console.log('ok')");
    const file = writeFlow("found-file.xml", `<step adapter="found-helper"/>`);
    await expect(new FlowCommand().execute(["-f", file, "--check"])).resolves.toBeUndefined();
  });

  it("warns that a browser flow ignores step extensions", async () => {
    const file = writeFlow("browser.xml", `<step adapter="ext-rec" do="a"><demo-narrate/></step>`);
    const [flow] = loadFlowsFromFile(file);
    const issues = await preflightFlow(flow, {
      runs: "browser",
      adapterFor: () => "ext-rec",
      env: {},
      resolver: new SettingsResolver(() => undefined),
    });
    expect(issues.map((i) => i.message)).toContain("step extensions run only in adapter flows; this browser flow ignores them");
  });
});

describe("SettingsResolver with wildcard keys", () => {
  it("coerces and lets the flow beat config per key", () => {
    const r = new SettingsResolver(() => ({ narrators: { host: { voice: "nova", speed: "1.0" } } }));
    r.schemas.set("recast", { "narrators.*.speed": { type: "number" }, "narrators.*.voice": { type: "string" } });
    const s = r.resolve("recast", [{ recast: { "narrators.host.speed": "0.9" } }], {});
    expect(s).toEqual({ narrators: { host: { voice: "nova", speed: 0.9 } } });
  });

  it("reads AXN_RECAST__NARRATORS__HOST__VOICE, and --set beats it", () => {
    const r = new SettingsResolver(() => ({ narrators: { host: { voice: "nova" } } }), { recast: { narrators: { host: { voice: "shimmer" } } } });
    r.schemas.set("recast", { "narrators.*.voice": { type: "string" } });
    expect(r.resolve("recast", [], { AXN_RECAST__NARRATORS__HOST__VOICE: "onyx" })).toEqual({ narrators: { host: { voice: "shimmer" } } });
    const plain = new SettingsResolver(() => ({}));
    plain.schemas.set("recast", { "narrators.*.voice": { type: "string" } });
    expect(plain.resolve("recast", [], { AXN_RECAST__NARRATORS__HOST__VOICE: "onyx" })).toEqual({ narrators: { host: { voice: "onyx" } } });
  });
});
