# AI analyst, evidence validation and the analysis pipeline

The forensic engine (`lib/analyzer`) produces every fact in a report. The AI analyst only writes short
claims about those facts, and every claim must pass the evidence validator or it is dropped. A report
always renders without AI: the deterministic fallback narrative fills any gap.

## Pipeline

```
POST /api/analyze ─▶ validate body (≤ 2 KB, zod) ─▶ parseRepoUrl ─▶ per-IP request limit (30/h)
   ─▶ GraphQL preflight (pins HEAD) ─▶ reuse? (fullName, headSha, ENGINE_VERSION) ─▶ 200/202
   ─▶ GitHub core budget ≥ 200 ─▶ per-IP analysis limit (5/h)
   ─▶ reserve (one transaction under an advisory lock: reuse check, ≤ 5 active, create) ─▶ 202 {id}
                                                                         │ after()
   runAnalysis: ingest (≤ 70 s) ─▶ analyzeSnapshot ─▶ runAnalyst (until 90 s) ─▶ complete
GET /api/report/[id] ─▶ progress (no-store) │ completed report (cacheable, noindex) │ failed
```

- Budgets are measured from the request start, because `after()` work counts against the
  route's `maxDuration` (120 s): 100 s in total, of which the last 10 s are kept for storing the
  report.
- Rate-limit keys are HMAC-SHA-256 of the client address (`IP_HASH_SECRET`). The address comes
  from `x-vercel-forwarded-for`, then `x-real-ip`, then the right-most `x-forwarded-for` hop
  (the entry the nearest proxy appended). Requests without any of these share one bucket.
- Status writes are guarded: `setStage` and `fail` only touch in-flight rows, and `complete`
  never overwrites a completed one, so a late write cannot revive or clobber a finished run.
- Stages: `fetching_metadata`, `fetching_commits`, `analyzing`, `interpreting`.
- `runAnalysis` never throws. Failures are stored as `{code, message}` from `toPublicError`, so
  no internal detail reaches the client.
- In-flight runs not updated for 3 minutes are presumed dead. `GET` marks them `stale_run`, and
  `POST` starts a fresh run instead of joining them.
- Handlers in `lib/api/*` are pure functions over injected dependencies; `lib/pipeline/server.ts`
  wires Prisma, Octokit, OpenAI and `after()` for the route files.

## Analyst (`lib/ai`)

- Input: `AnalysisResult` only, never source code, README text or commit messages. The top 15
  findings with evidence capped at 8 SHAs (shortened to 10 characters) and 8 paths. Repository
  strings are stripped of control and bidi characters and truncated. The JSON sits inside an
  `<untrusted_data>` block with `<` and `>` escaped, and the system prompt says to ignore
  instructions inside it.
- Output: strict JSON schema (`aiNarrativeSchema`), OpenAI Responses API, `store: false`.
- One repair attempt, with the validator's reasons (tags escaped), when more than 50% of claims
  are dropped or the output fails the schema. Transport errors, refusals, timeouts and incomplete
  answers (usually the output-token cap) go straight to the fallback.
- `max_output_tokens` defaults to 6000 because reasoning models count reasoning tokens in it.
- Every model call reserves one unit of the global daily cap (`AI_DAILY_LIMIT`, key `ai:global`).
  If the quota store fails, the analyst skips the AI rather than failing the analysis.
- `aiStatus`: `ok` (nothing dropped), `partial` (some claims dropped; empty sections filled by the
  engine), `fallback` (AI failed or capped), `disabled` (not configured).

## Validator rules (`lib/report/validate.ts`)

A claim is dropped when any rule fails:

1. It cites an unknown finding id, or (observations, risks, archetype explanation) cites nothing.
   The archetype explanation must cite `"archetype"`.
2. A SHA-like token is not a prefix of a SHA in the cited findings.
3. A path-like token (anything with a slash, any dotted name, dotfiles, well-known extensionless
   files such as `Dockerfile`) does not exactly match a cited path, directory, branch, basename,
   a parent directory of a cited path, or the repository's own `owner/name`. Paths are checked on
   the full text, so nothing can hide behind a cited prefix.
4. A number is not explained by the cited metrics or the analysis-wide metrics (exact, rounded,
   or a ratio in [-1, 1] restated as a percentage). Fractions (`3/5`), ranges (`150-200`),
   thousands separators (`1,500`) and numbers glued to words (`500lines`) are checked part by
   part. Rescaled (`3k`, `50x`), scientific (`1e6`), non-ASCII and specially spaced numbers are
   rejected outright. Text is NFKC-normalized first, so fullwidth digits are read as ASCII.
5. A full date does not appear in the analysis (reference time, era bounds, cited string metrics).
6. Tone and safety: insults (including word variants), claims about state of mind, intent or
   feelings, judgements of people, contributor names or logins (any whitespace between name
   parts; the repository's own name and common words are exempt), links of any scheme, emails,
   control, invisible or direction-override characters, and words mixing Latin with Cyrillic or
   Greek letters (homoglyph tricks).
7. An interpretation is not hedged ("may", "might", "suggests" …; "May" the month does not count).
8. SHA-like tokens: hex with digits from 6 characters, letter-only hex from 8; longer than 40 is
   rejected.

Accepted claims have their confidence clamped to the weakest cited finding, to `medium` for
heuristic findings and the archetype, and to `medium` when nothing is cited.

## Known limits

- Validation is lexical. A claim can still be misleading while using only grounded tokens; the
  observation/interpretation badge and the evidence links in the UI are the second line of defence.
- The global number pool is broad, so a number cited from an unrelated metric passes rule 4, and
  any ratio can explain an integer percentage.
- Numbers spelled out in words ("ninety thousand") are not parsed.
- Single-slash word pairs on the allowlist (`and/or`, `read/write`, …) are not treated as paths;
  other homoglyph scripts than Cyrillic and Greek are not detected.
- Era labels are free text (plain words, tone rules, no names); they are not tied to evidence.
- Behind more than one appending proxy, the right-most `x-forwarded-for` hop is a proxy, not the
  client; configure the platform to set `x-real-ip` in that case.
- `reserve` serializes analysis creation with one global advisory lock. That is fine at MVP volume.
