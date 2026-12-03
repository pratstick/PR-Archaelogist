import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { AiError, type AIClient, type GenerateRequest } from "@/lib/ai/client";
import { analyzeSnapshot } from "@/lib/analyzer";
import { ARCHETYPE_CITATION, type AiNarrative, type ClaimInput } from "@/lib/report/narrative";
import type { AnalysisResult } from "@/types/analysis";
import type { RepoSnapshot } from "@/types/github";

export type FixtureName = "vercel_ms" | "chalk_chalk" | "expressjs_cors";

export function loadFixture(name: FixtureName): RepoSnapshot {
  const path = fileURLToPath(new URL(`../fixtures/${name}.json`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as RepoSnapshot;
}

const results = new Map<FixtureName, AnalysisResult>();

/** Analysis of a recorded fixture (cached; callers must not mutate it). */
export function fixtureResult(name: FixtureName): AnalysisResult {
  let result = results.get(name);
  if (!result) {
    result = analyzeSnapshot(loadFixture(name));
    results.set(name, result);
  }
  return result;
}

export function claim(
  text: string,
  findingIds: string[] = [],
  kind: ClaimInput["kind"] = "observation",
  confidence: ClaimInput["confidence"] = "high",
): ClaimInput {
  return { text, kind, findingIds, confidence };
}

/**
 * A model answer for vercel/ms that passes every validator rule. Tests mutate one claim at a
 * time to prove each rule rejects exactly what it should.
 */
export function validMsNarrative(): AiNarrative {
  return {
    executiveSummary: claim(
      "The window covers 150 commits; the largest single change touched 1321 lines.",
      ["commit-001"],
    ),
    archetypeExplanation: claim(
      "Tests change alongside code in most commits, which may fit the Silent Perfectionist pattern.",
      [ARCHETYPE_CITATION],
      "interpretation",
      "medium",
    ),
    observations: [
      claim("src/index.ts changed in 15 commits.", ["hotspot-001"]),
      claim("The longest quiet period lasted 535.1 days.", ["activity-002"]),
    ],
    strengths: [claim("Commit messages are consistently descriptive.")],
    risks: [
      claim(
        "Repeated edits to src/index.ts may make it the most regression-prone file.",
        ["hotspot-001"],
        "interpretation",
        "medium",
      ),
    ],
    recommendations: [
      claim("Smaller commits may make review easier.", ["commit-001"], "interpretation", "medium"),
    ],
    roast: claim(
      "One commit changed 1321 lines at once, which may have tested a reviewer's scroll wheel.",
      ["commit-001"],
      "interpretation",
      "medium",
    ),
    eraLabels: [{ eraIndex: 0, label: "Early days" }],
  };
}

type Scripted = unknown | Error | ((request: GenerateRequest<unknown>) => unknown);

/** AIClient that replays scripted answers (or throws scripted errors) and records requests. */
export class MockAIClient implements AIClient {
  readonly model = "mock-model";
  readonly requests: GenerateRequest<unknown>[] = [];

  constructor(private readonly script: Scripted[]) {}

  generate<T>(request: GenerateRequest<T>): Promise<T> {
    this.requests.push(request as GenerateRequest<unknown>);
    const next = this.script[this.requests.length - 1];
    if (next === undefined) return Promise.reject(new AiError("http_error", "no scripted answer"));
    if (next instanceof Error) return Promise.reject(next);
    const value =
      typeof next === "function"
        ? (next as (r: GenerateRequest<unknown>) => unknown)(request as GenerateRequest<unknown>)
        : next;
    const parsed = request.schema.safeParse(value);
    if (!parsed.success) return Promise.reject(new AiError("invalid_output", "schema"));
    return Promise.resolve(parsed.data);
  }
}
