import type { AnalysisResult, Confidence, Finding } from "@/types/analysis";

import { ARCHETYPE_CITATION, type Claim, type Narrative } from "./narrative";
import { ARCHETYPE_DESCRIPTIONS, FEATURE_LABELS } from "./templates";

/**
 * Deterministic narrative built only from engine output. Used when the AI analyst is disabled
 * or fails, and to fill sections the validator rejected. Every sentence is a template filled
 * with values from findings and metrics, so it passes the same validator as AI text.
 */

function claim(
  text: string,
  kind: Claim["kind"],
  findingIds: string[],
  confidence: Confidence,
): Claim {
  return { text, kind, findingIds, confidence, source: "engine" };
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

const CONF_RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };
function capMedium(c: Confidence): Confidence {
  return CONF_RANK[c] > CONF_RANK.medium ? "medium" : c;
}

function num(f: Finding, key: string): number | undefined {
  const v = f.evidence.metrics[key];
  return typeof v === "number" ? v : undefined;
}

export function fallbackSummary(result: AnalysisResult): Claim {
  const first = result.timeline[0];
  const last = result.timeline[result.timeline.length - 1];
  const range = first && last ? ` from ${first.startDate} to ${last.endDate}` : "";
  const top = result.findings[0];
  const base = `${result.repo.fullName} was investigated across ${result.window.commits} commits${range}.`;
  if (!top) {
    return claim(`${base} The engine found nothing worth flagging.`, "observation", [], "medium");
  }
  return claim(
    `${base} The most notable finding: ${sentence(top.title)}`,
    "observation",
    [top.id],
    capMedium(top.confidence),
  );
}

export function fallbackArchetype(result: AnalysisResult): Claim | null {
  const a = result.archetype;
  if (!a) return null;
  const signals = a.drivers.map((d) => FEATURE_LABELS[d.feature]).join(", ");
  return claim(
    `The history may fit ${a.label}. ${ARCHETYPE_DESCRIPTIONS[a.id]} Strongest signals here: ${signals}.`,
    "interpretation",
    [ARCHETYPE_CITATION],
    a.confidence,
  );
}

function strengths(result: AnalysisResult): Claim[] {
  const { commits, testing, documentation } = result.metrics;
  const out: Claim[] = [];
  if (testing.sourceCommits >= 10 && testing.testTouchRatio >= 0.4) {
    out.push(
      claim(
        `${pct(testing.testTouchRatio)} of commits that changed source files also changed tests.`,
        "observation",
        [],
        "medium",
      ),
    );
  }
  if (commits.nonMergeCommits >= 10 && commits.conventionalRatio >= 0.5) {
    out.push(
      claim(
        `${pct(commits.conventionalRatio)} of commits follow the Conventional Commits format.`,
        "observation",
        [],
        "medium",
      ),
    );
  }
  if (commits.nonMergeCommits >= 20 && commits.lowSignalRatio <= 0.05) {
    out.push(
      claim(
        commits.lowSignalRatio === 0
          ? "None of the commit messages are low-information."
          : `Only ${pct(commits.lowSignalRatio)} of commit messages are low-information.`,
        "observation",
        [],
        "medium",
      ),
    );
  }
  if (commits.nonMergeCommits >= 20 && documentation.docTouchRatio >= 0.2) {
    out.push(
      claim(
        `${pct(documentation.docTouchRatio)} of commits update documentation.`,
        "observation",
        [],
        "medium",
      ),
    );
  }
  return out.slice(0, 4);
}

function recommendationFor(f: Finding): string | null {
  const m = f.evidence.metrics;
  if (f.category === "code_hotspot" && "touches" in m && f.evidence.filePaths[0]) {
    return `Focused tests or smaller modules may make ${f.evidence.filePaths[0]} safer to change.`;
  }
  if ("lowSignalCount" in m || "duplicateCommits" in m || "finalFamilyCount" in m) {
    return "Descriptive commit subjects (for example Conventional Commits) may keep the history searchable.";
  }
  if ("largeCommitCount" in m) {
    return "Splitting large changes into smaller commits may make review and bisecting easier.";
  }
  if (f.category === "testing") {
    return "Adding tests alongside changes to the most frequently modified code may reduce regressions.";
  }
  if ("readmeLength" in m) {
    return "A README with setup and usage instructions may help newcomers adopt the project.";
  }
  if ("docCommits" in m) {
    return "Updating documentation in the same commits as behaviour changes may keep it accurate.";
  }
  if ("flipFlops" in m) {
    return "Recording why dependencies are added or removed may prevent decisions from being reversed.";
  }
  if ("staleBranches" in m) {
    return "Deleting or archiving inactive branches may make the active work easier to see.";
  }
  return null;
}

function recommendations(result: AnalysisResult): Claim[] {
  const seen = new Set<string>();
  const out: Claim[] = [];
  for (const f of result.findings) {
    const text = recommendationFor(f);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(claim(text, "interpretation", [f.id], capMedium(f.confidence)));
    if (out.length >= 4) break;
  }
  return out;
}

export function fallbackRoast(result: AnalysisResult): Claim | null {
  const f = result.findings[0];
  if (!f) {
    return claim(
      "A remarkably tidy case file: the engine found nothing worth flagging.",
      "observation",
      [],
      "medium",
    );
  }
  const ids = [f.id];
  const conf = capMedium(f.confidence);
  const lowSignal = num(f, "lowSignalCount");
  if (lowSignal !== undefined) {
    return claim(
      `${lowSignal} commits with messages like "fix" suggest the history may be asking for a bigger vocabulary.`,
      "interpretation",
      ids,
      conf,
    );
  }
  const finals = num(f, "finalFamilyCount");
  if (finals !== undefined) {
    return claim(
      `${finals} commits claim to be final, which suggests finality may be a moving target here.`,
      "interpretation",
      ids,
      conf,
    );
  }
  const largest = num(f, "largestChurn");
  if (largest !== undefined) {
    return claim(
      `One commit changed ${largest} lines at once; its reviewers may still be scrolling.`,
      "interpretation",
      ids,
      conf,
    );
  }
  const touches = num(f, "touches");
  const path = f.evidence.filePaths[0];
  if (touches !== undefined && path) {
    return claim(
      `${path} has been edited in ${touches} commits and may be the busiest suspect in this case.`,
      "interpretation",
      ids,
      conf,
    );
  }
  return claim(`Exhibit A: ${sentence(f.title)}`, "observation", ids, conf);
}

export function buildFallbackNarrative(result: AnalysisResult): Narrative {
  return {
    executiveSummary: fallbackSummary(result),
    archetypeExplanation: fallbackArchetype(result),
    observations: result.findings
      .slice(0, 5)
      .map((f) => claim(sentence(f.title), "observation", [f.id], f.confidence)),
    strengths: strengths(result),
    risks: result.findings
      .filter((f) => f.severity === "medium" || f.severity === "high")
      .slice(0, 4)
      .map((f) => claim(f.interpretation, "interpretation", [f.id], capMedium(f.confidence))),
    recommendations: recommendations(result),
    roast: fallbackRoast(result),
    eraLabels: [],
  };
}
