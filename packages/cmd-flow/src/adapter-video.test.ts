import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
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
          if (what === "fail") throw new Error("boom");
          return `DID ${what}`;
        },
        videoStart: (name, dir, ctx) => {
          startMotion = ctx.pointer?.motion;
          target = join(dir, `${name}.webm`);
          events.push(`start:${name}`);
        },
        videoStop: (name) => {
          writeFileSync(target, "fake video");
          events.push(`stop:${name}`);
          return target;
        },
      };
    },
  });
  registerFlowAdapter({ name: "no-video", tags: [], load: () => ({ run: () => "ok" }) });
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
afterEach(() => {
  events.length = 0;
  motions.length = 0;
  cursors.length = 0;
  delete process.env.AXN_DEV_FLOW_CURSOR;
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
