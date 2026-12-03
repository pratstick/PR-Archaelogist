import { describe, expect, it } from "vitest";

import { MIN_ATTEMPT_MS, mergeWithFallback, runAnalyst, type AnalystEvent } from "@/lib/ai/analyst";
import { AiError } from "@/lib/ai/client";
import { buildFallbackNarrative } from "@/lib/report/fallback";
import { storedNarrativeSchema } from "@/lib/report/narrative";
import { validateNarrative } from "@/lib/report/validate";

import { claim, fixtureResult, MockAIClient, validMsNarrative } from "../helpers/analysis";

const result = () => fixtureResult("vercel_ms");

/** An answer where most claims cite nothing real. */
function mostlyInvalid() {
  const ai = validMsNarrative();
  ai.executiveSummary = claim("The code is garbage.", ["commit-001"]);
  ai.observations = [
    claim("secret.ts changed 999 times.", ["hotspot-001"]),
    claim("Nothing.", ["nope-1"]),
  ];
  ai.risks = [claim("Risky.", [])];
  ai.recommendations = [claim("Visit https://x.example now.", [], "interpretation")];
  ai.roast = claim("The developer was lazy.", ["commit-001"]);
  return ai;
}

describe("runAnalyst", () => {
  it("returns the fallback with status disabled when no client is configured", async () => {
    const out = await runAnalyst(result(), { client: null });
    expect(out).toMatchObject({ aiStatus: "disabled", attempts: 0, model: null, droppedClaims: 0 });
    expect(out.narrative).toEqual(buildFallbackNarrative(result()));
  });

  it("accepts a fully valid answer as ok", async () => {
    const client = new MockAIClient([validMsNarrative()]);
    const out = await runAnalyst(result(), { client });
    expect(out).toMatchObject({
      aiStatus: "ok",
      attempts: 1,
      model: "mock-model",
      droppedClaims: 0,
    });
    expect(out.narrative.executiveSummary.source).toBe("ai");
    expect(out.narrative.eraLabels).toEqual([{ eraIndex: 0, label: "Early days" }]);
    expect(storedNarrativeSchema.safeParse(out).success).toBe(true);
    expect(client.requests[0]?.schemaName).toBe("forensic_narrative");
  });

  it("marks a lightly filtered answer partial and fills emptied sections from the engine", async () => {
    const ai = validMsNarrative();
    ai.risks = [claim("secret.ts may break.", ["hotspot-001"], "interpretation")];
    const out = await runAnalyst(result(), { client: new MockAIClient([ai]) });
    expect(out.aiStatus).toBe("partial");
    expect(out.droppedClaims).toBe(1);
    expect(out.narrative.risks).toEqual(buildFallbackNarrative(result()).risks);
    expect(out.narrative.observations.every((c) => c.source === "ai")).toBe(true);
  });

  it("retries once with feedback when most claims are dropped, then accepts the repair", async () => {
    const client = new MockAIClient([mostlyInvalid(), validMsNarrative()]);
    const events: AnalystEvent[] = [];
    const out = await runAnalyst(result(), { client, onEvent: (e) => events.push(e) });
    expect(out).toMatchObject({ aiStatus: "ok", attempts: 2 });
    expect(client.requests[1]?.user).toContain("Your previous answer broke these rules");
    expect(client.requests[1]?.user).toMatch(/insulting language/);
    expect(events.filter((e) => e.type === "validated")).toHaveLength(2);
  });

  it("falls back when the repair also fails validation", async () => {
    const client = new MockAIClient([mostlyInvalid(), mostlyInvalid()]);
    const out = await runAnalyst(result(), { client });
    expect(out).toMatchObject({ aiStatus: "fallback", attempts: 2, model: "mock-model" });
    expect(out.narrative).toEqual(buildFallbackNarrative(result()));
  });

  it("retries schema failures once but not transport errors", async () => {
    const schemaFail = new MockAIClient([{ wrong: true }, validMsNarrative()]);
    expect(await runAnalyst(result(), { client: schemaFail })).toMatchObject({
      aiStatus: "ok",
      attempts: 2,
    });

    for (const code of ["timeout", "rate_limited", "refusal", "http_error"] as const) {
      const client = new MockAIClient([new AiError(code, code), validMsNarrative()]);
      const out = await runAnalyst(result(), { client });
      expect(out).toMatchObject({ aiStatus: "fallback", attempts: 1 });
      expect(client.requests).toHaveLength(1);
    }
    const unknown = new MockAIClient([new Error("boom")]);
    expect(await runAnalyst(result(), { client: unknown })).toMatchObject({
      aiStatus: "fallback",
      attempts: 1,
    });
  });

  it("respects the daily quota before each call", async () => {
    const client = new MockAIClient([validMsNarrative()]);
    const none = await runAnalyst(result(), { client, reserveCall: () => Promise.resolve(false) });
    expect(none).toMatchObject({ aiStatus: "fallback", attempts: 0, model: null });
    expect(client.requests).toHaveLength(0);

    let left = 1;
    const once = new MockAIClient([mostlyInvalid(), validMsNarrative()]);
    const out = await runAnalyst(result(), {
      client: once,
      reserveCall: () => Promise.resolve(left-- > 0),
    });
    expect(out).toMatchObject({ aiStatus: "fallback", attempts: 1 });
    expect(once.requests).toHaveLength(1);
  });

  it("skips attempts when the time budget is spent and caps the request timeout", async () => {
    let t = 0;
    const client = new MockAIClient([
      () => {
        t += 9_000;
        return mostlyInvalid();
      },
      validMsNarrative(),
    ]);
    const events: AnalystEvent[] = [];
    const out = await runAnalyst(result(), {
      client,
      budgetMs: 9_000 + MIN_ATTEMPT_MS - 1,
      timeoutMs: 30_000,
      now: () => t,
      onEvent: (e) => events.push(e),
    });
    expect(client.requests[0]?.timeoutMs).toBe(9_000 + MIN_ATTEMPT_MS - 1);
    expect(client.requests).toHaveLength(1);
    expect(out.aiStatus).toBe("fallback");
    expect(events).toContainEqual({ type: "out_of_time", attempt: 2 });
  });

  it("drops claims that name contributors", async () => {
    const ai = validMsNarrative();
    ai.strengths = [claim("Jane Doe kept messages descriptive.")];
    const out = await runAnalyst(result(), {
      client: new MockAIClient([ai]),
      authorNames: ["Jane Doe"],
    });
    expect(out.aiStatus).toBe("partial");
    expect(JSON.stringify(out.narrative)).not.toContain("Jane Doe");
  });
});

describe("mergeWithFallback", () => {
  it("keeps validated sections and fills only empty ones", () => {
    const ai = validMsNarrative();
    ai.strengths = [];
    ai.roast = claim("lazy", []);
    const v = validateNarrative(ai, result());
    const fallback = buildFallbackNarrative(result());
    const merged = mergeWithFallback(v, fallback);
    expect(merged.strengths).toEqual(fallback.strengths);
    expect(merged.roast).toEqual(fallback.roast);
    expect(merged.observations).toEqual(v.narrative.observations);
  });
});
