import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearStepExtensions, registerStepExtension } from "@axn-dev/core";
import { loadFlowsFromFile } from "./flow-util.js";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "axn-elements-"));
  mkdirSync(join(dir, "steps"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => clearStepExtensions());

function flowFile(name: string, body: string, flowAttrs = ""): string {
  const file = join(dir, name);
  writeFileSync(file, `<?xml version="1.0"?><flows><flow name="t" adapter="x"${flowAttrs}>${body}</flow></flows>`);
  return file;
}
const load = (file: string) => loadFlowsFromFile(file)[0];
const TEXT_TODAY = "One click opens the,& more.";

describe("step child elements", () => {
  it("keeps the inner markup of an element with element children, in order", () => {
    const f = load(flowFile("markup.xml", `<steps><step action="x"><recast-narrate narrator="guest">One click opens the <emphasis>AI Image Editor</emphasis>, <break time="400ms"/> &amp; more.</recast-narrate></step></steps>`));
    const el = f.steps[0].elements![0];
    expect(el.markup).toBe('One click opens the <emphasis>AI Image Editor</emphasis>, <break time="400ms"/> &amp; more.');
    expect(el.text).toBe(TEXT_TODAY);
    const plain = load(flowFile("plain.xml", `<steps><step action="x"><recast-narrate>Plain &amp; simple</recast-narrate></step></steps>`));
    expect(plain.steps[0].elements![0].markup).toBeUndefined();
  });

  it("keeps numeric text in markup as written", () => {
    const f = load(flowFile("numbers.xml", `<steps><step action="x"><recast-narrate>Version <emphasis>6.40</emphasis> and <emphasis>007</emphasis> <break time="2s"/> 1e3</recast-narrate></step></steps>`));
    expect(f.steps[0].elements![0].markup).toBe('Version <emphasis>6.40</emphasis> and <emphasis>007</emphasis> <break time="2s"/> 1e3');
  });

  it("keeps the author's spacing around markup, collapsing runs of whitespace", () => {
    const f = load(flowFile("spacing.xml", `<steps><step action="x"><recast-narrate>(<emphasis>x</emphasis>) "<emphasis>q</emphasis>" The <emphasis>AI</emphasis>s,
        <break time="400ms"/>  done.</recast-narrate></step></steps>`));
    expect(f.steps[0].elements![0].markup).toBe('(<emphasis>x</emphasis>) "<emphasis>q</emphasis>" The <emphasis>AI</emphasis>s, <break time="400ms"/> done.');
  });

  it("keeps every child but the asserts in order, and the description free of their text", () => {
    const f = load(flowFile("children.xml", `<steps>
      <step src="a.ts">Select the car
        <option key="k">v</option>
        <assert that="contains" value="ok"/>
        <recast-narrate>Spoken <b>text</b></recast-narrate>
      </step></steps>`));
    const step = f.steps[0];
    expect(step.description).toBe("Select the car");
    expect(step.assertions).toHaveLength(1);
    expect(step.elements).toEqual([
      { tag: "option", attrs: { key: "k" }, text: "v" },
      { tag: "recast-narrate", attrs: {}, text: "Spoken", markup: "Spoken <b>text</b>", childArgs: [{ tag: "b", attrs: {}, text: "text" }] },
    ]);
  });

  it("collects <x-settings> per section at flow, container and step, an empty one clearing", () => {
    const f = load(flowFile("settings.xml", `
      <recast-settings voiceover.voice="nova" speed.idle="3"/>
      <steps>
        <video name="v">
          <recast-settings output="dist/{video}.mp4"/>
          <step action="a">
            <recast-settings voiceover.voice="onyx"/>
            <other-settings/>
          </step>
        </video>
      </steps>`));
    expect(f.settings).toEqual({ recast: { "voiceover.voice": "nova", "speed.idle": "3" } });
    const video = f.steps[0];
    expect(video.settings).toEqual({ recast: { output: "dist/{video}.mp4" } });
    expect(video.children?.[0].settings).toEqual({ recast: { "voiceover.voice": "onyx" }, other: {} });
    expect(video.children?.[0].elements).toBeUndefined();
  });

  it("does not run a claimed element inside a container as a step", () => {
    registerStepExtension({ name: "recast", prefix: "recast", load: async () => ({ kind: "observe" }) });
    const video = load(flowFile("container.xml", `<steps><video name="v">
        <recast-intro src="intro.mp4"/>
        <step action="a"/>
        <unclaimed-tag/>
      </video></steps>`)).steps[0];
    expect(video.elements).toEqual([{ tag: "recast-intro", attrs: { src: "intro.mp4" } }]);
    expect(video.children?.map((c) => c.type)).toEqual(["script", "unclaimed-tag"]);
  });

  it("reports unknown <flow> attributes instead of dropping them", () => {
    const f = load(flowFile("attrs.xml", `<steps><step action="a"/></steps>`, ' recast-voice="onyx" base-url="http://x"'));
    expect(f.unknownAttributes).toEqual(["recast-voice"]);
  });
});

describe("step files carry their elements and settings", () => {
  beforeAll(() => {
    writeFileSync(join(dir, "steps", "select.xml"), `<step src="select.ts">Select
      <zoom-hint level="1.6"/>
      <recast-narrate>From the file</recast-narrate>
      <recast-settings voiceover.voice="nova" voiceover.speed="1"/>
    </step>`);
  });

  const ref = (name: string, inner: string) =>
    load(flowFile(name, `<steps><step file="steps/select.xml">${inner}</step></steps>`)).steps[0];

  it("inherits what the caller does not write", () => {
    const step = ref("inherit.xml", "");
    expect(step.elements?.map((e) => e.text ?? e.tag)).toEqual(["zoom-hint", "From the file"]);
    expect(step.settings).toEqual({ recast: { "voiceover.voice": "nova", "voiceover.speed": "1" } });
  });

  it("replaces per tag and per settings key", () => {
    const step = ref("replace.xml", `<recast-narrate>From the caller</recast-narrate><recast-settings voiceover.voice="onyx"/>`);
    expect(step.elements?.map((e) => e.text ?? e.tag)).toEqual(["zoom-hint", "From the caller"]);
    expect(step.settings).toEqual({ recast: { "voiceover.voice": "onyx", "voiceover.speed": "1" } });
  });

  it("removes an inherited element or section with an empty one", () => {
    const step = ref("remove.xml", `<recast-narrate/><recast-settings/>`);
    expect(step.elements?.map((e) => e.tag)).toEqual(["zoom-hint"]);
    expect(step.settings).toBeUndefined();
  });
});

describe("step-file refs keep the caller's asserts", () => {
  it("evaluates asserts nested in the reference along with the file's own", () => {
    writeFileSync(join(dir, "steps", "check.xml"), `<step src="c.ts"><assert that="contains" value="from-file"/></step>`);
    const step = load(flowFile("asserts.xml", `<steps><step file="steps/check.xml">
      <assert that="contains" value="from-caller"/>
    </step></steps>`)).steps[0];
    expect(step.assertions?.map((a) => a.value)).toEqual(["from-file", "from-caller"]);
  });
});
