import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { writeFileSync, mkdirSync, rmSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { registerFlowAdapter, type FlowAdapter } from "@axn-dev/core";
import { FlowCommand } from "./flow.js";

const TMP = join(tmpdir(), "axn-flow-adapter-picture-test-" + process.pid);
const events: string[] = [];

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
    name: "picture-rec",
    tags: [],
    load: (): FlowAdapter => {
      let target = "";
      return {
        run: (step) => {
          const what = step.args?.do ?? "?";
          events.push(`run:${what}`);
          return `DID ${what}`;
        },
        picture: (name, dir) => {
          target = join(dir, `${name}.png`);
          writeFileSync(target, "fake png");
          events.push(`picture:${name}`);
          return target;
        },
      };
    },
  });
  registerFlowAdapter({ name: "no-picture", tags: [], load: () => ({ run: () => "ok" }) });
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
afterEach(() => {
  events.length = 0;
});

describe("<picture> in an adapter flow", () => {
  it("captures through the named adapter and reports the file as evidence", async () => {
    const file = writeFlow(
      "picture.xml",
      `<step adapter="picture-rec" do="before"/>
       <picture name="shot" adapter="picture-rec"/>
       <step adapter="picture-rec" do="after"/>`,
    );
    await new FlowCommand().execute(["-f", file]);
    expect(events).toEqual(["run:before", "picture:shot", "run:after"]);
    const flow = latestFlow();
    expect(flow.passed).toBe(true);
    expect(flow.evidence).toHaveLength(1);
    expect(flow.evidence[0]).toMatchObject({ kind: "picture", name: "shot" });
    expect(flow.evidence[0].path).toContain(join(".reports", "evidence"));
    expect(existsSync(flow.evidence[0].path)).toBe(true);
  });

  it("fails with a clear message when the adapter cannot capture", async () => {
    const file = writeFlow(
      "picture-none.xml",
      `<step adapter="no-picture" do="x"/><picture name="p" adapter="no-picture"/>`,
    );
    await expect(new FlowCommand().execute(["-f", file])).rejects.toThrow();
    expect(latestFlow().error).toMatch(/adapter 'no-picture' cannot capture pictures/);
  });

  it("fails with a clear message when no adapter is set", async () => {
    const file = writeFlow(
      "picture-unbound.xml",
      `<step adapter="picture-rec" do="x"/><picture name="p"/>`,
    );
    await expect(new FlowCommand().execute(["-f", file])).rejects.toThrow();
    expect(latestFlow().error).toMatch(/needs a capturing adapter/);
  });
});
