import { describe, expect, it } from "vitest";

import { fetchRepositoryPreflight } from "@/lib/github/repositories";
import { runAnalysis, type PipelineEvent } from "@/lib/pipeline/run-analysis";
import { InMemoryAnalysisStore } from "@/lib/pipeline/store";
import type { RepoMeta } from "@/types/github";

import { MockAIClient, validMsNarrative } from "../helpers/analysis";
import { fakeRepo, githubFor, REF } from "../helpers/pipeline";

const META = { fullName: "acme/widgets", headSha: "a".repeat(40) } as RepoMeta;

describe("review fixes: store.reserve", () => {
  it("returns the existing analysis, refuses at capacity, and creates otherwise", async () => {
    const store = new InMemoryAnalysisStore(() => 1_000_000);
    const first = await store.reserve(META, "v", 0, 2);
    expect(first.kind).toBe("created");
    expect(await store.reserve(META, "v", 0, 2)).toMatchObject({
      kind: "existing",
      status: "queued",
    });
    expect((await store.reserve({ ...META, fullName: "acme/b" }, "v", 0, 2)).kind).toBe("created");
    expect(await store.reserve({ ...META, fullName: "acme/c" }, "v", 0, 2)).toEqual({
      kind: "busy",
    });
    // In-flight rows older than activeSince no longer count.
    expect((await store.reserve({ ...META, fullName: "acme/c" }, "v", 2_000_000, 2)).kind).toBe(
      "created",
    );
  });

  it("never revives a finished row", async () => {
    const store = new InMemoryAnalysisStore();
    const { id } = await store.createQueued(META, "v");
    await store.fail(id, { code: "stale_run", message: "x" });
    await store.setStage(id, "analyzing");
    expect((await store.get(id))?.status).toBe("failed");
  });
});

describe("review fixes: time budget from request start", () => {
  it("skips the AI when the request already used the budget, and still completes", async () => {
    const github = githubFor(fakeRepo());
    const preflight = await fetchRepositoryPreflight(github, REF);
    const store = new InMemoryAnalysisStore();
    const { id } = await store.createQueued(preflight.meta, "test");
    const ai = new MockAIClient([validMsNarrative()]);
    const events: PipelineEvent[] = [];
    await runAnalysis(
      { store, github, ai, maxCommits: 50, totalBudgetMs: 100_000, log: (e) => events.push(e) },
      { id, ref: REF, preflight, startedAtMs: Date.now() - 95_000 },
    );
    expect(ai.requests).toHaveLength(0);
    expect((await store.get(id))?.narrative?.aiStatus).toBe("fallback");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "analyst", event: { type: "out_of_time", attempt: 1 } }),
    );
  });
});
