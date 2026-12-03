import { beforeEach, describe, expect, it, vi } from "vitest";

import { Prisma } from "@/generated/prisma/client";
import type { StoredNarrative } from "@/lib/report/narrative";
import { buildFallbackNarrative } from "@/lib/report/fallback";
import type { AnalysisResult } from "@/types/analysis";

import { fixtureResult } from "../helpers/analysis";

/** Records the Prisma calls the store makes; no database needed. */
const calls: { model: string; method: string; args: unknown }[] = [];
function model(name: string) {
  return new Proxy(
    {},
    {
      get: (_t, method: string) => (args: unknown) => {
        calls.push({ model: name, method, args });
        if (method === "update") return Promise.resolve({ repositoryId: "repo1" });
        if (method === "updateMany") return Promise.resolve({ count: 1 });
        return Promise.resolve({});
      },
    },
  );
}
const tx = {
  analysis: model("analysis"),
  finding: model("finding"),
  repository: model("repository"),
};
const db = {
  ...tx,
  $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
};

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

const { PrismaAnalysisStore } = await import("@/lib/db/analysis-store");

function narrative(result: AnalysisResult): StoredNarrative {
  return {
    narrative: buildFallbackNarrative(result),
    aiStatus: "disabled",
    droppedClaims: 0,
    attempts: 0,
    model: null,
  };
}

describe("PrismaAnalysisStore", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("writes a null archetype as Prisma.DbNull (a plain null is rejected by Prisma)", async () => {
    const result: AnalysisResult = { ...fixtureResult("vercel_ms"), archetype: null };
    await new PrismaAnalysisStore().complete("a1", result, narrative(result));
    const update = calls.find((c) => c.model === "analysis" && c.method === "update");
    const data = (update?.args as { data: Record<string, unknown> }).data;
    expect(data.archetype).toBe(Prisma.DbNull);
    expect(data.status).toBe("completed");
    expect((update?.args as { where: unknown }).where).toEqual({
      id: "a1",
      status: { not: "completed" },
    });
  });

  it("writes findings as ranked rows", async () => {
    const result = fixtureResult("vercel_ms");
    await new PrismaAnalysisStore().complete("a1", result, narrative(result));
    const create = calls.find((c) => c.model === "finding" && c.method === "createMany");
    const rows = (create?.args as { data: { key: string; rank: number }[] }).data;
    expect(rows.map((r) => [r.key, r.rank])).toEqual(result.findings.map((f, i) => [f.id, i]));
  });

  it("only changes in-flight rows when setting a stage or failing", async () => {
    const store = new PrismaAnalysisStore();
    await store.setStage("a1", "analyzing");
    await store.fail("a1", { code: "timeout", message: "x" });
    for (const c of calls) {
      expect(c.method).toBe("updateMany");
      expect((c.args as { where: unknown }).where).toEqual({
        id: "a1",
        status: { in: ["queued", "running"] },
      });
    }
    expect(calls).toHaveLength(2);
  });
});
