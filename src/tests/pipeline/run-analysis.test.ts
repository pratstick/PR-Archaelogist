import { describe, expect, it } from "vitest";

import { AiError } from "@/lib/ai/client";
import { fetchRepositoryPreflight } from "@/lib/github/repositories";
import { InMemoryCommitCache } from "@/lib/github/commit-cache";
import { runAnalysis, type PipelineEvent } from "@/lib/pipeline/run-analysis";
import { InMemoryAnalysisStore } from "@/lib/pipeline/store";
import { storedNarrativeSchema } from "@/lib/report/narrative";

import { MockAIClient } from "../helpers/analysis";
import { json } from "../helpers/fake-github";
import { fakeRepo, githubFor, REF } from "../helpers/pipeline";

async function setup(fake = fakeRepo()) {
  const github = githubFor(fake);
  const preflight = await fetchRepositoryPreflight(github, REF);
  const store = new InMemoryAnalysisStore();
  const { id } = await store.createQueued(preflight.meta, "test");
  return { fake, github, preflight, store, id };
}

describe("runAnalysis", () => {
  it("ingests, analyzes, narrates and stores a completed report", async () => {
    const { github, preflight, store, id } = await setup();
    const events: PipelineEvent[] = [];
    const stages: string[] = [];
    const tracking = Object.assign(Object.create(store) as InMemoryAnalysisStore, {
      setStage: (sid: string, stage: Parameters<InMemoryAnalysisStore["setStage"]>[1]) => {
        stages.push(stage);
        return store.setStage(sid, stage);
      },
    });
    await runAnalysis(
      { store: tracking, github, ai: null, maxCommits: 50, log: (e) => events.push(e) },
      { id, ref: REF, preflight, startedAtMs: Date.now() },
    );

    const record = await store.get(id);
    expect(record?.status).toBe("completed");
    expect(record?.result?.window.commits).toBe(16);
    expect(record?.result?.repo.headSha).toBe(preflight.meta.headSha);
    expect(record?.narrative?.aiStatus).toBe("disabled");
    expect(storedNarrativeSchema.safeParse(record?.narrative).success).toBe(true);
    expect(stages).toEqual(["fetching_metadata", "fetching_commits", "analyzing", "interpreting"]);
    expect(events.at(-1)).toMatchObject({ type: "completed", id, aiStatus: "disabled" });
  });

  it("passes contributor names to the analyst so they cannot appear in claims", async () => {
    const { github, preflight, store, id } = await setup();
    const ai = new MockAIClient([
      (req: { user: string }) => {
        expect(req.user).not.toContain("Jane Doe");
        return { wrong: true };
      },
      new AiError("timeout", "slow"),
    ]);
    await runAnalysis(
      { store, github, ai, maxCommits: 50 },
      { id, ref: REF, preflight, startedAtMs: Date.now() },
    );
    const record = await store.get(id);
    expect(record?.status).toBe("completed");
    expect(record?.narrative).toMatchObject({ aiStatus: "fallback", attempts: 2 });
    expect(JSON.stringify(record?.narrative)).not.toMatch(/Jane Doe|jdoe/);
  });

  it("uses the commit cache on a second run", async () => {
    const { fake, github, preflight, store, id } = await setup();
    const cache = new InMemoryCommitCache();
    const isDetail = (p: string) => /\/commits\/[0-9a-f]{40}/.test(p);
    await runAnalysis(
      { store, github, ai: null, maxCommits: 50, commitCache: cache },
      { id, ref: REF, preflight, startedAtMs: Date.now() },
    );
    const first = fake.count((c) => isDetail(c.path));
    const again = await store.createQueued(preflight.meta, "test");
    await runAnalysis(
      { store, github, ai: null, maxCommits: 50, commitCache: cache },
      { id: again.id, ref: REF, preflight, startedAtMs: Date.now() },
    );
    expect(first).toBe(16);
    expect(fake.count((c) => isDetail(c.path))).toBe(16);
    expect((await store.get(again.id))?.status).toBe("completed");
  });

  it("records a safe public error when required ingestion fails", async () => {
    const fake = fakeRepo();
    const { github, preflight, store, id } = await setup(fake);
    fake.override((call) =>
      call.query === "History" ? json(500, { message: "internal db host=10.0.0.1" }) : undefined,
    );
    const events: PipelineEvent[] = [];
    await runAnalysis(
      { store, github, ai: null, maxCommits: 50, log: (e) => events.push(e) },
      { id, ref: REF, preflight, startedAtMs: Date.now() },
    );
    const record = await store.get(id);
    expect(record?.status).toBe("failed");
    expect(record?.error?.code).toBe("github_unavailable");
    expect(record?.error?.message).not.toMatch(/10\.0\.0\.1|db host/);
    expect(events.at(-1)).toMatchObject({ type: "failed", code: "github_unavailable" });
  });

  it("never throws when the store itself fails", async () => {
    const { github, preflight, store, id } = await setup();
    const broken = Object.assign(Object.create(store) as InMemoryAnalysisStore, {
      setStage: () => Promise.reject(new Error("db down")),
      complete: () => Promise.reject(new Error("db down")),
      fail: () => Promise.reject(new Error("db down")),
    });
    const events: PipelineEvent[] = [];
    await expect(
      runAnalysis(
        { store: broken, github, ai: null, maxCommits: 50, log: (e) => events.push(e) },
        { id, ref: REF, preflight, startedAtMs: Date.now() },
      ),
    ).resolves.toBeUndefined();
    expect(events.some((e) => e.type === "store_error")).toBe(true);
    expect(events.some((e) => e.type === "failed" && e.code === "internal_error")).toBe(true);
  });
});
