import { describe, expect, it } from "vitest";
import { z } from "zod";

import { DEFAULT_MAX_OUTPUT_TOKENS, runAnalyst } from "@/lib/ai/analyst";
import { AiError } from "@/lib/ai/client";
import { toStrictJsonSchema } from "@/lib/ai/json-schema";

import { fixtureResult, MockAIClient, validMsNarrative } from "../helpers/analysis";

describe("review fixes: analyst", () => {
  it("does not retry an incomplete answer (the same token budget would fail again)", async () => {
    const client = new MockAIClient([
      new AiError("incomplete", "max_output_tokens"),
      validMsNarrative(),
    ]);
    const out = await runAnalyst(fixtureResult("vercel_ms"), { client });
    expect(out).toMatchObject({ aiStatus: "fallback", attempts: 1 });
    expect(client.requests).toHaveLength(1);
  });

  it("leaves room for reasoning tokens by default", async () => {
    const client = new MockAIClient([validMsNarrative()]);
    await runAnalyst(fixtureResult("vercel_ms"), { client });
    expect(client.requests[0]?.maxOutputTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
    expect(DEFAULT_MAX_OUTPUT_TOKENS).toBeGreaterThanOrEqual(4000);
  });
});

describe("review fixes: strict JSON schema", () => {
  it("refuses schemas whose constraints the subset would silently drop", () => {
    expect(() => toStrictJsonSchema(z.object({ kind: z.literal("x") }))).toThrow(/const/);
    const node = z.object({ a: z.string() });
    const reg = z.registry<{ id: string }>();
    reg.add(node, { id: "Node" });
    expect(() => toStrictJsonSchema(z.object({ a: node, b: node }))).not.toThrow();
  });
});
