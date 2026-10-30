import { describe, it, expect } from "vitest";
import { dependencyPath, findArtifacts, mergeGraphs, parseDependencyTree, reach } from "./deps.js";

// Console form: what `mvn dependency:tree` prints, between Maven's own lines.
const CONSOLE = `[INFO] Scanning for projects...
[INFO] --- dependency:3.7.0:tree (default-cli) @ webapp ---
[INFO] info.acmedemo:webapp:war:6.4
[INFO] +- info.acmedemo:acmedemo-core:jar:6.4:compile
[INFO] |  +- org.apache.jackrabbit:jackrabbit-core:jar:2.20.0:compile
[INFO] |  |  \\- commons-io:commons-io:jar:2.11.0:compile
[INFO] |  \\- javax.inject:javax.inject:jar:1:compile
[INFO] +- info.acmedemo:acmedemo-rendering:jar:6.4:compile
[INFO] \\- junit:junit:jar:4.13:test
[INFO]
[INFO] ------------------------------------------------------------------------
[INFO] info.acmedemo:other-module:jar:6.4
[INFO] \\- info.acmedemo:acmedemo-core:jar:6.3:compile
[INFO] BUILD SUCCESS`;

// File form: -DoutputFile writes the trees alone, without [INFO].
const FILE = `info.acmedemo:acmedemo-rendering:jar:6.4
+- info.acmedemo:acmedemo-core:jar:6.4:provided
\\- org.freemarker:freemarker:jar:jdk8:2.3.32:compile
`;

describe("parseDependencyTree", () => {
  const g = parseDependencyTree(CONSOLE);
  const edges = g.edges.map((e) => `${e.from} > ${e.to} (${e.scope})`);

  it("reads every module's tree, nesting by indent, between Maven's own lines", () => {
    expect(edges).toEqual([
      "info.acmedemo:webapp > info.acmedemo:acmedemo-core (compile)",
      "info.acmedemo:acmedemo-core > org.apache.jackrabbit:jackrabbit-core (compile)",
      "org.apache.jackrabbit:jackrabbit-core > commons-io:commons-io (compile)",
      "info.acmedemo:acmedemo-core > javax.inject:javax.inject (compile)",
      "info.acmedemo:webapp > info.acmedemo:acmedemo-rendering (compile)",
      "info.acmedemo:webapp > junit:junit (test)",
      "info.acmedemo:other-module > info.acmedemo:acmedemo-core (compile)",
    ]);
  });

  it("keys artifacts by group:artifact, keeping every version seen, and marks the modules", () => {
    const core = g.artifacts.find((a) => a.key === "info.acmedemo:acmedemo-core")!;
    expect(core.versions).toEqual(["6.3", "6.4"]);
    expect(g.artifacts.filter((a) => a.module).map((a) => a.key)).toEqual(["info.acmedemo:webapp", "info.acmedemo:other-module"]);
  });

  it("reads -DoutputFile output and coordinates with a classifier", () => {
    const f = parseDependencyTree(FILE);
    expect(f.edges.map((e) => `${e.to}@${f.artifacts.find((a) => a.key === e.to)!.versions[0]} (${e.scope})`)).toEqual([
      "info.acmedemo:acmedemo-core@6.4 (provided)",
      "org.freemarker:freemarker@2.3.32 (compile)",
    ]);
  });
});

describe("parseDependencyTree — verbose output", () => {
  it("reads the edges Maven omits as duplicates or conflicts, without nesting under them", () => {
    const g = parseDependencyTree(`info.acmedemo:webapp:war:6.4
+- info.acmedemo:acmedemo-rendering:jar:6.4:compile
|  +- (info.acmedemo:acmedemo-core:jar:6.4:compile - omitted for duplicate)
|  \\- (commons-io:commons-io:jar:2.9.0:compile - omitted for conflict with 2.11.0)
\\- info.acmedemo:acmedemo-core:jar:6.4:compile
`);
    expect(g.edges.map((e) => `${e.from} > ${e.to}`)).toEqual([
      "info.acmedemo:webapp > info.acmedemo:acmedemo-rendering",
      "info.acmedemo:acmedemo-rendering > info.acmedemo:acmedemo-core",
      "info.acmedemo:acmedemo-rendering > commons-io:commons-io",
      "info.acmedemo:webapp > info.acmedemo:acmedemo-core",
    ]);
  });
});

describe("dependency queries", () => {
  const g = parseDependencyTree(CONSOLE);

  it("lists what an artifact depends on, transitively, at the shortest depth", () => {
    expect(reach(g, "info.acmedemo:webapp").map((r) => `${r.depth} ${r.key}`)).toEqual([
      "1 info.acmedemo:acmedemo-core",
      "1 info.acmedemo:acmedemo-rendering",
      "1 junit:junit",
      "2 javax.inject:javax.inject",
      "2 org.apache.jackrabbit:jackrabbit-core",
      "3 commons-io:commons-io",
    ]);
  });

  it("lists what depends on an artifact, and stops at a depth", () => {
    expect(reach(g, "commons-io:commons-io", true).map((r) => r.key)).toEqual([
      "org.apache.jackrabbit:jackrabbit-core",
      "info.acmedemo:acmedemo-core",
      "info.acmedemo:other-module",
      "info.acmedemo:webapp",
    ]);
    expect(reach(g, "info.acmedemo:acmedemo-core", true, 1).map((r) => r.key)).toEqual(["info.acmedemo:other-module", "info.acmedemo:webapp"]);
  });

  it("explains why one artifact pulls in another with the shortest chain", () => {
    expect(dependencyPath(g, "info.acmedemo:webapp", "commons-io:commons-io")).toEqual([
      "info.acmedemo:webapp",
      "info.acmedemo:acmedemo-core",
      "org.apache.jackrabbit:jackrabbit-core",
      "commons-io:commons-io",
    ]);
    expect(dependencyPath(g, "junit:junit", "commons-io:commons-io")).toBeNull();
  });

  it("matches an artifact by exact key, then artifact id, then substring", () => {
    expect(findArtifacts(g, "info.acmedemo:acmedemo-core").map((a) => a.key)).toEqual(["info.acmedemo:acmedemo-core"]);
    expect(findArtifacts(g, "junit").map((a) => a.key)).toEqual(["junit:junit"]);
    expect(findArtifacts(g, "acmedemo-r").map((a) => a.key)).toEqual(["info.acmedemo:acmedemo-rendering"]);
  });

  it("prefers the exact key when it is also a prefix of another artifact", () => {
    const both = parseDependencyTree("info.acmedemo:m:jar:1\n+- info.acmedemo:acmedemo-core:jar:6.4:compile\n\\- info.acmedemo:acmedemo-core-compatibility:jar:6.4:compile\n");
    expect(findArtifacts(both, "info.acmedemo:acmedemo-core").map((a) => a.key)).toEqual(["info.acmedemo:acmedemo-core"]);
    expect(findArtifacts(both, "acmedemo-core").map((a) => a.key)).toEqual(["info.acmedemo:acmedemo-core"]);
  });

  it("merges two projects' graphs, combining versions and deduplicating edges", () => {
    const merged = mergeGraphs(g, parseDependencyTree(FILE));
    expect(merged.edges.filter((e) => e.to === "info.acmedemo:acmedemo-core").map((e) => e.from).sort()).toEqual([
      "info.acmedemo:acmedemo-rendering",
      "info.acmedemo:other-module",
      "info.acmedemo:webapp",
    ]);
    expect(merged.artifacts.find((a) => a.key === "info.acmedemo:acmedemo-rendering")!.module).toBe(true);
  });
});
