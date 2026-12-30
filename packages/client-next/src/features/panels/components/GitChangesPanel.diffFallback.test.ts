import { describe, expect, it } from "vitest";
import type { WorkspaceGitDiffView } from "@hl/contracts";
import { isMergeableDiff } from "./GitChangesPanel.tsx";

function diff(overrides: Partial<WorkspaceGitDiffView> = {}): WorkspaceGitDiffView {
  return {
    path: "src/app.ts",
    patch: "@@ -1 +1 @@\n-old\n+new\n",
    truncated: false,
    original: "old\n",
    modified: "new\n",
    ...overrides,
  };
}

describe("isMergeableDiff", () => {
  it("accepts a diff with both complete text sides", () => {
    expect(isMergeableDiff(diff())).toBe(true);
    expect(isMergeableDiff(diff({ truncated: true }))).toBe(true);
    expect(isMergeableDiff(diff({ original: "", modified: "new\n" }))).toBe(true);
  });

  it("falls back to patch for binary, errored, or incomplete diffs", () => {
    expect(isMergeableDiff(null)).toBe(false);
    expect(isMergeableDiff(diff({ binary: true, original: undefined, modified: undefined }))).toBe(false);
    expect(isMergeableDiff(diff({ error: "too large" }))).toBe(false);
    expect(isMergeableDiff(diff({ original: undefined, truncated: true }))).toBe(false);
    expect(isMergeableDiff(diff({ modified: undefined, truncated: true }))).toBe(false);
  });
});
