import { describe, expect, it } from "vitest";

import { truncateText } from "@/lib/async";
import { createGitHubClient, createGitHubFetch, RateBudget } from "@/lib/github/client";
import { GitHubError } from "@/lib/github/errors";
import { truncateUtf8 } from "@/lib/github/files";
import {
  manifestEcosystem,
  parseCargoToml,
  parsePyproject,
  parseRequirements,
} from "@/lib/github/manifests";
import { selectManifestEvents } from "@/lib/github/snapshot";
import type { CommitRecord } from "@/types/github";

/** Regression tests for issues found in the Phase 2 code review. */

describe("manifest parsers resist pathological input (ReDoS)", () => {
  const BIG = 256 * 1024;
  const cases: [string, () => unknown][] = [
    ["requirements: long whitespace run", () => parseRequirements(`a${" ".repeat(BIG)}b`)],
    ["requirements: many short lines", () => parseRequirements("a\n".repeat(BIG / 2))],
    [
      "cargo: unterminated value",
      () => parseCargoToml(`[dependencies]\na = "b${" ".repeat(BIG)}c"`),
    ],
    [
      "cargo: long key/value line",
      () => parseCargoToml(`[dependencies]\n${"a ".repeat(BIG / 2)}= 1`),
    ],
    [
      "pyproject: blank lines in [project]",
      () => parsePyproject(`[project]\n${"\n".repeat(BIG)}x`),
    ],
    [
      "pyproject: unterminated dependency array",
      () => parsePyproject(`[project]\ndependencies = [\n${'"a",\n'.repeat(BIG / 5)}`),
    ],
  ];

  it.each(cases)("%s parses in well under a second", (_label, run) => {
    const started = performance.now();
    run();
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("TOML table headers", () => {
  it("ends a dependency table at [[array]] tables and handles trailing comments", () => {
    const content = `
[dependencies]  # runtime deps
serde = "1"

[[bin]]
name = "cli"
path = "src/main.rs"

[dev-dependencies] # tests
insta = "1"
`;
    expect(parseCargoToml(content)).toEqual({ insta: "1", serde: "1" });
  });

  it("ignores comments after values", () => {
    expect(parseCargoToml('[dependencies]\ntokio = "1" # async runtime')).toEqual({ tokio: "1" });
  });
});

describe("manifestEcosystem", () => {
  it.each(["constructor", "toString", "hasOwnProperty", "__proto__"])(
    "does not treat prototype key %s as a manifest",
    (name) => {
      expect(manifestEcosystem(name)).toBeNull();
    },
  );
});

describe("selectManifestEvents renames", () => {
  it("records a manifest renamed to a non-manifest path as deleted", () => {
    const commit: CommitRecord = {
      sha: "s1",
      parents: [],
      message: "",
      authorName: "a",
      authorLogin: null,
      authoredAt: "2024-01-01T00:00:00Z",
      committedAt: "2024-01-01T00:00:00Z",
      additions: 0,
      deletions: 0,
      changedFiles: 1,
      filesTruncated: false,
      files: [
        {
          path: "package.json.bak",
          previousPath: "package.json",
          status: "renamed",
          additions: 0,
          deletions: 0,
        },
      ],
    };
    expect(selectManifestEvents([commit], 5)).toEqual([
      { path: "package.json", ecosystem: "npm", sha: "s1", date: commit.authoredAt, deleted: true },
    ]);
  });
});

describe("text truncation", () => {
  it("never leaves a lone surrogate", () => {
    const result = truncateText(`${"a".repeat(3)}😀`, 4);
    expect(result).toBe("aaa");
    expect(truncateText("short", 10)).toBe("short");
  });

  it("caps UTF-8 bytes at a character boundary", () => {
    const text = `${"日".repeat(3)}😀`; // 9 bytes + 4 bytes
    expect(truncateUtf8(text, 10)).toBe("日日日");
    expect(
      new TextEncoder().encode(truncateUtf8("日".repeat(100), 64)).byteLength,
    ).toBeLessThanOrEqual(64);
    expect(truncateUtf8("abc", 10)).toBe("abc");
  });
});

describe("client hardening", () => {
  it("requires a token", () => {
    expect(() => createGitHubClient({ token: "" })).toThrow(GitHubError);
  });

  it("refuses responses that declare a body over the size cap", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const fetch = createGitHubFetch(
      async () => new Response(body, { status: 200, headers: { "content-length": "999999999" } }),
      new RateBudget(),
      { maxResponseBytes: 1000 },
    );
    const response = await fetch("https://api.github.com/x");
    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
  });
});
