import { describe, expect, it } from "vitest";

import { mapWithConcurrency } from "@/lib/async";
import { countTodos } from "@/lib/github/files";
import { selectManifestEvents, selectTodoScanPaths } from "@/lib/github/snapshot";
import { dirPrefix, isGeneratedPath, isSourcePath } from "@/lib/paths";
import type { CommitRecord } from "@/types/github";

function commit(
  sha: string,
  files: [string, CommitRecord["files"][number]["status"]?][],
): CommitRecord {
  return {
    sha,
    parents: [],
    message: sha,
    authorName: "a",
    authorLogin: null,
    authoredAt: `2024-01-01T00:00:0${sha.length % 10}Z`,
    committedAt: "2024-01-01T00:00:00Z",
    additions: 0,
    deletions: 0,
    changedFiles: files.length,
    files: files.map(([path, status = "modified"]) => ({
      path,
      status,
      additions: 1,
      deletions: 0,
    })),
    filesTruncated: false,
  };
}

describe("selectTodoScanPaths", () => {
  it("picks the most-touched existing source files, ties broken by path", () => {
    const commits = [
      commit("1", [["src/b.ts"], ["src/a.ts"], ["README.md"], ["dist/x.js"]]),
      commit("2", [["src/b.ts"], ["src/a.ts"], ["src/gone.ts"]]),
      commit("3", [["src/b.ts"], ["src/c.py"]]),
    ];
    const tree = ["src/a.ts", "src/b.ts", "src/c.py", "README.md", "dist/x.js"];
    expect(selectTodoScanPaths(commits, tree, 2)).toEqual(["src/b.ts", "src/a.ts"]);
    expect(selectTodoScanPaths(commits, tree, 10)).toEqual(["src/b.ts", "src/a.ts", "src/c.py"]);
    expect(selectTodoScanPaths([], tree, 10)).toEqual([]);
  });
});

describe("selectManifestEvents", () => {
  it("returns all events when under the fetch budget", () => {
    const commits = [
      commit("1", [["package.json", "added"]]),
      commit("2", [["go.mod"], ["src/a.ts"]]),
    ];
    expect(selectManifestEvents(commits, 10).map((e) => [e.sha, e.path, e.ecosystem])).toEqual([
      ["1", "package.json", "npm"],
      ["2", "go.mod", "go"],
    ]);
  });

  it("keeps only the most recent fetchable events plus later deletions", () => {
    const commits = [
      commit("1", [["package.json"]]),
      commit("2", [["package.json"]]),
      commit("3", [["package.json", "removed"]]),
      commit("4", [["package.json", "added"]]),
    ];
    expect(selectManifestEvents(commits, 2).map((e) => [e.sha, e.deleted])).toEqual([
      ["2", false],
      ["3", true],
      ["4", false],
    ]);
    expect(selectManifestEvents(commits, 0)).toEqual([]);
  });
});

describe("countTodos", () => {
  it("counts whole-word markers only", () => {
    expect(countTodos("// TODO a\n# FIXME b\n/* HACK */ XXX\nTODOS todo")).toBe(4);
    expect(countTodos("")).toBe(0);
  });
});

describe("path classification", () => {
  it.each([
    ["package-lock.json", true],
    ["web/yarn.lock", true],
    ["dist/app.js", true],
    ["node_modules/x/index.js", true],
    ["assets/app.min.js", true],
    ["src/__snapshots__/a.test.ts.snap", true],
    ["src/index.ts", false],
    ["distribution/notes.md", false],
  ])("isGeneratedPath(%s) = %s", (path, expected) => {
    expect(isGeneratedPath(path)).toBe(expected);
  });

  it.each([
    ["src/index.ts", true],
    ["main.go", true],
    ["README.md", false],
    ["Makefile", false],
    [".eslintrc", false],
    ["dist/bundle.js", false],
  ])("isSourcePath(%s) = %s", (path, expected) => {
    expect(isSourcePath(path)).toBe(expected);
  });

  it("computes directory prefixes", () => {
    expect(dirPrefix("src/lib/a.ts", 1)).toBe("src/");
    expect(dirPrefix("src/lib/a.ts", 2)).toBe("src/lib/");
    expect(dirPrefix("src/lib/a.ts", 3)).toBeNull();
    expect(dirPrefix("a.ts", 1)).toBeNull();
  });
});

describe("mapWithConcurrency", () => {
  it("respects the concurrency limit and preserves order", async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await mapWithConcurrency([5, 1, 3, 2, 4], 2, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, n));
      inFlight--;
      return n * 10;
    });
    expect(results).toEqual([50, 10, 30, 20, 40]);
    expect(peak).toBe(2);
  });

  it("stops starting work when told to", async () => {
    let started = 0;
    const results = await mapWithConcurrency(
      [1, 2, 3, 4],
      1,
      async (n) => {
        started++;
        return n;
      },
      () => started < 2,
    );
    expect(results).toEqual([1, 2, undefined, undefined]);
  });

  it("handles empty input", async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
  });
});
