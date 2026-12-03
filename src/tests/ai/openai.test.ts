import { describe, expect, it } from "vitest";
import { z } from "zod";

import { AiError, type GenerateRequest } from "@/lib/ai/client";
import { toStrictJsonSchema } from "@/lib/ai/json-schema";
import { OpenAIClient } from "@/lib/ai/openai";
import { aiNarrativeSchema } from "@/lib/report/narrative";

const schema = z.object({ answer: z.string().min(1), score: z.number().int().max(10) });

function request(
  overrides: Partial<GenerateRequest<z.infer<typeof schema>>> = {},
): GenerateRequest<z.infer<typeof schema>> {
  return {
    system: "sys",
    user: "data",
    schema,
    schemaName: "test",
    maxOutputTokens: 100,
    timeoutMs: 1000,
    ...overrides,
  };
}

function responseWith(text: string, extra: Record<string, unknown> = {}) {
  return {
    status: "completed",
    output: [
      { type: "reasoning", content: [] },
      { type: "message", content: [{ type: "output_text", text }] },
    ],
    ...extra,
  };
}

function client(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
  const c = new OpenAIClient({
    apiKey: "sk-test-secret",
    model: "test-model",
    baseUrl: "https://api.test/v1",
    fetch: async (url, init) => {
      calls.push({
        url,
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
        headers: new Headers(init.headers),
      });
      return handler(url, init);
    },
  });
  return { c, calls };
}

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    expect(error).toBeInstanceOf(AiError);
    expect(String((error as Error).message)).not.toContain("sk-test-secret");
    return (error as AiError).code;
  }
}

describe("toStrictJsonSchema", () => {
  it("marks every property required and forbids extras at every depth", () => {
    const s = toStrictJsonSchema(aiNarrativeSchema) as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, { items?: { required: string[]; additionalProperties: boolean } }>;
    };
    expect(s.additionalProperties).toBe(false);
    expect(s.required).toEqual(Object.keys(aiNarrativeSchema.shape));
    const item = s.properties.observations?.items;
    expect(item?.required).toEqual(["text", "kind", "findingIds", "confidence"]);
    expect(item?.additionalProperties).toBe(false);
  });

  it("drops unsupported keywords and keeps enums", () => {
    const text = JSON.stringify(toStrictJsonSchema(aiNarrativeSchema));
    expect(text).not.toMatch(/maxLength|minLength|maxItems|minimum|maximum|\$schema/);
    expect(text).toContain('"enum":["observation","interpretation"]');
  });
});

describe("OpenAIClient", () => {
  it("sends a strict structured-output request and parses the answer", async () => {
    const { c, calls } = client(() => ok(responseWith('{"answer":"yes","score":3}')));
    await expect(c.generate(request())).resolves.toEqual({ answer: "yes", score: 3 });
    const call = calls[0];
    expect(call?.url).toBe("https://api.test/v1/responses");
    expect(call?.headers.get("authorization")).toBe("Bearer sk-test-secret");
    expect(call?.body).toMatchObject({
      model: "test-model",
      instructions: "sys",
      input: "data",
      max_output_tokens: 100,
      store: false,
      text: { format: { type: "json_schema", name: "test", strict: true } },
    });
  });

  it("maps 429 to rate_limited and other statuses to http_error", async () => {
    expect(await codeOf(client(() => ok({ error: "slow down" }, 429)).c.generate(request()))).toBe(
      "rate_limited",
    );
    expect(
      await codeOf(
        client(() => ok({ error: { message: "sk-test-secret bad" } }, 500)).c.generate(request()),
      ),
    ).toBe("http_error");
  });

  it("maps timeouts and network failures", async () => {
    const timeout = client(() => {
      throw new DOMException("timed out", "TimeoutError");
    });
    expect(await codeOf(timeout.c.generate(request()))).toBe("timeout");
    const network = client(() => {
      throw new TypeError("fetch failed");
    });
    expect(await codeOf(network.c.generate(request()))).toBe("http_error");
  });

  it("aborts a request that exceeds its timeout", async () => {
    const { c } = client(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    expect(await codeOf(c.generate(request({ timeoutMs: 20 })))).toBe("timeout");
  });

  it("reports refusals, incomplete answers and empty output", async () => {
    const refusal = {
      status: "completed",
      output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }],
    };
    expect(await codeOf(client(() => ok(refusal)).c.generate(request()))).toBe("refusal");
    const incomplete = {
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [],
    };
    expect(await codeOf(client(() => ok(incomplete)).c.generate(request()))).toBe("incomplete");
    expect(
      await codeOf(client(() => ok({ status: "completed", output: [] })).c.generate(request())),
    ).toBe("invalid_output");
  });

  it("rejects non-JSON bodies, non-JSON output, schema violations and oversized bodies", async () => {
    expect(await codeOf(client(() => new Response("<html>")).c.generate(request()))).toBe(
      "invalid_output",
    );
    expect(await codeOf(client(() => ok(responseWith("not json"))).c.generate(request()))).toBe(
      "invalid_output",
    );
    expect(
      await codeOf(
        client(() => ok(responseWith('{"answer":"","score":99}'))).c.generate(request()),
      ),
    ).toBe("invalid_output");
    expect(await codeOf(client(() => ok({ output: "nope" })).c.generate(request()))).toBe(
      "invalid_output",
    );
    const huge = responseWith(JSON.stringify({ answer: "x".repeat(600 * 1024), score: 1 }));
    expect(await codeOf(client(() => ok(huge)).c.generate(request()))).toBe("invalid_output");
  });
});
