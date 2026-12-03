import { buildFallbackNarrative } from "@/lib/report/fallback";
import { aiNarrativeSchema, type Narrative, type StoredNarrative } from "@/lib/report/narrative";
import { validateNarrative, type ValidationResult } from "@/lib/report/validate";
import type { AnalysisResult } from "@/types/analysis";

import { AiError, type AIClient, type AiErrorCode } from "./client";
import { buildUserPrompt, SYSTEM_PROMPT } from "./prompt";

/**
 * Runs the AI analyst over an AnalysisResult. The model only narrates; every claim must pass
 * the evidence validator. Any failure degrades to the deterministic fallback narrative, so an
 * analysis never fails because of the AI.
 */

export const MAX_DROP_RATE = 0.5;
const MAX_ATTEMPTS = 2;
export const MIN_ATTEMPT_MS = 5_000;
/**
 * Errors worth one repair attempt: the model answered, just not usably. "incomplete" (usually the
 * output-token cap) is not retried: the same budget would fail the same way.
 */
const RETRYABLE: ReadonlySet<AiErrorCode> = new Set(["invalid_output"]);
/** Includes reasoning tokens on reasoning models, so it is generous for a ~1.5k-token answer. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 6000;

export type AnalystEvent =
  | { type: "quota_exhausted" }
  | { type: "quota_error" }
  | { type: "out_of_time"; attempt: number }
  | { type: "model_error"; attempt: number; code: AiErrorCode | "unknown" }
  | { type: "validated"; attempt: number; totalClaims: number; droppedClaims: number };

export interface AnalystOptions {
  /** Null when AI is not configured. */
  client: AIClient | null;
  /** Contributor names and logins, which claims must never mention. */
  authorNames?: readonly string[];
  /** Reserves one model call against the daily cap; false means the cap is reached. */
  reserveCall?: () => Promise<boolean>;
  /** Per-request timeout. */
  timeoutMs?: number;
  /** Total time for all attempts; an attempt is skipped when less than MIN_ATTEMPT_MS remains. */
  budgetMs?: number;
  maxOutputTokens?: number;
  now?: () => number;
  onEvent?: (event: AnalystEvent) => void;
}

function feedbackFrom(validation: ValidationResult): string[] {
  return validation.issues.map((i) => `${i.section}[${i.index}]: ${i.reasons.join("; ")}`);
}

/** Fills sections the validator emptied with engine-written claims. */
export function mergeWithFallback(validation: ValidationResult, fallback: Narrative): Narrative {
  const v = validation.narrative;
  const pick = <T>(ai: T[], engine: T[]): T[] => (ai.length > 0 ? ai : engine);
  return {
    executiveSummary: v.executiveSummary ?? fallback.executiveSummary,
    archetypeExplanation: v.archetypeExplanation ?? fallback.archetypeExplanation,
    observations: pick(v.observations, fallback.observations),
    strengths: pick(v.strengths, fallback.strengths),
    risks: pick(v.risks, fallback.risks),
    recommendations: pick(v.recommendations, fallback.recommendations),
    roast: v.roast ?? fallback.roast,
    eraLabels: v.eraLabels,
  };
}

export async function runAnalyst(
  result: AnalysisResult,
  options: AnalystOptions,
): Promise<StoredNarrative> {
  const fallback = buildFallbackNarrative(result);
  const { client } = options;
  if (!client) {
    return {
      narrative: fallback,
      aiStatus: "disabled",
      droppedClaims: 0,
      attempts: 0,
      model: null,
    };
  }

  const emit = options.onEvent ?? (() => {});
  const now = options.now ?? (() => Date.now());
  const deadline = now() + (options.budgetMs ?? Number.POSITIVE_INFINITY);
  let feedback: string[] | undefined;
  let attempts = 0;

  while (attempts < MAX_ATTEMPTS) {
    const remaining = deadline - now();
    if (remaining < MIN_ATTEMPT_MS) {
      emit({ type: "out_of_time", attempt: attempts + 1 });
      break;
    }
    if (options.reserveCall) {
      let reserved: boolean;
      try {
        reserved = await options.reserveCall();
      } catch {
        // A quota-store outage must not fail the analysis: skip the AI instead.
        emit({ type: "quota_error" });
        break;
      }
      if (!reserved) {
        emit({ type: "quota_exhausted" });
        break;
      }
    }
    attempts++;
    let validation: ValidationResult;
    try {
      const output = await client.generate({
        system: SYSTEM_PROMPT,
        user: buildUserPrompt(result, feedback),
        schema: aiNarrativeSchema,
        schemaName: "forensic_narrative",
        maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        timeoutMs: Math.min(options.timeoutMs ?? 30_000, remaining),
      });
      validation = validateNarrative(output, result, { authorNames: options.authorNames });
    } catch (error) {
      const code = error instanceof AiError ? error.code : "unknown";
      emit({ type: "model_error", attempt: attempts, code });
      if (code !== "unknown" && RETRYABLE.has(code)) {
        feedback = [error instanceof Error ? error.message : "invalid output"];
        continue;
      }
      break;
    }

    emit({
      type: "validated",
      attempt: attempts,
      totalClaims: validation.totalClaims,
      droppedClaims: validation.droppedClaims,
    });
    const dropRate =
      validation.totalClaims === 0 ? 1 : validation.droppedClaims / validation.totalClaims;
    if (dropRate > MAX_DROP_RATE) {
      feedback = feedbackFrom(validation);
      continue;
    }
    return {
      narrative: mergeWithFallback(validation, fallback),
      aiStatus: validation.droppedClaims === 0 && validation.issues.length === 0 ? "ok" : "partial",
      droppedClaims: validation.droppedClaims,
      attempts,
      model: client.model,
    };
  }

  return {
    narrative: fallback,
    aiStatus: "fallback",
    droppedClaims: 0,
    attempts,
    model: attempts > 0 ? client.model : null,
  };
}
