import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FlowAdapterContext, FlowAdapterStep, FlowRecordingResult } from "@axn-dev/core";
import { recastExtension } from "./extension.js";

const step = { args: {} } as FlowAdapterStep;

function ctx(over: Partial<FlowAdapterContext> = {}, marks?: string[]): FlowAdapterContext {
  return {
    flowName: "demo",
    flow: { name: "demo" },
    flowDir: "/tmp",
    env: {},
    baseUrl: "http://x",
    emitMetric: () => {},
    log: () => {},
    settings: () => over.settings?.("recast") ?? {},
    ...over,
  } as FlowAdapterContext;
}

function recordingCtx(marks: string[], settings: Record<string, unknown> = {}): FlowAdapterContext {
  const c = ctx({
    recording: { trace: true, name: "walkthrough", mark: async (t) => void marks.push(t) },
    settings: (s) => (s === "recast" ? settings : {}),
  });
  return c;
}

describe("recast extension — markers", () => {
  it("<recast-narrate> writes a narrate marker and collects the line's voice", async () => {
    const ext = recastExtension();
    const marks: string[] = [];
    const c = recordingCtx(marks, { voiceover: { provider: "openai", voice: "nova" } });
    await ext.before?.({ tag: "recast-narrate", attrs: {}, text: "  Hello demo. " }, step, c);
    expect(marks).toEqual(["__recast_narrate__: Hello demo."]);
    // collected for the sidecar — check via recordingStop
    const dir = mkdtempSync(join(tmpdir(), "recast-test-"));
    const trace = join(dir, "walkthrough.zip");
    writeFileSync(trace, "x");
    try {
      const r = await ext.recordingStop?.(
        { tag: "recast-settings", attrs: {} },
        { name: "walkthrough", trace } as FlowRecordingResult,
        c,
      );
      const sidecar = JSON.parse(readFileSync(join(dir, "walkthrough.recast.json"), "utf8"));
      expect(sidecar.narrate).toEqual([{ text: "Hello demo.", voiceover: expect.objectContaining({ provider: "openai", voice: "nova" }) }]);
      expect(sidecar.flow).toBe("demo");
      expect(r?.evidence?.some((e) => e.path.endsWith("walkthrough.recast.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hidden narrate uses the hidden prefix", async () => {
    const ext = recastExtension();
    const marks: string[] = [];
    await ext.before?.({ tag: "recast-narrate", attrs: { hidden: "true" }, text: "secret" }, step, recordingCtx(marks));
    expect(marks).toEqual(["__recast_narrate_hidden__: secret"]);
  });

  it("<recast-wait-for-narration/> writes the boundary marker", async () => {
    const ext = recastExtension();
    const marks: string[] = [];
    await ext.before?.({ tag: "recast-wait-for-narration", attrs: {} }, step, recordingCtx(marks));
    expect(marks).toEqual(["__recast_wait_for_narration__"]);
  });

  it("<recast-highlight> carries the viewport box as JSON", async () => {
    const ext = recastExtension();
    const marks: string[] = [];
    await ext.before?.(
      { tag: "recast-highlight", attrs: { box: "10,20,100,40", color: "#ff0", duration: "narration" } },
      step,
      recordingCtx(marks),
    );
    expect(marks).toEqual(['__recast_highlight__: {"x":10,"y":20,"width":100,"height":40,"color":"#ff0","duration":"narration"}']);
  });

  it("<recast-highlight> without a valid box throws (a warning as observe)", async () => {
    const ext = recastExtension();
    await expect(ext.before?.({ tag: "recast-highlight", attrs: {} }, step, recordingCtx([]))).rejects.toThrow(/box="x,y,w,h"/);
  });

  it("markers outside a recording warn once per video, not per step", async () => {
    const ext = recastExtension();
    const c = ctx(); // no recording
    const el = { tag: "recast-narrate", attrs: {}, text: "line" };
    await expect(ext.before?.(el, step, c)).rejects.toThrow(/trace markers/);
    await expect(ext.before?.(el, step, c)).resolves.toBeUndefined();
  });
});

describe("recast extension — recordingStop", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "recast-test-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const rec = (over: Partial<FlowRecordingResult> = {}): FlowRecordingResult => ({
    name: "walkthrough",
    ...over,
  });

  it("no trace and no recast usage is a no-op", async () => {
    const ext = recastExtension();
    const r = await ext.recordingStop?.({ tag: "recast-settings", attrs: {} }, rec(), ctx());
    expect(r).toBeUndefined();
  });

  it("no trace but narrate lines → warns (throws, observe)", async () => {
    const ext = recastExtension();
    const marks: string[] = [];
    const c = recordingCtx(marks);
    await ext.before?.({ tag: "recast-narrate", attrs: {}, text: "hi" }, step, c);
    await expect(ext.recordingStop?.({ tag: "x-recast", attrs: {} }, rec(), c)).rejects.toThrow(/trace="true"/);
  });

  it("writes the sidecar with resolved settings; manual render renders nothing", async () => {
    const ext = recastExtension();
    const trace = join(dir, "walkthrough.zip");
    writeFileSync(trace, "x");
    const c = ctx({ settings: (s) => (s === "recast" ? { render: "manual", speed: { idle: 3 } } : {}) });
    const r = await ext.recordingStop?.({ tag: "recast-settings", attrs: {} }, rec({ trace }), c);
    const sidecar = JSON.parse(readFileSync(join(dir, "walkthrough.recast.json"), "utf8"));
    expect(sidecar).toMatchObject({ version: 1, trace, settings: { render: "manual", speed: { idle: 3 } } });
    expect(r?.evidence).toHaveLength(1);
    expect(r?.evidence?.[0]?.kind).toBe("file");
  });
});

describe("recast extension — preflight", () => {
  const el = (tag: string, settings: Record<string, unknown> = {}, attrs: Record<string, string> = {}) => ({
    element: { tag, attrs },
    scope: "step" as const,
    where: 'flow "f" > video "v" > step 1',
    settings,
  });

  it("voiceover.provider without its API key is an error naming the var", async () => {
    const ext = recastExtension();
    const issues = await ext.preflight!({ flowName: "f", elements: [el("recast-narrate", { voiceover: { provider: "openai" } })], envNames: [] });
    expect(issues.some((i: { severity: string; message: string }) => i.severity === "error" && i.message.includes("OPENAI_API_KEY"))).toBe(true);
  });

  it("the key being set quiets the provider rule; narrators list as info", async () => {
    const ext = recastExtension();
    const issues = await ext.preflight!({
      flowName: "f",
      elements: [el("recast-narrate", { voiceover: { provider: "openai", voice: "nova" } })],
      envNames: ["OPENAI_API_KEY"],
    });
    expect(issues.filter((i: { severity: string; message: string }) => i.severity === "error")).toHaveLength(0);
    expect(issues.some((i: { severity: string; message: string }) => i.severity === "info" && i.message.includes("nova (openai)"))).toBe(true);
  });
});
