import { describe, expect, it } from "vitest";
import type { FlowReport } from "./flows.js";
import { flowReportHtml } from "./flowViews.js";
import { loadServeThemes } from "./theme.js";

const theme = loadServeThemes({ integration: [], repos: {}, repoAliases: {}, autoPort: false, autoPortRange: null, sections: {} });
const counts = { scenarioTotal: 0, scenarioRunning: 0, flowTotal: 1, flowRunning: 0 };

describe("flowReportHtml evidence", () => {
  it("links a plugin's file as a download, not an image", () => {
    const report = {
      timestamp: "2026-12-09T10:00:00.000Z",
      flows: [{
        flow: "f", passed: true, durationMs: 1, assertions: [], model: { provider: "p", name: "m" },
        evidence: [{ kind: "file", name: "flip-image", path: "/r/flip-image.narration.json" }],
      }],
    } as unknown as FlowReport;
    const html = flowReportHtml("/r/report.json", report, "f", counts, theme);
    expect(html).toContain("flip-image — flip-image.narration.json");
    expect(html).not.toContain(`<img src="/flow-evidence?path=${encodeURIComponent("/r/flip-image.narration.json")}"`);
  });
});
