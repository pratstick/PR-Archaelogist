# Engineering rules

1. **Evidence or it didn't happen.** Every user-visible claim traces to commit SHAs, file paths or metrics computed by `lib/analyzer`. AI text that cites nothing is dropped.
2. **Deterministic core.** The same `RepoSnapshot` must produce byte-identical `AnalysisResult`s. No randomness, no wall-clock time, stable sorts with explicit tie-breakers.
3. **Descriptive, not judgmental.** Metrics describe history, not quality. Interpretations use hedged language ("may indicate"). The roast targets code and history, never people.
4. **Bounded everything.** Commit window ≤ 200, per-request timeouts, file size caps, concurrency limits. Degrade to partial results (`window.truncated`) instead of failing.
5. **Untrusted input everywhere.** User URLs, commit messages, README text and AI output are all untrusted. Validate with zod and render as text.
6. **Secrets stay server-side.** Only `NEXT_PUBLIC_*` variables may reach the client. Error messages never include tokens or connection strings.
7. **Small, verified milestones.** Implement → test → build → review → commit. Never claim a feature works without running it.
8. **No Claude attribution** in commits or PRs.
