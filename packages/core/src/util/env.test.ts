import { describe, it, expect } from "vitest";
import { mergeEnv } from "./env.js";

describe("mergeEnv", () => {
  it("merges layers in order — later sets win", () => {
    expect(
      mergeEnv({ A: "1" }, { env: { B: "2" } }, { env: { A: "3" } }),
    ).toEqual({ A: "3", B: "2" });
  });

  it("unset removes inherited and declared vars", () => {
    expect(
      mergeEnv({ A: "1", B: "2" }, { env: { C: "3" }, unset: ["A", "B"] }),
    ).toEqual({ C: "3" });
  });

  it("unset applies within its own layer — a later layer can re-set", () => {
    expect(
      mergeEnv({ A: "1" }, { unset: ["A"] }, { env: { A: "again" } }),
    ).toEqual({ A: "again" });
  });

  it("unset in a later layer removes a var set earlier", () => {
    expect(
      mergeEnv({}, { env: { A: "x" } }, { unset: ["A"] }),
    ).toEqual({});
  });

  it("skips undefined values and nil layers", () => {
    expect(
      mergeEnv({ A: "1", B: undefined }, undefined, null, { env: undefined, unset: undefined }),
    ).toEqual({ A: "1" });
  });
});
