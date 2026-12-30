import { describe, it, expect } from "vitest";
import type { CodeLocation } from "@axn-dev/core";
import { flattenSymbols, pickSymbolEntry, positionByTextScan, findRoot } from "./navigator.js";
import { pathToUri, uriToPath } from "./client.js";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const member: CodeLocation = { path: "/repo/src/a.ts", line: 10, typeName: "Greeter", memberName: "greet" };
const type: CodeLocation = { path: "/repo/src/a.ts", typeName: "Greeter" };

describe("flattenSymbols", () => {
  it("flattens hierarchical DocumentSymbol trees", () => {
    const r = (sl: number, sc: number) => ({ start: { line: sl, character: sc }, end: { line: sl, character: sc + 5 } });
    const flat = flattenSymbols(
      [
        { name: "Greeter", kind: 5, range: r(1, 0), selectionRange: r(1, 6), children: [{ name: "greet", kind: 6, range: r(9, 2), selectionRange: r(9, 8) }] },
      ],
      "file:///repo/src/a.ts",
    );
    expect(flat.map((s) => s.name)).toEqual(["Greeter", "greet"]);
    expect(flat[1].selectionRange.start).toEqual({ line: 9, character: 8 });
  });

  it("passes SymbolInformation (flat form) through", () => {
    const flat = flattenSymbols(
      [{ name: "greet", kind: 12, location: { uri: "file:///x", range: { start: { line: 3, character: 0 }, end: { line: 3, character: 9 } } } }],
      "file:///x",
    );
    expect(flat).toHaveLength(1);
    expect(flat[0].name).toBe("greet");
  });
});

describe("pickSymbolEntry", () => {
  const r = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 4 } });
  const flat = [
    { name: "greet", kind: 6, range: r(9), selectionRange: r(9) },
    { name: "greet", kind: 12, range: r(40), selectionRange: r(40) },
    { name: "other", kind: 6, range: r(20), selectionRange: r(20) },
  ];

  it("prefers the entry on the location's line", () => {
    expect(pickSymbolEntry(flat, member)!.selectionRange.start.line).toBe(9);
  });

  it("matches the type name when no member is given", () => {
    expect(pickSymbolEntry([{ name: "Greeter", kind: 5, range: r(1), selectionRange: r(1) }], type)!.name).toBe("Greeter");
  });

  it("returns null on no exact match (text-scan fallback takes over)", () => {
    expect(pickSymbolEntry(flat, { ...member, memberName: "nope" })).toBeNull();
  });
});

describe("positionByTextScan", () => {
  const text = "class Greeter {\n  greet(name: string) {}\n}\nfunction greet() {}\n";

  it("finds the member on the given line first", () => {
    expect(positionByTextScan(text, { path: "/x.ts", line: 2, typeName: "Greeter", memberName: "greet" }))
      .toEqual({ line: 1, character: 2 });
  });

  it("finds the type without a line", () => {
    expect(positionByTextScan(text, type)).toEqual({ line: 0, character: 6 });
  });

  it("does not match a longer word (word boundary)", () => {
    expect(positionByTextScan("greeting() {}", { path: "/x.ts", typeName: "greet" })).toBeNull();
  });
});

describe("findRoot", () => {
  it("returns the outermost marker dir (monorepo: workspace root, not the package)", () => {
    const base = mkdtempSync(join(tmpdir(), "lsp-root-"));
    mkdirSync(join(base, "pkgs/core/src"), { recursive: true });
    writeFileSync(join(base, "pnpm-workspace.yaml"), "packages:\n  - pkgs/*\n");
    writeFileSync(join(base, "pkgs/core/package.json"), "{}");
    expect(findRoot(join(base, "pkgs/core/src/a.ts"), ["pnpm-workspace.yaml", "package.json"])).toBe(base);
  });

  it("falls back to the file's dir when nothing matches", () => {
    const base = mkdtempSync(join(tmpdir(), "lsp-noroot-"));
    expect(findRoot(join(base, "a.ts"), ["never-present-marker-xyz"])).toBe(base);
  });
});

describe("uri helpers", () => {
  it("round-trips paths with spaces", () => {
    const p = "/repo/with space/a.ts";
    expect(uriToPath(pathToUri(p))).toBe(p);
  });
});
