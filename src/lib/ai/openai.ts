import { z } from "zod";

import { readTextCapped } from "@/lib/streams";

import { AIClient, AiError, type GenerateRequest } from "./client";
import { toStrictJsonSchema } from "./json-schema";

/**
 * OpenAI implementation of AIClient using the Responses API with strict JSON-schema output.
 * Plain fetch keeps the dependency surface small; responses are validated with zod.
 */

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface OpenAIClientOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

const responseSchema = z.object({
  status: z.string().optional(),
  incomplete_details: z.object({ reason: z.string().optional() }).nullish(),
  output: z
    .array(
      z.object({
        type: z.string(),
        content: z
          .array(
            z.object({
              type: z.string(),
              text: z.string().optional(),
              refusal: z.string().optional(),
            }),
          )
          .optional(),
      }),
    )
    .default([]),
});

/** Caps how much of a response body is buffered, so a hostile proxy cannot exhaust memory. */
const MAX_RESPONSE_BYTES = 512 * 1024;

export class OpenAIClient implements AIClient {
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: OpenAIClientOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.baseUrl = options.baseUrl ?? "https://api.openai.com/v1";
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  async generate<T>(request: GenerateRequest<T>): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: this.model,
          instructions: request.system,
          input: request.user,
          max_output_tokens: request.maxOutputTokens,
          store: false,
          text: {
            format: {
              type: "json_schema",
              name: request.schemaName,
              schema: toStrictJsonSchema(request.schema),
              strict: true,
            },
          },
        }),
        signal: AbortSignal.timeout(request.timeoutMs),
      });
    } catch (error) {
      const timedOut =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new AiError(
        timedOut ? "timeout" : "http_error",
        timedOut ? "Model request timed out" : "Model request failed",
        {
          cause: error,
        },
      );
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new AiError(
        response.status === 429 ? "rate_limited" : "http_error",
        `Model request failed with status ${response.status}`,
      );
    }

    let raw: string | null;
    try {
      raw = await readTextCapped(response.body, MAX_RESPONSE_BYTES);
    } catch (error) {
      const timedOut =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new AiError(
        timedOut ? "timeout" : "http_error",
        timedOut ? "Model request timed out" : "Model response could not be read",
        { cause: error },
      );
    }
    if (raw === null) throw new AiError("invalid_output", "Model response too large");
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch (error) {
      throw new AiError("invalid_output", "Model response was not JSON", { cause: error });
    }
    const parsed = responseSchema.safeParse(body);
    if (!parsed.success) throw new AiError("invalid_output", "Unexpected model response shape");
    if (parsed.data.status === "incomplete") {
      throw new AiError(
        "incomplete",
        `Model response incomplete (${parsed.data.incomplete_details?.reason ?? "unknown"})`,
      );
    }

    const parts = parsed.data.output.flatMap((item) =>
      item.type === "message" ? (item.content ?? []) : [],
    );
    if (parts.some((part) => part.type === "refusal"))
      throw new AiError("refusal", "Model refused the request");
    const text = parts
      .filter((part) => part.type === "output_text")
      .map((part) => part.text ?? "")
      .join("");
    if (!text) throw new AiError("invalid_output", "Model returned no text");

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new AiError("invalid_output", "Model output was not valid JSON", { cause: error });
    }
    const result = request.schema.safeParse(json);
    if (!result.success) {
      const issues = result.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new AiError("invalid_output", `Model output failed schema validation: ${issues}`);
    }
    return result.data;
  }
}
