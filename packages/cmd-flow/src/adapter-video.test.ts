import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { writeFileSync, mkdirSync, rmSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { registerFlowAdapter, type FlowAdapter } from "@axn-dev/core";
import { FlowCommand } from "./flow.js";

const TMP = join(tmpdir(), "axn-flow-adapter-video-test-" + process.pid);
const events: string[] = [];
const motions: string[] = [];
const cursors: string[] = [];
let startMotion: string | undefined;
const traceAsked: (boolean | undefined)[] = [];
const recordingInRun: string[] = [];

function writeFlow(name: string, inner: string): string {
  const file = join(TMP, name);
  writeFileSync(
    file,
    `<?xml version="1.0"?><flows><flow name="${name.replace(/\.xml$/, "")}"><steps>${inner}</steps></flow></flows>`,
  );
  return file;
}

function latestFlow(): any {
  const dir = join(TMP, ".reports");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  return JSON.parse(readFileSync(join(dir, files[files.length - 1]), "utf-8")).flows[0];
}

beforeAll(() => {
  mkdirSync(TMP, { recursive: true });
  registerFlowAdapter({
    name: "video-rec",
    tags: [],
    load: (): FlowAdapter => {
      let target = "";
      return {
        run: (step, ctx) => {
          const what = step.args?.do ?? "?";
          events.push(`run:${what}`);
          motions.push(`${what}:${ctx.pointer?.motion}`);
          cursors.push(ctx.pointer?.cursorScript ? "cursor" : "none");
          recordingInRun.push(`${what}:${ctx.recording ? "recording" : "-"}`);
          if (what === "fail") throw new Error("boom");
          return `DID ${what}`;
        },
        videoStart: (name, dir, ctx) => {
          startMotion = ctx.pointer?.motion;
          traceAsked.push(ctx.recording?.trace);
          target = join(dir, `${name}.webm`);
          events.push(`start:${name}`);
        },
        videoStop: (name, ctx) => {
          writeFileSync(target, "fake video");
          events.push(`stop:${name}`);
          if (!ctx.recording?.trace) return target;
          const trace = target.replace(/\.webm$/, ".zip");
          writeFileSync(trace, "fake trace");
          return { video: target, trace };
        },
      };
    },
  });
  registerFlowAdapter({ name: "no-video", tags: [], load: () => ({ run: () => "ok" }) });
  registerFlowAdapter({
    name: "video-legacy",
    tags: [],
    load: (): FlowAdapter => {
      let target = "";
      return {
        run: () => "ok",
        videoStart: (name, dir) => {
          target = join(dir, `${name}.webm`);
        },
        videoStop: () => {
          writeFileSync(target, "fake video");
          return target;
        },
      };
    },
  });
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
afterEach(() => {
  events.length = 0;
  motions.length = 0;
  cursors.length = 0;
  traceAsked.length = 0;
  recordingInRun.length = 0;
  delete process.env.AXN_DEV_FLOW_CURSOR;
  vi.unstubAllEnvs();
});

describe("<video> in an adapter flow", () => {
  it("records exactly the block's steps through the adapter and reports the file as evidence", async () => {
    const file = writeFlow(
      "video.xml",
      `<step adapter="video-rec" do="before"/>
       <video name="walkthrough"><step adapter="video-rec" do="a"/><step adapter="video-rec" do="b"/></video>
       <step adapter="video-rec" do="after"/>`,
    );
    await new FlowCommand().execute(["-f", file]);
    expect(events).toEqual(["run:before", "start:walkthrough", "run:a", "run:b", "stop:walkthrough", "run:after"]);
    const flow = latestFlow();
    expect(flow.passed).toBe(true);
    expect(flow.evidence).toHaveLength(1);
    expect(flow.evidence[0]).toMatchObject({ kind: "video", name: "walkthrough" });
    expect(flow.evidence[0].path).toContain(join(".reports", "evidence"));
    expect(existsSync(flow.evidence[0].path)).toBe(true);
  });

  it("stops the recording and keeps the evidence when a step inside fails", async () => {
    const file = writeFlow(
      "video-fail.xml",
      `<video name="broken"><step adapter="video-rec" do="fail"/><step adapter="video-rec" do="never"/></video>`,
    );
    await expect(new FlowCommand().execute(["-f", file])).rejects.toThrow();
    expect(events).toEqual(["start:broken", "run:fail", "stop:broken"]);
    const flow = latestFlow();
    expect(flow.passed).toBe(false);
    expect(flow.evidence?.[0]?.name).toBe("broken");
  });

  it("fails with a clear message when the adapter cannot record", async () => {
    const file = writeFlow("video-none.xml", `<video name="v"><step adapter="no-video" do="x"/></video>`);
    await expect(new FlowCommand().execute(["-f", file])).rejects.toThrow();
    expect(latestFlow().error).toMatch(/adapter 'no-video' cannot record video/);
  });
});

describe("pointer motion handed to adapters", () => {
  const flow = () =>
    writeFlow(
      "pointer.xml",
      `<step adapter="video-rec" do="before"/>
       <video name="v"><step adapter="video-rec" do="inside"/></video>
       <step adapter="video-rec" do="after"/>`,
    );

  it("moves hand-like only while a <video> records, by default", async () => {
    await new FlowCommand().execute(["-f", flow()]);
    expect(motions).toEqual(["before:instant", "inside:human", "after:instant"]);
    expect(startMotion).toBe("human");
  });

  it("draws the cursor by default and not with AXN_DEV_FLOW_CURSOR=off", async () => {
    await new FlowCommand().execute(["-f", flow()]);
    expect(cursors).toEqual(["cursor", "cursor", "cursor"]);
    cursors.length = 0;
    process.env.AXN_DEV_FLOW_CURSOR = "off";
    await new FlowCommand().execute(["-f", flow()]);
    expect(cursors).toEqual(["none", "none", "none"]);
  });

  it.each(["human", "instant"])("--pointer %s applies everywhere", async (mode) => {
    await new FlowCommand().execute(["-f", flow(), "--pointer", mode]);
    expect(motions).toEqual([`before:${mode}`, `inside:${mode}`, `after:${mode}`]);
  });

  it("rejects an unknown --pointer value", async () => {
    await expect(new FlowCommand().execute(["-f", flow(), "--pointer", "wobbly"])).rejects.toThrow(
      /--pointer must be one of auto, instant, human/,
    );
  });
});

describe("captions of a <video>", () => {
  it("writes one cue per described step, timed from the recording's start", async () => {
    const file = writeFlow(
      "captions.xml",
      `<video name="tour">
         <step adapter="video-rec" do="a" description="Log in to AdminCentral"/>
         <step adapter="video-rec" do="quiet"/>
         <step adapter="video-rec" do="b" description="Open the Assets app"/>
       </video>`,
    );
    await new FlowCommand().execute(["-f", file]);
    const captions = latestFlow().evidence.find((e: any) => e.kind === "captions");
    expect(captions).toMatchObject({ name: "tour" });
    expect(captions.path).toMatch(/tour\.srt$/);
    const srt = readFileSync(captions.path, "utf-8");
    expect(srt).toMatch(/^1\n\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}\nLog in to AdminCentral\n\n2\n/);
    expect(srt).toContain("Open the Assets app");
    expect(srt.match(/ --> /g)).toHaveLength(2);
  });

  it("writes no captions when no step inside has a description", async () => {
    const file = writeFlow("captions-none.xml", `<video name="bare"><step adapter="video-rec" do="a"/></video>`);
    await new FlowCommand().execute(["-f", file]);
    expect(latestFlow().evidence.map((e: any) => e.kind)).toEqual(["video"]);
  });
});

describe("trace of a <video>", () => {
  const flow = (attr = "") =>
    writeFlow("trace.xml", `<step adapter="video-rec" do="out"/><video name="t"${attr}><step adapter="video-rec" do="in"/></video>`);
  const kinds = () => latestFlow().evidence.map((e: any) => e.kind).sort();

  it("is off by default, and the adapter is told so only inside the recording", async () => {
    await new FlowCommand().execute(["-f", flow()]);
    expect(traceAsked).toEqual([false]);
    expect(recordingInRun).toEqual(["out:-", "in:recording"]);
    expect(kinds()).toEqual(["video"]);
  });

  it('is asked for by <video trace="true"> and reported as trace evidence', async () => {
    await new FlowCommand().execute(["-f", flow(' trace="true"')]);
    expect(traceAsked).toEqual([true]);
    expect(kinds()).toEqual(["trace", "video"]);
    expect(latestFlow().evidence.find((e: any) => e.kind === "trace").path).toMatch(/t\.zip$/);
  });

  it("--trace and --no-trace override the flow's trace=", async () => {
    await new FlowCommand().execute(["-f", flow(' trace="false"'), "--trace"]);
    await new FlowCommand().execute(["-f", flow(' trace="true"'), "--no-trace"]);
    expect(traceAsked).toEqual([true, false]);
  });

  it("defaults from flow.trace in config.yaml, which trace= still overrides", async () => {
    const home = join(TMP, "home");
    mkdirSync(join(home, ".axn-dev"), { recursive: true });
    writeFileSync(join(home, ".axn-dev", "config.yaml"), "flow:\n  trace: true\n");
    vi.stubEnv("HOME", home);
    await new FlowCommand().execute(["-f", flow()]);
    await new FlowCommand().execute(["-f", flow(' trace="false"')]);
    expect(traceAsked).toEqual([true, false]);
  });

  it("rejects a flow.trace in config.yaml that is not a boolean", async () => {
    const home = join(TMP, "home-bad");
    mkdirSync(join(home, ".axn-dev"), { recursive: true });
    writeFileSync(join(home, ".axn-dev", "config.yaml"), "flow:\n  trace: sometimes\n");
    vi.stubEnv("HOME", home);
    await expect(new FlowCommand().execute(["-f", flow()])).rejects.toThrow(/flow.trace in config.yaml must be true or false/);
  });

  it("warns and still keeps the video when the adapter writes no trace", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const file = writeFlow("trace-legacy.xml", `<video name="old" trace="true"><step adapter="video-legacy" do="x"/></video>`);
    await new FlowCommand().execute(["-f", file]);
    expect(warn.mock.calls.flat().join("\n")).toMatch(/<video name="old">: adapter 'video-legacy' wrote no trace/);
    expect(kinds()).toEqual(["video"]);
    warn.mockRestore();
  });
});
