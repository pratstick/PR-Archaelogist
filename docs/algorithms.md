# Forensic engine: algorithms and limitations

`src/lib/analyzer` turns a `RepoSnapshot` into an `AnalysisResult`. It is pure and deterministic:

- No I/O.
- No wall clock. The reference "now" is the latest plausible commit date, never later than GitHub's `pushedAt`.
- Stable sorts with explicit tie-breakers.

The same snapshot always yields byte-identical JSON, and `ENGINE_VERSION` identifies the logic. Every threshold and weight lives in `thresholds.ts`.

Run it offline on a recorded snapshot:

```
npx tsx scripts/snapshot.ts owner/repo 150 > snap.json   # needs GITHUB_TOKEN
npx tsx scripts/analyze.ts snap.json [--full]
```

## Shared conventions

- **Work commits.** Most metrics use non-merge commits (one parent or none). A merge's diff repeats the changes already present in the merged branch's own commits.
- **Generated paths** are excluded from churn, file counts and hotspots. These are lockfiles, `dist/`, `build/`, `vendor/`, `node_modules/`, `*.min.*`, `*.map` and `*.snap` (`lib/paths.ts`).
- **Churn** is additions + deletions over non-generated files. When GitHub truncated a commit's file list (more than 300 files), the commit totals are used instead; those totals include generated files.
- **Renames across the generated boundary.** A rename into a generated path counts as a removal of the source file; a rename out of one counts as an addition.
- **Time.** Every timing metric (gaps, bursts, dormancy, histogram, eras, file lifetimes, span) uses the **commit date**. Commit dates are set by the client and can be forged, so a date is only used when it is after 1991-01-01 and no later than `pushedAt` + 1 day (or HEAD + 1 year when `pushedAt` is missing). Other commits are left out of timing metrics and a note is added to `window.notes`.
- **Local time.** Weekday and hour come from the author date exactly as written, with its original UTC offset. Unparseable author dates are left out of the weekend and night ratios.
- **Findings** get sequential ids per module (`commit-001`, `hotspot-002`, …).
  - Evidence lists are capped at 20 SHAs, paths, directories or branches; full counts live in `evidence.metrics`.
  - Every number shown in a title or description is present in `evidence.metrics`, including thresholds (percentages appear as ratios). Directories are cited in `evidence.directories`, never in `filePaths`.
  - Repository text (paths, subjects, dependency names) is clipped to 80 characters in titles and descriptions.
  - Findings marked `isHeuristic` never claim `high` confidence.
  - Interpretations come from `lib/report/templates.ts` and are always hedged.
- **Ranking.** Severity, then category, then id.

## Modules

| Module             | What it measures                                                                                                                                                                                                                                                                                                                                                                                                                              | Findings                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `commits.ts`       | Commits/week, mean, median and P90 churn, plus the message checks below.                                                                                                                                                                                                                                                                                                                                                                      | `commit_quality`, plus `architecture` for mixed-concern commits               |
| `activity.ts`      | Commit histogram with at most 156 buckets (week, widening to month, quarter or year to fit), Goh–Barabási burstiness of inter-commit gaps, bursts (≥ 10 commits in 24 h, greedy and non-overlapping), longest dormancy, and the weekend and night (22:00–06:00 local) ratios.                                                                                                                                                                 | `activity`                                                                    |
| `file-history.ts`  | Per-file history that follows renames chronologically. A re-added file keeps its identity.                                                                                                                                                                                                                                                                                                                                                    | (input to hotspots and survival)                                              |
| `hotspots.ts`      | Per-file `score = touches × ln(1 + churn)` over hand-written source files still present (tests, docs, config and manifests excluded). Also change concentration (the churn share of the top 10% of source files by churn, over all source files touched in the window; reported with ≥ 20 files), the longest run of consecutive commits touching one directory (depth 2 preferred), and TODO/FIXME/HACK/XXX counts in the scanned hot files. | `code_hotspot`                                                                |
| `contributors.ts`  | Contributors keyed by login, or by normalized name when there is no login. Bots are excluded. Top share, and bus factor (fewest people covering ≥ 50% of commits). Findings never name anyone.                                                                                                                                                                                                                                                | `contributors`                                                                |
| `dependencies.ts`  | Commits editing package manifests (any edit: dependencies, versions or scripts). Diffs of consecutive readable manifest versions per path: the first version is the baseline, and unparseable versions are skipped. Flip-flops are dependencies that were present, then removed, then present again.                                                                                                                                          | `dependencies`                                                                |
| `testing.ts`       | Test source files vs other source files at HEAD (naming conventions; fixtures under `test/` do not count), the share of source-changing commits that also touch a test, and hotspots with no name-matched test (declarations, examples, benchmarks and scripts are exempt; `index` files match by directory or repository name).                                                                                                              | `testing`, plus `documentation` when the README mentions tests but none exist |
| `survival.ts`      | Files added and deleted inside the window with a lifetime under 60 days, grouped by directory: ≥ 3 files, or ≥ 2 files with ≥ 200 lines, is reported as "short-lived code". Branches whose last commit is ≥ 90 days before HEAD.                                                                                                                                                                                                              | `architecture`                                                                |
| `structure.ts`     | Replays the live file set (see below).                                                                                                                                                                                                                                                                                                                                                                                                        | `architecture`                                                                |
| `timeline.ts`      | Eras (see below).                                                                                                                                                                                                                                                                                                                                                                                                                             | —                                                                             |
| `documentation.ts` | README presence and length, and the share of commits touching docs.                                                                                                                                                                                                                                                                                                                                                                           | `documentation`                                                               |
| `archetype.ts`     | Weighted archetype classification (see below).                                                                                                                                                                                                                                                                                                                                                                                                | —                                                                             |

The message checks in `commits.ts`:

- Low-signal subjects: generic words like `fix`, `wip` or `update`, or under 3 characters.
- The "final" family: `final`, `final2`, `actually final`.
- Duplicate subjects used 3 or more times.
- Conventional Commits ratio.
- Reverts.
- Large commits: churn ≥ max(1000, 3 × P90) or ≥ 50 files. The P90 term only applies with ≥ 20 candidate commits (with fewer, P90 is close to the maximum). The root commit is excluded.
- Mixed-concern commits: ≥ 15 files across ≥ 4 top-level directories.

### Structure replay

1. **Backward pass.** Start from the HEAD tree, minus generated paths, and undo every work commit from newest to oldest. Additions are removed, deletions are restored, and renames move back to their old path. The result is the file set at the window start.
2. **Forward pass.** Replay every commit again, recording the live file count before and after each one.

From the replay:

- A **structural event** is a commit whose added + deleted + renamed files are at least max(10, 25% of live files).
- A **major rewrite** is either of these:
  - deleted + renamed files are at least 10 and at least 30% of live files;
  - a top-level directory holding at least 5 files and 10% of live files disappears.
- The root commit is never an event.

### Timeline eras

1. **Split** at structural events, and at gaps of at least max(60 days, 5 × the median gap). Gaps involving an implausible date count as zero. Era dates are the earliest and latest plausible commit dates inside the era.
2. **Merge** eras with fewer than 5 commits into the previous era. The first era merges forward.
3. **Label** each era with the first rule that matches:
   1. _Initial development_: the first era, when the window reaches the root commit.
   2. _Rapid expansion_: live files grew by at least 30%.
   3. _Refactoring phase_: deletes and renames are at least max(5, 30% of live files), at least 30% of file operations, and at least 0.25 per commit. Alternatively, refactor-style messages make up at least 30% of commits.
   4. _Maintenance_: at most 40 changed lines per commit.
   5. Otherwise `<dominant directory> focus`.
4. **Collapse** adjacent eras that share a label (an era can therefore contain a quiet period).

### Archetype

1. **Normalize** each metric to [0, 1] with `clamp((raw − lo) / (hi − lo))`, using `FEATURE_RANGES`. A few features are inverted: `smallCommits`, `cleanMessages` and `docNeglect`; they sit near 1 for most repositories, so they carry small weights. `testRatio` averages the test-file ratio and the share of source commits touching tests. `readmeWeak` is 1 (no README), 0.5 (shorter than 500 characters) or 0. `changeConcentration` counts only with ≥ 20 source files.
2. **Score** each archetype as `Σ weight × feature`, using `ARCHETYPE_WEIGHTS`. Negative weights penalize, and scores are clamped at 0.
3. **Pick** the highest score. Ties break by `ARCHETYPE_ORDER`.
4. **Drivers** are the three largest positive contributions.
5. **Confidence** is `low` when the runner-up is within 0.05, otherwise `medium`. It is never `high`, because archetypes are always heuristic.
6. **No archetype** is assigned with fewer than 5 work commits, a winning score below 0.35, or fewer than 2 drivers contributing ≥ 0.05. A weak match is worse than none.
7. **Descriptions** in `ARCHETYPE_DESCRIPTIONS` describe the archetype's pattern, not the repository. The report must show them with the drivers, which say which signals were actually observed.

## Limitations

- **Window only.** Only the latest ≤ 200 commits on the default branch are analyzed. Older history, other branches' unmerged work and pull requests are invisible.
- **Squash merges** collapse many commits into one, so commit counts, sizes and message habits reflect the merge policy, not individual work.
- **Rebases, amends and cherry-picks** rewrite commit dates (and keep old author dates), which distorts timing metrics. Forged dates outside the plausible range are dropped, but plausible forged dates cannot be detected.
- **Monorepos** dilute hotspots and directory streaks across packages.
- **Large commits.** File lists of commits with more than 300 files are truncated by GitHub, so the replay and file metrics are approximate. `metrics.architecture.approximate` is set when this happens or when the tree is truncated.
- **Test detection is name-based.** Tests in other repositories, generated tests or unconventional names are missed, so testing findings are heuristic.
- **Contributor identity** relies on GitHub login mapping. Authors with several emails may be split, and unmapped authors are keyed by name.
- **Dependencies.** Only the ≤ 10 most recent manifest versions are read, so dependency churn is a lower bound.
- **Archetypes** are playful summaries of history patterns, not assessments of people or code quality.
