import { INTERPRETATIONS } from "@/lib/report/templates";
import type { DocumentationMetrics } from "@/types/analysis";

import { type AnalysisContext, type FindingSink, pct, ratio } from "./context";

const DOC_RE =
  /(^|\/)(docs?|documentation)\/|\.(md|mdx|rst|adoc|txt)$|(^|\/)(README|CHANGELOG|CONTRIBUTING)[^/]*$/i;

export function isDocPath(path: string): boolean {
  return (
    DOC_RE.test(path) && !/(^|\/)(requirements[^/]*|LICENSE[^/]*|CMakeLists)\.txt$/i.test(path)
  );
}

export function analyzeDocumentation(
  ctx: AnalysisContext,
  sink: FindingSink,
): DocumentationMetrics {
  const { t, work } = ctx;
  const readme = ctx.snap.readme;
  const readmeLength = readme?.trim().length ?? 0;
  const docCommits = work.filter((c) => c.files.some((f) => isDocPath(f.path)));
  const metrics: DocumentationMetrics = {
    hasReadme: readme !== null,
    readmeLength,
    docTouchRatio: ratio(docCommits.length, work.length),
  };

  if (readme === null || readmeLength < t.shortReadmeChars) {
    sink.add("docs", {
      category: "documentation",
      severity: readme === null ? "medium" : "low",
      title: readme === null ? "No README" : `README is only ${readmeLength} characters`,
      description:
        readme === null
          ? "The repository has no README at HEAD."
          : `The README at HEAD has ${readmeLength} characters, under the ${t.shortReadmeChars}-character threshold.`,
      interpretation: INTERPRETATIONS.noReadme,
      confidence: "high",
      isHeuristic: readme !== null,
      metrics: { readmeLength, shortReadmeChars: t.shortReadmeChars },
    });
  }

  if (work.length >= t.docTouchMinCommits && metrics.docTouchRatio < t.docTouchFindingRatio) {
    sink.add("docs", {
      category: "documentation",
      severity: "low",
      title: `Only ${pct(metrics.docTouchRatio)} of commits touch documentation`,
      description: `${docCommits.length} of ${work.length} non-merge commits changed a documentation file (Markdown, docs/, README, CHANGELOG).`,
      interpretation: INTERPRETATIONS.docNeglect,
      confidence: "medium",
      isHeuristic: true,
      commitShas: docCommits.map((c) => c.sha),
      metrics: {
        docCommits: docCommits.length,
        nonMergeCommits: work.length,
        docTouchRatio: metrics.docTouchRatio,
      },
    });
  }

  return metrics;
}
