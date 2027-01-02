#!/usr/bin/env node
// Print the GitVersion-computed version for this checkout.
// Usage: node scripts/version-next.mjs [--json]
//
// Requires GitVersion >= 7 (`brew install gitversion` or
// `dotnet tool install -g GitVersion.Tool`). On the GitLab repo run from
// `develop`; on the GitHub mirror run from `main` — both yield the same
// SemVer at tagged commits (see docs/release.adoc).
//
// GitVersion 7 removed /showvariable — a bare run prints the variables
// as JSON on stdout (which is also what GitVersion 6 produced).

import { spawnSync } from "node:child_process";

const json = process.argv.includes("--json");
const cwd = import.meta.dirname + "/..";

let sawBinary = false;
for (const bin of ["gitversion", "dotnet-gitversion"]) {
  const r = spawnSync(bin, [], { cwd, encoding: "utf-8" });
  if (r.error?.code === "ENOENT") continue;
  sawBinary = true;
  if (r.status !== 0) {
    console.error(r.stderr?.trim() || `gitversion exited ${r.status}`);
    process.exit(1);
  }
  const v = JSON.parse(r.stdout).FullSemVer;
  if (!v) {
    console.error("gitversion output has no FullSemVer");
    process.exit(1);
  }
  console.log(json ? JSON.stringify({ version: v }) : v);
  process.exit(0);
}

if (!sawBinary) {
  console.error(
    "gitversion not found. Install GitVersion >= 7: brew install gitversion (or `dotnet tool install -g GitVersion.Tool`)",
  );
}
process.exit(2);
