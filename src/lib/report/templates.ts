import type { ArchetypeFeature, ArchetypeId } from "@/types/analysis";

/**
 * Deterministic, hedged interpretations for findings. These are what the report shows
 * when the AI analyst is disabled or its output is rejected, so they must stand alone.
 * Rules: describe history, never people; hedge ("may", "can", "often"); no intent claims.
 */
export const INTERPRETATIONS = {
  lowSignalMessages:
    "Short, generic commit messages can make history hard to search and review; they often appear during rapid iteration or when changes are squashed later.",
  finalFamily:
    'Repeated "final" commits may indicate several attempts to finish the same change, for example while chasing a failing build or deployment.',
  duplicateSubjects:
    "Reused commit subjects may indicate repetitive work, such as repeated fixes to the same area, or a habit of reusing a template message.",
  reverts:
    "Reverts can reflect healthy rollback practice, but a cluster of them may indicate changes that were hard to validate before merging.",
  largeCommits:
    "Very large commits are harder to review and bisect. They often come from imports, generated code, vendoring, or work that accumulated before being committed.",
  mixedConcern:
    "Commits spanning many top-level areas may bundle unrelated changes, which can make review and rollback harder. Some cross-cutting changes (renames, formatting) are legitimately broad.",
  bursts:
    "Bursts of commits in a short window may reflect deadline pushes, release preparation, or a workflow of many small commits.",
  dormancy:
    "Long gaps can indicate a project that was paused, maintained elsewhere, or only updated when needed.",
  weekend:
    "A high share of weekend commits may indicate a side project or volunteer-driven work. Commit timestamps can also be rewritten by rebases.",
  night:
    "A high share of late-night commits may indicate after-hours work. Timezone settings and rebases can distort author times.",
  burstiness:
    "Highly irregular commit timing suggests work happens in bursts separated by quiet periods rather than at a steady pace.",
  hotspot:
    "Files that change often and heavily are where defects and merge conflicts tend to concentrate; they may be good candidates for tests or refactoring.",
  concentration:
    "When a small set of files absorbs most of the change, those files may carry a lot of responsibility or be central to current work.",
  dirStreak:
    "A long run of consecutive commits in one directory may indicate a focused development push on that area.",
  todos:
    "TODO, FIXME and HACK markers in frequently changed files may point to known shortcuts or deferred work.",
  singleContributor:
    "All analyzed commits come from one contributor, so knowledge of this history may be concentrated in one person.",
  concentratedContributors:
    "Most commits come from a small group, which may concentrate knowledge of the codebase. This says nothing about the quality of anyone's work.",
  manifestTouches:
    "Frequent manifest edits may reflect release version bumps, script changes, automated dependency updates or an evolving set of dependencies.",
  depChurn:
    "Many dependency additions and removals may reflect experimentation with libraries or an evolving architecture.",
  flipFlops:
    "Dependencies that were removed and later re-added may indicate a reversed decision or an unresolved trade-off.",
  noTests:
    "No files matching common test naming conventions were found. Tests may exist under unconventional names, or the project may rely on other forms of verification.",
  lowTestRatio:
    "Few test files relative to source files may indicate limited automated test coverage, although test file counts are only a rough proxy.",
  testTouch:
    "Most source changes did not touch any test file. Tests may live in a separate repository, or changes may be landing without accompanying tests.",
  untestedHotspots:
    "Frequently changed files without a similarly named test file may be riskier to change. Tests with different names may still cover them.",
  readmeClaimsTests:
    "The README mentions testing or coverage, but no conventionally named test files exist at HEAD. Tests may live elsewhere or under unconventional names.",
  abandoned:
    "Code added and then removed within a short time may represent an abandoned experiment or a feature that was rolled back.",
  staleBranches:
    "Branches without recent commits may be finished work that was never deleted, or abandoned experiments.",
  structuralEvent:
    "Commits that add, remove or move a large share of files often mark structural shifts, such as migrations, reorganizations or imports.",
  majorRewrite:
    "Removing or moving a large part of the codebase at once may indicate a rewrite or a major reorganization.",
  fileGrowth:
    "Rapid growth in file count may indicate active feature development or the addition of generated or imported code.",
  noReadme:
    "A missing or very short README may make the project harder for newcomers to understand or adopt.",
  docNeglect:
    "Documentation files were rarely changed alongside code, so documentation may lag behind the implementation.",
} as const;

export type InterpretationKey = keyof typeof INTERPRETATIONS;

/**
 * What each archetype describes. These describe the pattern, not the repository: the report
 * must pair them with the archetype's drivers, which say which signals were actually seen.
 */
export const ARCHETYPE_DESCRIPTIONS: Record<ArchetypeId, string> = {
  weekend_architect:
    "Describes histories built in concentrated sessions: weekend or late-night commits, large changes and bursts of activity, as often seen in side projects.",
  refactoring_addict:
    "Describes histories with frequent restructuring: refactor-style messages, renames and rewrites, often concentrated in a few areas.",
  commit_goblin:
    "Describes histories made of many tersely described commits at a high rate, with little documentation churn.",
  silent_perfectionist:
    "Describes histories where tests change alongside code and commit messages follow a consistent convention.",
  feature_sprinter:
    "Describes histories where feature-oriented commits arrive in bursts while the codebase grows quickly.",
  documentation_ghost:
    "Describes histories where code changes with little accompanying documentation and the README is thin or missing.",
};

/** Plain-language names for archetype drivers. */
export const FEATURE_LABELS: Record<ArchetypeFeature, string> = {
  weekendRatio: "weekend commits",
  nightRatio: "late-night commits",
  largeCommitRatio: "large commits",
  smallCommits: "small commits",
  burstiness: "bursty commit timing",
  refactorRatio: "refactor-style commits",
  rewriteCount: "major rewrites",
  changeConcentration: "change concentrated in few files",
  lowSignalRatio: "low-information commit messages",
  cleanMessages: "descriptive commit messages",
  commitVolume: "high commit rate",
  docTouchRatio: "documentation changes",
  docNeglect: "few documentation changes",
  readmeWeak: "missing or short README",
  testRatio: "tests in the codebase and in changes",
  conventionalRatio: "Conventional Commits messages",
  featureRatio: "feature-style commits",
  fileGrowth: "file count growth",
};
