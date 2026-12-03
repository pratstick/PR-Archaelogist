import { describe, expect, it } from "vitest";

import { analyzeSnapshot } from "@/lib/analyzer";
import { buildFallbackNarrative } from "@/lib/report/fallback";
import type { AiNarrative, Narrative } from "@/lib/report/narrative";
import { validateNarrative } from "@/lib/report/validate";
import type { AnalysisResult } from "@/types/analysis";

import { fixtureResult, loadFixture, type FixtureName } from "../helpers/analysis";
import { SnapshotBuilder } from "../helpers/dataset";

/** Runs engine-written claims through the AI validator: the fallback must meet the same bar. */
function revalidate(n: Narrative, result: AnalysisResult, authorNames: string[] = []) {
  const ai: AiNarrative = {
    ...n,
    archetypeExplanation: n.archetypeExplanation ?? n.executiveSummary,
    roast: n.roast ?? n.executiveSummary,
  };
  return validateNarrative(ai, result, { authorNames });
}

describe("buildFallbackNarrative", () => {
  it.each<FixtureName>(["vercel_ms", "chalk_chalk", "expressjs_cors"])(
    "passes the validator on %s",
    (name) => {
      const result = fixtureResult(name);
      const narrative = buildFallbackNarrative(result);
      const authors = loadFixture(name).commits.flatMap((c) => [c.authorName, c.authorLogin ?? ""]);
      expect(revalidate(narrative, result, authors).issues).toEqual([]);
      expect(narrative.observations.length).toBeGreaterThan(0);
      expect(
        [narrative.executiveSummary, ...narrative.observations].every((c) => c.source === "engine"),
      ).toBe(true);
    },
  );

  it("is deterministic", () => {
    const r = fixtureResult("chalk_chalk");
    expect(buildFallbackNarrative(r)).toEqual(buildFallbackNarrative(r));
  });

  it("handles a single-commit repository with no findings or archetype", () => {
    const b = new SnapshotBuilder();
    b.commit({ message: "Initial commit", files: [["src/index.ts", "added", 10]] });
    const result = analyzeSnapshot(b.build());
    const n = buildFallbackNarrative(result);
    expect(n.archetypeExplanation).toBeNull();
    expect(n.executiveSummary.text).toMatch(/1 commit/);
    expect(revalidate(n, result).issues).toEqual([]);
  });

  it("builds roasts, risks and recommendations for a noisy history", () => {
    const b = new SnapshotBuilder();
    b.many(40, (i) => ({
      message: i % 2 ? "fix" : "final",
      files: [[i % 3 ? "src/core.ts" : `src/m${i}.ts`, i < 3 ? "added" : "modified", 30, 5]],
    }));
    const result = analyzeSnapshot(b.build());
    const n = buildFallbackNarrative(result);
    expect(n.roast).not.toBeNull();
    expect(n.recommendations.length).toBeGreaterThan(0);
    expect(revalidate(n, result).issues).toEqual([]);
  });
});
