import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { loadFlowsFromFile, parseFlow, isEvidencePathAllowed, evidenceDirFor, parseMetricLine, extractEmittedMetrics } from "./flow-util.js";

const TMP = join(tmpdir(), "axn-flow-parse-test-" + process.pid);

beforeAll(() => mkdirSync(TMP, { recursive: true }));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

function writeFlow(name: string, xml: string): string {
  const file = join(TMP, name);
  writeFileSync(file, xml);
  return file;
}

describe("<env> vars — unset", () => {
  const steps = `<steps><step src="a.ts"/></steps>`;

  it("<var unset/> records the name in envUnset, not env", () => {
    const file = writeFlow(
      "unset.xml",
      `<flows><flow name="f"><env>
        <var name="KEEP" value="1"/>
        <var name="DROP" unset/>
      </env>${steps}</flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.env).toEqual({ KEEP: "1" });
    expect(flow.envUnset).toEqual(["DROP"]);
  });

  it("unset=\"true\" and unset=\"false\" behave", () => {
    const file = writeFlow(
      "unset-attr.xml",
      `<flows><flow name="f"><env>
        <var name="A" unset="true"/>
        <var name="B" unset="false" value="2"/>
      </env>${steps}</flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.env).toEqual({ B: "2" });
    expect(flow.envUnset).toEqual(["A"]);
  });

  it("rejects <var> combining value and unset", () => {
    const file = writeFlow(
      "unset-both.xml",
      `<flows><flow name="f"><env><var name="X" value="1" unset/></env>${steps}</flow></flows>`
    );
    expect(() => loadFlowsFromFile(file)).toThrow(/cannot combine 'value' and 'unset'/);
  });

  it("last <var> wins when a name is declared twice", () => {
    const file = writeFlow(
      "unset-twice.xml",
      `<flows><flow name="f"><env>
        <var name="A" unset/>
        <var name="A" value="back"/>
        <var name="B" value="x"/>
        <var name="B" unset/>
      </env>${steps}</flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.env).toEqual({ A: "back" });
    expect(flow.envUnset).toEqual(["B"]);
  });
});

describe("loadFlowsFromFile — evidence steps", () => {
  it("parses <picture> with name, selector and fullPage", () => {
    const file = writeFlow(
      "picture.xml",
      `<?xml version="1.0"?>
      <flows>
        <flow name="pic" orchestrator="orchestrators/pw.ts">
          <scenarios>
            <scenario name="s" service="web" adapter="tsAdapter"/>
          </scenarios>
          <steps>
            <step src="steps/login.ts">Log in</step>
            <picture name="after-login" />
            <picture name="grid" selector=".data-grid" />
            <picture name="full" fullPage="true" />
            <assertions><assert that="exitCode" value="0"/></assertions>
          </steps>
        </flow>
      </flows>`
    );

    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps.map((s) => s.type)).toEqual([
      "script",
      "picture",
      "picture",
      "picture",
      "assertions",
    ]);

    const [plain, el, full] = flow.steps.slice(1, 4);
    expect(plain).toMatchObject({ type: "picture", name: "after-login" });
    expect(plain.selector).toBeUndefined();
    expect(el).toMatchObject({ type: "picture", name: "grid", selector: ".data-grid" });
    expect(full).toMatchObject({ type: "picture", name: "full", fullPage: true });
  });

  it("parses <video trace> as true, false, or absent, and rejects anything else", () => {
    const flowWith = (attr: string) =>
      writeFlow(
        "video-trace.xml",
        `<?xml version="1.0"?><flows><flow name="t" adapter="x"><steps>
           <video name="v"${attr}><step action="a"/></video>
         </steps></flow></flows>`,
      );
    const traceOf = (attr: string) => loadFlowsFromFile(flowWith(attr))[0].steps[0].trace;
    expect(traceOf(' trace="true"')).toBe(true);
    expect(traceOf(' trace="false"')).toBe(false);
    expect(traceOf("")).toBeUndefined();
    expect(() => loadFlowsFromFile(flowWith(' trace="yes"'))).toThrow(/<video name="v">: trace must be "true" or "false", got "yes"/);
  });

  it("parses <video> with nested steps in order", () => {
    const file = writeFlow(
      "video.xml",
      `<?xml version="1.0"?>
      <flows>
        <flow name="vid" orchestrator="orchestrators/pw.ts">
          <scenarios>
            <scenario name="s" service="web" adapter="tsAdapter"/>
          </scenarios>
          <steps>
            <step src="steps/login.ts"/>
            <video name="booking">
              <step src="steps/open.ts">Open booking</step>
              <picture name="mid-video" />
              <step src="steps/confirm.ts"/>
            </video>
            <assertions><assert that="exitCode" value="0"/></assertions>
          </steps>
        </flow>
      </flows>`
    );

    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps.map((s) => s.type)).toEqual(["script", "video", "assertions"]);

    const video = flow.steps[1];
    expect(video.name).toBe("booking");
    expect(video.children?.map((c) => c.type)).toEqual(["script", "picture", "script"]);
    expect(video.children?.[0]).toMatchObject({ src: "steps/open.ts", description: "Open booking" });
    expect(video.children?.[1]).toMatchObject({ name: "mid-video" });
  });

  it("uses the tag body as description for <picture>", () => {
    const file = writeFlow(
      "pic-desc.xml",
      `<?xml version="1.0"?>
      <flows>
        <flow name="d" orchestrator="o.ts">
          <scenarios><scenario name="s" service="web" adapter="tsAdapter"/></scenarios>
          <steps>
            <picture name="shot">Screenshot of the landing page</picture>
          </steps>
        </flow>
      </flows>`
    );

    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps[0]).toMatchObject({
      type: "picture",
      name: "shot",
      description: "Screenshot of the landing page",
    });
  });

  it("parses <flow base-url> as the default deployment URL", () => {
    const file = writeFlow(
      "base-url.xml",
      `<?xml version="1.0"?>
      <flows>
        <flow name="d" orchestrator="o.ts" base-url="https://staging.example.com">
          <scenarios><scenario name="s" service="web" adapter="tsAdapter" url="https://prod.example.com"/></scenarios>
          <steps><script>await page.goto('/')</script></steps>
        </flow>
      </flows>`
    );

    const [flow] = loadFlowsFromFile(file);
    expect(flow.baseUrl).toBe("https://staging.example.com");
    expect(flow.scenarios[0].url).toBe("https://prod.example.com");
  });

  it("allows non-script step types inside <video>", () => {
    const file = writeFlow(
      "video-mixed.xml",
      `<?xml version="1.0"?>
      <flows>
        <flow name="vm" orchestrator="o.ts">
          <scenarios><scenario name="s" service="web" adapter="tsAdapter"/></scenarios>
          <steps>
            <video name="seg">
              <usermessage value="hello">Say hi</usermessage>
              <assertions><assert that="contains" value="hi"/></assertions>
            </video>
          </steps>
        </flow>
      </flows>`
    );

    const [flow] = loadFlowsFromFile(file);
    const video = flow.steps[0];
    expect(video.type).toBe("video");
    expect(video.children?.map((c) => c.type)).toEqual(["message", "assertions"]);
    expect(video.children?.[0]).toMatchObject({ value: "hello", description: "Say hi" });
  });

  it("keeps document order for evidence mixed with steps and assertions", () => {
    const file = writeFlow(
      "order.xml",
      `<?xml version="1.0"?>
      <flows>
        <flow name="ord" orchestrator="o.ts">
          <scenarios><scenario name="s" service="web" adapter="tsAdapter"/></scenarios>
          <steps>
            <picture name="first" />
            <step src="a.ts"/>
            <assertions><assert that="exitCode" value="0"/></assertions>
            <video name="seg"><step src="b.ts"/></video>
            <picture name="last" />
          </steps>
        </flow>
      </flows>`
    );

    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps.map((s) => s.type)).toEqual([
      "picture",
      "script",
      "assertions",
      "video",
      "picture",
    ]);
  });
});

describe("parseFlow — flat-parse fallback for evidence", () => {
  it("converts flat picture/video items into evidence steps", () => {
    // Mirrors the shape the flat XMLParser produces for <steps> children.
    const raw = {
      name: "flat",
      steps: {
        step: [{ src: "a.ts" }],
        picture: [{ name: "p1", selector: ".x" }],
        video: [
          {
            name: "v",
            step: [{ src: "b.ts" }],
            picture: [{ name: "inner" }],
          },
        ],
      },
    };

    const flow = parseFlow(raw);
    expect(flow.steps.map((s) => s.type)).toEqual(["script", "picture", "video"]);
    expect(flow.steps[1]).toMatchObject({ name: "p1", selector: ".x" });

    const video = flow.steps[2];
    expect(video.name).toBe("v");
    expect(video.children?.map((c) => c.type)).toEqual(["script", "picture"]);
    expect(video.children?.[0]).toMatchObject({ src: "b.ts" });
    expect(video.children?.[1]).toMatchObject({ name: "inner" });
  });
});

describe("evidenceDirFor", () => {
  it("creates <root>/flows/.reports/evidence/<slug>-<ts>/", () => {
    const proj = join(TMP, "proj");
    mkdirSync(join(proj, "scenarios"), { recursive: true });
    const flowFile = join(proj, "flows", "f.xml");

    const dir = evidenceDirFor(flowFile, "My Flow!");
    expect(dir.startsWith(join(proj, "flows", ".reports", "evidence") + sep)).toBe(true);
    expect(dir).toMatch(/my-flow-/);
    expect(existsSync(dir)).toBe(true);
  });
});

describe("isEvidencePathAllowed", () => {
  const roots = ["/repos/integration"];

  it("accepts files under <root>/flows/.reports/evidence/", () => {
    expect(
      isEvidencePathAllowed("/repos/integration/flows/.reports/evidence/run-1/a.png", roots)
    ).toBe(true);
    expect(
      isEvidencePathAllowed("/repos/integration/flows/.reports/evidence/run-1/nested/v.webm", roots)
    ).toBe(true);
  });

  it("rejects paths outside evidence dirs or unknown roots", () => {
    expect(isEvidencePathAllowed("/repos/integration/flows/.reports/flow-report-1.json", roots)).toBe(false);
    expect(isEvidencePathAllowed("/repos/integration/flows/evil.png", roots)).toBe(false);
    expect(isEvidencePathAllowed("/other/flows/.reports/evidence/run/a.png", roots)).toBe(false);
    expect(isEvidencePathAllowed("/repos/integration/../integration/flows/.reports/evidence/x/a.png", roots)).toBe(true);
  });
});

describe("runner attribute", () => {
  it("parses <flow runner=\"pw\"> and the <flows> file-level default", () => {
    const file = writeFlow(
      "runner.xml",
      `<?xml version="1.0"?>
      <flows runner="pw">
        <flow name="uses-default">
          <steps><step src="a.ts"/></steps>
        </flow>
        <flow name="overrides" runner="axn">
          <steps><step src="a.ts"/></steps>
        </flow>
      </flows>`
    );
    const [a, b] = loadFlowsFromFile(file);
    expect(a.runner).toBe("pw");
    expect(b.runner).toBe("axn");
  });

  it("normalizes legacy → axn and rejects unknown runners", () => {
    const legacy = writeFlow(
      "runner-legacy.xml",
      `<flows><flow name="f" runner="legacy"><steps><step src="a.ts"/></steps></flow></flows>`
    );
    expect(loadFlowsFromFile(legacy)[0].runner).toBe("axn");

    const bad = writeFlow(
      "runner-bad.xml",
      `<flows><flow name="f" runner="vitest"><steps><step src="a.ts"/></steps></flow></flows>`
    );
    expect(() => loadFlowsFromFile(bad)).toThrow(/Unknown flow runner 'vitest'/);
  });
});

describe("<repeat> blocks", () => {
  it("parses num/success and ordered children", () => {
    const file = writeFlow(
      "repeat.xml",
      `<flows><flow name="flaky">
        <steps>
          <repeat num="10" success="0.8">
            <step src="flaky.ts">flaky bit</step>
            <usermessage>hi</usermessage>
            <assertions><assert that="contains" value="ok"/></assertions>
          </repeat>
          <assertions><assert that="exitCode" value="0"/></assertions>
        </steps>
      </flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps.map((s) => s.type)).toEqual(["repeat", "assertions"]);
    const rep = flow.steps[0];
    expect(rep.num).toBe(10);
    expect(rep.success).toBeCloseTo(0.8);
    expect(rep.children?.map((c) => c.type)).toEqual(["script", "message", "assertions"]);
  });

  it("accepts percent success and defaults success to 1", () => {
    const file = writeFlow(
      "repeat-pct.xml",
      `<flows><flow name="f">
        <steps>
          <repeat num="4" success="80%"><assertions/></repeat>
          <repeat num="3"><assertions/></repeat>
        </steps>
      </flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps[0].success).toBeCloseTo(0.8);
    expect(flow.steps[1].success).toBe(1);
  });

  it("rejects a missing/invalid num and out-of-range success", () => {
    for (const [name, attrs, re] of [
      ["r-nonum", "", /positive integer 'num'/],
      ["r-zeronum", 'num="0"', /positive integer 'num'/],
      ["r-badsucc", 'num="3" success="abc"', /must be a rate/],
      ["r-succ0", 'num="3" success="0"', /out of range/],
      ["r-succ200", 'num="3" success="200"', /out of range/],
    ] as const) {
      const file = writeFlow(
        `${name}.xml`,
        `<flows><flow name="f"><steps><repeat ${attrs}><assertions/></repeat></steps></flow></flows>`
      );
      expect(() => loadFlowsFromFile(file), name).toThrow(re);
    }
  });

  it("expands step-file refs inside <repeat>", () => {
    mkdirSync(join(TMP, "steps"), { recursive: true });
    writeFileSync(join(TMP, "steps", "login.xml"), `<step src="ft-login.ts"/>`);
    const file = writeFlow(
      "repeat-ref.xml",
      `<flows><flow name="f"><steps>
        <repeat num="2"><step action="login"/></repeat>
      </steps></flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps[0].children?.[0].src).toBe("steps/ft-login.ts");
  });
});

describe('that="llm" assertion attrs', () => {
  it("parses prompt and judge attributes", () => {
    const file = writeFlow(
      "llm.xml",
      `<flows><flow name="f"><steps>
        <assertions>
          <assert that="llm" prompt="states a concrete time" judge="ollama/llama3.1"/>
          <assert that="llm" value="mentions Berlin" judge="https://jev.example/eval"/>
        </assertions>
      </steps></flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    const [a1, a2] = flow.steps[0].assertions ?? [];
    expect(a1).toMatchObject({ that: "llm", prompt: "states a concrete time", judge: "ollama/llama3.1" });
    expect(a2).toMatchObject({ that: "llm", value: "mentions Berlin", judge: "https://jev.example/eval" });
  });
});

describe("<extract> DOM step", () => {
  it("parses selector/attr/url and keeps order", () => {
    const file = writeFlow(
      "extract.xml",
      `<flows><flow name="f">
        <steps>
          <step src="open.ts"/>
          <extract selector=".chat .bubble:last-child"/>
          <extract selector="#count" attr="value" url="\${BASE_URL}/app"/>
          <assertions><assert that="contains" value="hi"/></assertions>
        </steps>
      </flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps.map((s) => s.type)).toEqual(["script", "extract", "extract", "assertions"]);
    expect(flow.steps[1]).toMatchObject({ selector: ".chat .bubble:last-child" });
    expect(flow.steps[2]).toMatchObject({ selector: "#count", attr: "value", url: "${BASE_URL}/app" });
  });

  it("requires selector", () => {
    const file = writeFlow(
      "extract-nosel.xml",
      `<flows><flow name="f"><steps><extract attr="text"/></steps></flow></flows>`
    );
    expect(() => loadFlowsFromFile(file)).toThrow(/requires a 'selector'/);
  });
});

describe("nested + bare asserts", () => {
  it("collects <assert>/<assertions> children on producing steps", () => {
    const file = writeFlow(
      "nested.xml",
      `<flows><flow name="f">
        <steps>
          <usermessage>hi<assert that="contains" value="ok"/></usermessage>
          <extract selector=".msg">
            <assert that="llm" judge="ollama/x">rubric text</assert>
          </extract>
          <step src="s.ts">
            <assertions fresh="true"><assert that="duration" max="2000"/></assertions>
          </step>
        </steps>
      </flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps[0].assertions).toHaveLength(1);
    expect(flow.steps[1].assertions?.[0]).toMatchObject({ that: "llm", judge: "ollama/x", description: "rubric text" });
    expect(flow.steps[2].assertions?.[0]).toMatchObject({ that: "duration", max: 2000, fresh: true });
  });

  it("parses a bare <assert> as a one-assertion block", () => {
    const file = writeFlow(
      "bare.xml",
      `<flows><flow name="f">
        <steps>
          <step src="a.ts"/>
          <assert that="contains" value="done" fresh="true"/>
        </steps>
      </flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps[1]).toMatchObject({
      type: "assertions",
      assertions: [{ that: "contains", value: "done", fresh: true }],
    });
  });
});

describe("<flow adapter> — default step adapter", () => {
  it("applies to adapter-less script steps, leaves others untouched", () => {
    const file = writeFlow(
      "flow-adapter.xml",
      `<?xml version="1.0"?>
      <flows>
        <flow name="f" adapter="my-adapter">
          <steps>
            <step adapter="axn-term" action="a"/>
            <step>console.log("b")</step>
            <script src="x.ts"/>
            <usermessage>hi</usermessage>
            <my-tag action="c"/>
          </steps>
        </flow>
      </flows>`,
    );
    const flow = loadFlowsFromFile(file)[0];
    expect(flow.adapter).toBe("my-adapter");
    const steps = flow.steps;
    // explicit adapter kept
    expect(steps[0].adapter).toBe("axn-term");
    // adapter-less script step inherits
    expect(steps[1].adapter).toBe("my-adapter");
    expect(steps[2].adapter).toBe("my-adapter");
    // usermessage + custom tags unaffected
    expect(steps[3].adapter).toBeUndefined();
    expect(steps[4].adapter).toBeUndefined();
  });
});

describe("<flow adapter> — action= steps", () => {
  it("routes action= to the flow adapter, also inside <video>, while file= still loads a step file", () => {
    const dir = mkdtempSync(join(tmpdir(), "flow-adapter-action-"));
    mkdirSync(join(dir, "steps"));
    writeFileSync(join(dir, "steps", "shared.xml"), `<step adapter="other" action="x"/>`);
    const file = join(dir, "f.xml");
    writeFileSync(
      file,
      `<flows><flow name="f" adapter="my-adapter"><steps>
         <step action="provision" timeout="5"/>
         <video name="v"><step action="login"/></video>
         <step file="steps/shared.xml"/>
       </steps></flow></flows>`,
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps[0]).toMatchObject({ adapter: "my-adapter", args: { action: "provision", timeout: "5" } });
    expect(flow.steps[1].children?.[0]).toMatchObject({ adapter: "my-adapter", args: { action: "login" } });
    expect(flow.steps[2]).toMatchObject({ adapter: "other", args: { action: "x" } });
  });
});

describe("loadFlowsFromFile — deployment targets", () => {
  it("parses url= on <scenario> as an explicit deployment target", () => {
    const file = writeFlow(
      "deploy.xml",
      `<?xml version="1.0"?>
      <flows>
        <flow name="staging">
          <scenarios>
            <scenario name="staging" service="app" adapter="tsAdapter" url="https://staging.example.com/"/>
            <scenario name="local" service="web" adapter="tsAdapter"/>
          </scenarios>
          <steps><step src="steps/x.ts"/></steps>
        </flow>
      </flows>`,
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.scenarios[0]).toMatchObject({
      name: "staging",
      url: "https://staging.example.com/",
    });
    expect(flow.scenarios[1].url).toBeUndefined();
  });
});

describe("emitted metrics — AXN_METRIC lines", () => {
  it("parses a full metric line", () => {
    const m = parseMetricLine('AXN_METRIC {"name":"app.ms","value":1230,"unit":"ms","samples":[1,2],"better":"lower","description":"d"}');
    expect(m).toEqual({
      name: "app.ms", value: 1230, unit: "ms",
      samples: [1, 2], better: "lower", description: "d",
    });
  });

  it("accepts bare name+value and numeric strings", () => {
    expect(parseMetricLine('AXN_METRIC {"name":"n","value":"42"}')).toEqual({ name: "n", value: 42 });
  });

  it("rejects non-metric lines and malformed payloads", () => {
    expect(parseMetricLine("plain output")).toBeNull();
    expect(parseMetricLine("AXN_METRIC not-json")).toBeNull();
    expect(parseMetricLine('AXN_METRIC {"value":1}')).toBeNull(); // no name
    expect(parseMetricLine('AXN_METRIC {"name":"n"}')).toBeNull(); // no value
    expect(parseMetricLine('AXN_METRIC {"name":"n","value":"abc"}')).toBeNull();
  });

  it("extract strips metric lines and dedupes by name (last wins)", () => {
    const out = [
      "app started",
      'AXN_METRIC {"name":"a","value":1}',
      'AXN_METRIC {"name":"b","value":2,"unit":"mb"}',
      'AXN_METRIC {"name":"a","value":9}',
      "done",
    ].join("\n");
    const r = extractEmittedMetrics(out);
    expect(r.output).toBe("app started\ndone");
    expect(r.metrics).toEqual([
      { name: "a", value: 9 },
      { name: "b", value: 2, unit: "mb" },
    ]);
  });

  it("passes output without metric lines through untouched", () => {
    expect(extractEmittedMetrics("a\nb")).toEqual({ output: "a\nb", metrics: [] });
  });
});

describe("loadFlowsFromFile — flow-level <assertions>", () => {
  it("keeps <assertions> blocks written directly under <flow>, in document order", () => {
    const file = writeFlow(
      "flow-level-asserts.xml",
      `<?xml version="1.0"?>
      <flows>
        <flow name="f" orchestrator="orchestrators/simple.ts">
          <description>d</description>
          <scenarios><scenario name="s" service="x" adapter="tsAdapter"/></scenarios>
          <steps>
            <step src="a.ts">do the thing</step>
          </steps>
          <assertions desc="post-checks">
            <assert that="exitCode" value="0"/>
            <assert that="contains" value="done"/>
          </assertions>
        </flow>
      </flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps.map((s) => s.type)).toEqual(["script", "assertions"]);
    expect(flow.steps[1].assertions).toMatchObject([
      { that: "exitCode", value: "0", description: "post-checks" },
      { that: "contains", value: "done", description: "post-checks" },
    ]);
    // flow.assertions stays the flattened union used for execution
    expect(flow.assertions).toMatchObject([
      { that: "exitCode", value: "0" },
      { that: "contains", value: "done" },
    ]);
  });

  it("honours document order for flow-level blocks around <steps>", () => {
    const file = writeFlow(
      "flow-level-asserts-order.xml",
      `<flows><flow name="f">
        <assertions><assert that="contains" value="early"/></assertions>
        <steps><step src="a.ts"/></steps>
        <assertions><assert that="contains" value="late"/></assertions>
      </flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps.map((s) => s.type)).toEqual(["assertions", "script", "assertions"]);
    expect(flow.steps[0].assertions?.[0]).toMatchObject({ that: "contains", value: "early" });
    expect(flow.steps[2].assertions?.[0]).toMatchObject({ that: "contains", value: "late" });
  });

  it("wraps a bare <assert> written directly under <flow>", () => {
    const file = writeFlow(
      "flow-level-assert.xml",
      `<flows><flow name="f">
        <steps><step src="a.ts"/></steps>
        <assert that="exitCode" value="0"/>
      </flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps.map((s) => s.type)).toEqual(["script", "assertions"]);
    expect(flow.steps[1].assertions).toMatchObject([{ that: "exitCode", value: "0" }]);
  });

  it("still ignores flow metadata children", () => {
    const file = writeFlow(
      "flow-meta.xml",
      `<flows><flow name="f">
        <description>d</description>
        <scenarios><scenario name="s" adapter="tsAdapter"/></scenarios>
        <setup><models><model provider="ollama" name="m"/></models></setup>
        <tags><tag>t</tag></tags>
        <env><var name="A" value="1"/></env>
        <steps><step src="a.ts"/></steps>
        <orchestrator-settings x="1"/>
      </flow></flows>`
    );
    const [flow] = loadFlowsFromFile(file);
    expect(flow.steps.map((s) => s.type)).toEqual(["script"]);
  });
});
