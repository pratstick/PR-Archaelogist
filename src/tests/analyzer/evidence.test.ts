import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { analyzeSnapshot } from "@/lib/analyzer";
import { INTERPRETATIONS } from "@/lib/report/templates";
import type { Finding } from "@/types/analysis";
import type { RepoSnapshot } from "@/types/github";
import { type FileSpec, SnapshotBuilder } from "@/tests/helpers/dataset";

function fixture(name: string): RepoSnapshot {
  const path = fileURLToPath(new URL(`../fixtures/${name}.json`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as RepoSnapshot;
}

/** A history built to trigger nearly every detector at once. */
function richRepo(): RepoSnapshot {
  const b = new SnapshotBuilder({ start: "2024-03-02T21:00:00-05:00", stepHours: 1 });
  const add = (prefix: string, n: number): FileSpec[] =>
    Array.from({ length: n }, (_, i): FileSpec => [`${prefix}${i}.ts`, "added", 30, 0]);
  const remove = (prefix: string, n: number): FileSpec[] =>
    Array.from({ length: n }, (_, i): FileSpec => [`${prefix}${i}.ts`, "removed", 0, 30]);
  b.commit({ files: [...add("src/core/m", 20), ["package.json", "added"]] });
  b.many(24, (i) => ({
    message: ["fix", "wip", "final", "final2", "Bump deps", 'Revert "x"'][i % 6],
    files: [
      ["src/core/m1.ts", "modified", 40, 10],
      ...(i % 4 === 0 ? ([["package.json"]] as FileSpec[]) : []),
    ],
  }));
  const dirs = ["src", "docs", "test", "scripts", "lib"];
  b.commit({ files: Array.from({ length: 16 }, (_, i): FileSpec => [`${dirs[i % 5]}/x${i}.ts`]) });
  b.commit({ files: [["src/core/m2.ts", "modified", 5000, 10]] });
  b.wait(24 * 50);
  b.commit({ files: add("src/exp/e", 4) });
  b.many(3);
  b.commit({ files: remove("src/exp/e", 4) });
  b.commit({ files: add("pkg/n", 30) });
  b.commit({ files: remove("src/core/m", 20) });
  b.many(25, (i) => ({
    message: `Refactor parser ${i % 2}`,
    files: [["pkg/n1.ts", "modified", 3, 1]],
  }));
  b.readme("# tiny\nRun the test suite with npm test.");
  b.branch("old", "2023-01-01T00:00:00Z");
  b.todo("pkg/n1.ts", 12);
  const shas = b.build().commits.map((c) => c.sha);
  const dep = (sha: string | undefined, deps: Record<string, string>) =>
    b.manifest({ path: "package.json", sha: sha ?? "", deleted: false, deps });
  dep(shas[0], { a: "1" });
  dep(shas[4], Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`d${i}`, "1"])));
  dep(shas[8], { a: "2" });
  return b.build();
}

const NUMBER_RE = /(?<![\w./-])-?\d+(?:\.\d+)?(?![\w/])/g;

/** Numbers stated in a finding's title and description that no evidence metric explains. */
function unexplainedNumbers(f: Finding): string[] {
  let text = `${f.title} \n ${f.description}`;
  const literals = [
    ...f.evidence.filePaths,
    ...(f.evidence.directories ?? []),
    ...(f.evidence.branches ?? []),
    ...Object.values(f.evidence.metrics).filter((v): v is string => typeof v === "string"),
  ].sort((a, b) => b.length - a.length);
  for (const literal of literals) text = text.split(literal).join(" ");
  text = text.replace(/"[^"]*"/g, " ").replace(/\b(\d{1,2}):00\b/g, "$1");
  const values = Object.values(f.evidence.metrics).filter(
    (v): v is number => typeof v === "number",
  );
  const explains = (n: number) =>
    values.some(
      (v) =>
        v === n ||
        Math.round(v) === n ||
        Math.round(v * 10) / 10 === n ||
        Math.round(v * 100) === n,
    );
  return [...text.matchAll(NUMBER_RE)].map((m) => m[0]).filter((s) => !explains(Number(s)));
}

describe("evidence integrity", () => {
  const cases: [string, () => RepoSnapshot][] = [
    ["rich synthetic repo", richRepo],
    ["vercel_ms", () => fixture("vercel_ms")],
    ["chalk_chalk", () => fixture("chalk_chalk")],
    ["expressjs_cors", () => fixture("expressjs_cors")],
  ];

  it("the rich repo exercises most detectors", () => {
    const prefixes = new Set(analyzeSnapshot(richRepo()).findings.map((f) => f.id.split("-")[0]));
    expect([...prefixes].sort()).toEqual(
      [
        "activity",
        "arch",
        "commit",
        "contrib",
        "deps",
        "docs",
        "hotspot",
        "survival",
        "testing",
      ].sort(),
    );
  });

  it.each(cases)("%s: every number in finding text appears in evidence.metrics", (_, make) => {
    for (const f of analyzeSnapshot(make()).findings) {
      expect(unexplainedNumbers(f), `${f.id}: ${f.title} | ${f.description}`).toEqual([]);
    }
  });

  it.each(cases)("%s: directories are cited separately from file paths", (_, make) => {
    const snapshot = make();
    const paths = new Set([
      ...snapshot.tree,
      ...snapshot.commits.flatMap((c) => c.files.flatMap((x) => [x.path, x.previousPath ?? ""])),
    ]);
    for (const f of analyzeSnapshot(snapshot).findings) {
      for (const p of f.evidence.filePaths) expect(paths.has(p), `${f.id} ${p}`).toBe(true);
      for (const d of f.evidence.directories ?? []) {
        expect(d.endsWith("/")).toBe(true);
        expect(
          [...paths].some((p) => p.startsWith(d)),
          `${f.id} ${d}`,
        ).toBe(true);
      }
    }
  });

  it("every interpretation template is hedged", () => {
    for (const [key, text] of Object.entries(INTERPRETATIONS)) {
      expect(text, key).toMatch(/\b(may|can|often|might|suggests?|could)\b/i);
    }
  });

  it("long repository-originated paths are clipped in titles", () => {
    const b = new SnapshotBuilder();
    const long = `src/${"deep/".repeat(40)}file.ts`;
    b.many(8, () => ({ files: [[long, "modified", 10, 2]] }));
    const finding = analyzeSnapshot(b.build()).findings.find((f) => f.id === "hotspot-001");
    expect(finding?.title.length).toBeLessThan(120);
    expect(finding?.evidence.filePaths).toEqual([long]);
  });
});

describe("unexplainedNumbers (the checker itself)", () => {
  const finding = (title: string, metrics: Finding["evidence"]["metrics"]): Finding => ({
    id: "x-001",
    category: "activity",
    severity: "info",
    title,
    description: "",
    interpretation: "",
    confidence: "low",
    isHeuristic: false,
    evidence: { commitShas: [], filePaths: ["src/v2/a1.ts"], metrics },
  });

  it("flags invented numbers and accepts rounded, percentage and literal forms", () => {
    expect(unexplainedNumbers(finding("42 commits, 37% of all", { commits: 42 }))).toEqual(["37"]);
    expect(
      unexplainedNumbers(
        finding("37% in src/v2/a1.ts between 22:00 and 06:00", { r: 0.371, a: 22, b: 6 }),
      ),
    ).toEqual([]);
    expect(unexplainedNumbers(finding('subject "fix 99" and final2', {}))).toEqual([]);
  });
});
