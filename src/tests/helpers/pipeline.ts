import { createGitHubClient } from "@/lib/github/client";
import type { RepoRef } from "@/lib/security/parse-repo-url";

import { FakeGitHub, fakeSha, type FakeCommit } from "./fake-github";

export const REF: RepoRef = { owner: "acme", repo: "widgets", fullName: "acme/widgets" };

/** A small but analyzable repository: 16 commits over two weeks. */
export function fakeRepo(overrides: { commits?: FakeCommit[] } = {}): FakeGitHub {
  const commits: FakeCommit[] =
    overrides.commits ??
    Array.from({ length: 16 }, (_, i) => ({
      sha: fakeSha(0x1000 + i),
      message: i === 0 ? "Initial commit" : i % 3 === 0 ? "fix" : `feat: add widget ${i}`,
      authoredAt: new Date(Date.UTC(2024, 0, 1 + i, 10)).toISOString(),
      authorName: i % 2 ? "Jane Doe" : "Sam Roe",
      login: i % 2 ? "jdoe" : "sroe",
      files:
        i === 0
          ? [
              { filename: "src/index.ts", status: "added" as const, additions: 40 },
              { filename: "README.md", status: "added" as const, additions: 10 },
            ]
          : [
              { filename: "src/index.ts", additions: 5, deletions: 2 },
              ...(i % 4 === 0
                ? [{ filename: `src/w${i}.ts`, status: "added" as const, additions: 20 }]
                : []),
            ],
    }));
  return new FakeGitHub({
    commits,
    tree: ["README.md", "src/index.ts"],
    readme: "# Widgets\n\nUsage: npm i widgets.",
  });
}

export function githubFor(fake: FakeGitHub) {
  return createGitHubClient({
    token: "test",
    fetch: fake.fetch,
    retryDelayMs: 0,
    timeoutMs: 1000,
    retries: 0,
  });
}
