# PR Archaeologist

Turns a public GitHub repository's history into an evidence-backed forensic report: crime scene, evolution timeline, developer archetype, red flags and a shareable card.

@AGENTS.md

## Architecture (modular monolith)

```
lib/github  ──▶  RepoSnapshot (JSON)  ──▶  lib/analyzer (pure)  ──▶  AnalysisResult
                                                                        │
                                       lib/ai (narrates only)  ◀────────┤
                                       lib/report/validate.ts ──────────┘
                                                │
                                   Prisma (Postgres) ──▶ app/report/[id]
```

- **lib/analyzer is the product.** It is pure and deterministic. It must not import React, Next, Prisma, Octokit or `Date.now()`; the reference time is the HEAD commit date. Bump `ENGINE_VERSION` on any logic change.
- **The AI never invents findings, metrics, SHAs or paths.** It receives `AnalysisResult` only, never source code. Every claim cites finding IDs and passes `lib/report/validate.ts`, otherwise it is dropped. Reports must render fully when AI is disabled.
- **GitHub access** goes through Octokit to api.github.com, using owner/repo from `lib/security/parse-repo-url.ts` only. Never fetch user-supplied URLs. Never clone, download or execute repository code.
- **Analysis runs** in `after()` from `POST /api/analyze`. The client polls `GET /api/report/[id]`. There is no queue in the MVP.
- **Ingestion** (`lib/github/snapshot.ts`) needs `GITHUB_TOKEN`, because GitHub's GraphQL API has no anonymous access. Metadata and history are required. Commit details, tree, README, manifests and TODO scans degrade to partial data, and each gap is recorded in `window.notes`. Record fixtures with `npx tsx scripts/snapshot.ts owner/repo [maxCommits] > file.json`.
- **Forensic engine** (`lib/analyzer`): `analyzeSnapshot(snapshot)` → `AnalysisResult`. Thresholds and archetype weights live in `thresholds.ts`; algorithms and limitations in `docs/algorithms.md`. Golden tests run on recorded fixtures in `src/tests/fixtures/`; update them with `npx vitest run -u` only for intended changes. Debug offline with `npx tsx scripts/analyze.ts file.json [--full]`.
- **AI analyst** (`lib/ai`): `runAnalyst(result, {client, authorNames, reserveCall})` → `StoredNarrative`. Validator rules, fallback and pipeline flow are in `docs/ai-analyst.md`. Route handlers live in `lib/api/*` as pure functions over injected deps (`lib/pipeline/server.ts` wires production); tests use `InMemoryAnalysisStore`, `InMemoryRateLimiter`, `MockAIClient` and `FakeGitHub`.
- **Env** is read via `getServerEnv()` (`lib/env.ts`, zod, lazy). Secrets stay server-side.

Full plan: phases 1–7 (foundation → ingestion → forensic engine → AI analyst → frontend → sharing → audit).

## Commands

| Task                  | Command                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------ |
| Dev server            | `npm run dev`                                                                                          |
| Unit tests            | `npm test` (Vitest, `src/tests/**`)                                                                    |
| Coverage              | `npm run test:coverage`                                                                                |
| E2E                   | `npm run build && npm run test:e2e` (Playwright, `e2e/**`)                                             |
| Types / lint / format | `npm run typecheck` · `npm run lint` · `npm run format:check`                                          |
| Prisma                | `npm run db:validate` · `npm run db:generate` · `npm run db:migrate` (needs DATABASE_URL / DIRECT_URL) |

Prisma 7 notes: connection URLs live in `prisma.config.ts` (CLI) and `src/lib/db/client.ts` (runtime `PrismaPg` adapter). The client is generated to `src/generated/prisma` (gitignored) by `postinstall`.

## Coding standards

- TypeScript strict. No `any`, no non-null assertions on external data. Validate every boundary (HTTP input, GitHub responses, AI output) with zod.
- Use small pure functions in `lib/`. Keep I/O at the edges (`lib/github`, `lib/db`, route handlers).
- Every `Finding` has evidence (`commitShas`, `filePaths`, `metrics`) and hedged interpretation text. Flag heuristics with `isHeuristic`.
- Render repository-originated text (commit messages, README, paths) as plain text. Never use `dangerouslySetInnerHTML`.
- Tests live in `src/tests/<area>/*.test.ts`. Every analyzer module covers normal, edge and empty cases.
- Next.js 16 has `cacheComponents` enabled. Read `node_modules/next/dist/docs/` before using unfamiliar APIs.

## Git

- Commit only verified milestones (build + tests pass).
- **Never add Claude attribution**: no `Co-Authored-By: Claude`, no "Generated with Claude Code", no Claude author. Commits are authored solely by the repository owner.
