import type { z } from "zod";

/**
 * Provider-agnostic structured generation. Implementations must return output that already
 * passed `schema`; callers still validate the content (evidence) separately.
 */
export interface GenerateRequest<T> {
  system: string;
  user: string;
  schema: z.ZodType<T>;
  /** Short identifier for the schema (used by providers that name response formats). */
  schemaName: string;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface AIClient {
  /** Model identifier, recorded with the report. */
  readonly model: string;
  generate<T>(request: GenerateRequest<T>): Promise<T>;
}

export type AiErrorCode =
  "timeout" | "http_error" | "rate_limited" | "refusal" | "incomplete" | "invalid_output";

/** Errors carry a code and a safe message only: never keys, prompts or raw responses. */
export class AiError extends Error {
  constructor(
    public readonly code: AiErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "AiError";
  }
}
