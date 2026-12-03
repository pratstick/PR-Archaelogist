# PR Archaeologist

> Turn any public GitHub repository into an engineering crime scene.

PR Archaeologist reads a public repository's recent Git history and produces an evidence-backed forensic report:

- **Crime scene:** `fix`, `final2`, `actual-final` commits, monster commits, abandoned files.
- **Archaeology:** a timeline of development eras, hotspots and architectural shifts.
- **Developer archetype:** an explainable, rule-based personality (Weekend Architect, Commit Goblin, …).
- **Red flags:** dependency churn, missing tests, change concentration.
- **Shareable report:** a public URL and Open Graph card.

A deterministic TypeScript engine computes every finding. An optional AI analyst narrates those findings, and each of its claims must cite evidence that passes validation.

> **Status:** Phase 1 (foundation). Ingestion, analysis and reports are in progress.

## Stack

Next.js (App Router) · TypeScript · Tailwind CSS + shadcn/ui · Prisma + PostgreSQL (Supabase) · Zod · Octokit · OpenAI · Vitest · Playwright

## Getting started

Requires Node.js ≥ 20.19 and a PostgreSQL database (a Supabase project or local Postgres).

```bash
npm install                 # also generates the Prisma client
cp .env.example .env        # fill in DATABASE_URL (and DIRECT_URL for Supabase)
npm run db:deploy           # apply migrations
npm run dev                 # http://localhost:3000
```

## Scripts

| Command                                                       | Purpose                                                                      |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `npm run dev`                                                 | Development server                                                           |
| `npm run build` / `npm start`                                 | Production build / server                                                    |
| `npm test`                                                    | Unit tests (Vitest)                                                          |
| `npm run test:e2e`                                            | Browser smoke tests (Playwright; run `npx playwright install chromium` once) |
| `npm run typecheck` / `npm run lint` / `npm run format:check` | Static checks                                                                |
| `npm run db:validate` / `npm run db:migrate`                  | Prisma schema validation / migrations                                        |

## Environment

See [`.env.example`](.env.example). `GITHUB_TOKEN` should be a fine-grained token with public-repository read-only access. AI features stay off unless both `OPENAI_API_KEY` and `OPENAI_MODEL` are set.

## Safety

Only public repositories are analyzed. Repository code is never downloaded or executed: the app reads Git metadata, the README and dependency manifests through the GitHub API. Metrics describe history, not code quality, and heuristic findings are labelled as such.

## License

See [LICENSE](LICENSE).
