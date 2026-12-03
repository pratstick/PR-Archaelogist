import { describe, expect, it } from "vitest";

import { fetchRepositoryPreflight } from "@/lib/github/repositories";
import { runAnalysis, type PipelineEvent } from "@/lib/pipeline/run-analysis";
import { InMemoryAnalysisStore } from "@/lib/pipeline/store";

import { MockAIClient, validMsNarrative } from "../helpers/analysis";
import { fakeRepo, githubFor, REF } from "../helpers/pipeline";

async function setup() {
  const github = githubFor(fakeRepo());
  const preflight = await fetchRepositoryPreflight(github, REF);
  const store = new InMemoryAnalysisStore();
  const { id } = await store.createQueued(preflight.meta, "test");
  return { github, preflight, store, id };
}

describe("runAnalysis failure handling", () => {
  it("regression: completes with the fallback narrative when the AI quota store throws", async () => {
    const { github, preflight, store, id } = await setup();
    await runAnalysis(
      {
        store,
        github,
        ai: new MockAIClient([validMsNarrative()]),
        reserveAiCall: () => Promise.reject(new Error("rate-limit table unavailable")),
        maxCommits: 50,
      },
      { id, ref: REF, preflight, startedAtMs: Date.now() },
    );
    const record = await store.get(id);
    // "An analysis never fails because of the AI."
    expect(record?.status).toBe("completed");
    expect(record?.narrative?.aiStatus).toBe("fallback");
  });

  it("keeps going when stage writes fail and logs store_error", async () => {
    const { github, preflight, store, id } = await setup();
    const events: PipelineEvent[] = [];
    store.setStage = () => Promise.reject(new Error("db blip"));
    await runAnalysis(
      { store, github, ai: null, maxCommits: 50, log: (e) => events.push(e) },
      { id, ref: REF, preflight, startedAtMs: Date.now() },
    );
    expect((await store.get(id))?.status).toBe("completed");
    expect(events.some((e) => e.type === "store_error")).toBe(true);
  });

  it("records a generic failure when complete() throws, without leaking the error", async () => {
    const { github, preflight, store, id } = await setup();
    store.complete = () => Promise.reject(new Error("payload too large for postgres://u:pw@h"));
    await runAnalysis(
      { store, github, ai: null, maxCommits: 50 },
      { id, ref: REF, preflight, startedAtMs: Date.now() },
    );
    const record = await store.get(id);
    expect(record?.status).toBe("failed");
    expect(JSON.stringify(record?.error)).not.toContain("postgres");
  });

  it("never rejects even when complete() and fail() both throw", async () => {
    const { github, preflight, store, id } = await setup();
    const events: PipelineEvent[] = [];
    store.complete = () => Promise.reject(new Error("x"));
    store.fail = () => Promise.reject(new Error("y"));
    await expect(
      runAnalysis(
        { store, github, ai: null, maxCommits: 50, log: (e) => events.push(e) },
        { id, ref: REF, preflight, startedAtMs: Date.now() },
      ),
    ).resolves.toBeUndefined();
    expect(events.map((e) => e.type)).toContain("store_error");
  });

  it("gives the analyst no time when the total budget is already spent", async () => {
    const { github, preflight, store, id } = await setup();
    const ai = new MockAIClient([validMsNarrative()]);
    await runAnalysis(
      { store, github, ai, maxCommits: 50, totalBudgetMs: 0 },
      { id, ref: REF, preflight, startedAtMs: Date.now() },
    );
    expect(ai.requests).toHaveLength(0);
    expect((await store.get(id))?.narrative?.aiStatus).toBe("fallback");
  });

  it("never sends contributor names or logins to the model", async () => {
    const { github, preflight, store, id } = await setup();
    const ai = new MockAIClient([validMsNarrative()]);
    await runAnalysis(
      { store, github, ai, maxCommits: 50 },
      { id, ref: REF, preflight, startedAtMs: Date.now() },
    );
    const user = ai.requests[0]?.user ?? "";
    for (const name of ["Jane Doe", "Sam Roe", "jdoe", "sroe"]) expect(user).not.toContain(name);
  });

  it("is deterministic: two runs over the same repository store deep-equal results", async () => {
    const a = await setup();
    const b = await setup();
    await runAnalysis(
      { store: a.store, github: a.github, ai: null, maxCommits: 50 },
      {
        id: a.id,
        ref: REF,
        preflight: a.preflight,
        startedAtMs: Date.now(),
      },
    );
    await runAnalysis(
      { store: b.store, github: b.github, ai: null, maxCommits: 50 },
      {
        id: b.id,
        ref: REF,
        preflight: b.preflight,
        startedAtMs: Date.now(),
      },
    );
    const ra = await a.store.get(a.id);
    const rb = await b.store.get(b.id);
    expect(ra?.result).toEqual(rb?.result);
    expect(ra?.narrative).toEqual(rb?.narrative);
  });
});

describe("InMemoryAnalysisStore", () => {
  it("updates to unknown ids are no-ops", async () => {
    const store = new InMemoryAnalysisStore();
    await store.setStage("missing", "analyzing");
    await store.fail("missing", { code: "x", message: "y" });
    expect(store.records.size).toBe(0);
    expect(await store.get("missing")).toBeNull();
  });

  it("prefers a completed analysis over a newer in-flight one, then the newest case", async () => {
    let t = 1000;
    const store = new InMemoryAnalysisStore(() => t);
    const { preflight } = await setup();
    const a = await store.createQueued(preflight.meta, "v");
    const b = await store.createQueued(preflight.meta, "v");
    const c = await store.createQueued(preflight.meta, "v");
    await store.fail(a.id, { code: "x", message: "y" });
    expect(
      (await store.findReusable(preflight.meta.fullName, preflight.meta.headSha, "v", 0))?.id,
    ).toBe(c.id);
    t = 2000;
    await store.setStage(b.id, "analyzing");
    expect(
      await store.findReusable(preflight.meta.fullName, preflight.meta.headSha, "v", 1500),
    ).toEqual({
      id: b.id,
      status: "running",
    });
  });

  it("a stale-failed run is not resurrected by a late stage write", async () => {
    const store = new InMemoryAnalysisStore();
    const { preflight } = await setup();
    const { id } = await store.createQueued(preflight.meta, "v");
    await store.fail(id, { code: "stale_run", message: "stopped" });
    await store.setStage(id, "interpreting");
    const r = await store.get(id);
    expect(r?.status).toBe("failed");
    expect(r?.error?.code).toBe("stale_run");
  });
});
